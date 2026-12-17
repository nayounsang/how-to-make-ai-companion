// 캐릭터가 말하는 중에 사용자가 끼어들면 그 답의 생성, 합성, 대기열, 재생을 한꺼번에 멈추는 예제예요.
// 언어 모델, 음성 합성, 스피커 대신 시간이 걸리는 가짜 함수를 써요. 시간은 실제로 흘러요.
//
// node examples/ch07/barge-in.ts                 답 하나에 딸린 작업을 모두 멈춰요
// node examples/ch07/barge-in.ts --playback-only 지금 나오는 소리만 멈춰요
// node examples/ch07/barge-in.ts --no-turn-check 멈춘 뒤 도착한 합성 결과를 확인하지 않아요

// ---------- 시나리오 ----------

const FIRST_ANSWER = '음, 내일 서울은 오후부터 저녁까지 꽤 많은 비가 올 것 같아요. '
  + '우산 꼭 챙겨요! '
  + '기온은 12도 정도라 조금 쌀쌀하니까, 겉옷도 하나 걸치고 나가요. '
  + '바람도 꽤 불어서 체감 온도는 더 낮을 거예요. '
  + '저녁에 약속이 있다면 따뜻하게 입고 가요.'

const SECOND_ANSWER = '아, 모레요? 모레는 하루 종일 맑을 거예요.'

const INTERRUPT_AT = 2600 // 사용자가 "아니, 모레 말이야"라고 말하기 시작하는 시각
const USER_SPEECH_MS = 900 // 사용자가 말하는 시간. 말이 끝나면 새 질문으로 답을 만들어요
const FADE_MS = 100 // 소리를 끊지 않고 이 시간 동안 줄여요

// ---------- 가짜 언어 모델, 음성 합성, 스피커 ----------

const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms))
const startedAt = Date.now()
const log = (message: string) => console.log(`${((Date.now() - startedAt) / 1000).toFixed(1).padStart(4)}초  ${message}`)

// 답을 세 글자씩 60ms마다 보내요. 중단 신호가 오면 그 자리에서 멈춰요
async function* streamAnswer(answer: string, signal: AbortSignal): AsyncGenerator<string> {
  for (let i = 0; i < answer.length; i += 3) {
    await sleep(60)
    if (signal.aborted)
      return
    yield answer.slice(i, i + 3)
  }
}

interface Audio { text: string, ms: number }

// 요청마다 고정으로 400ms, 글자마다 20ms가 걸려요. 중단 신호가 오면 바로 실패해요
function synthesize(text: string, signal?: AbortSignal): Promise<Audio> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => resolve({ text, ms: text.length * 60 }), 400 + text.length * 20)
    signal?.addEventListener('abort', () => {
      clearTimeout(timer)
      reject(new Error('취소됨'))
    }, { once: true })
  })
}

// ---------- 재생 대기열 ----------

interface Clip { turnId: number, sequence: number, audio: Audio }

// 한 번에 한 조각씩 재생해요. 멈추면 그 조각에서 실제로 재생된 부분을 돌려줘요
function createPlayer(onPlayed: (clip: Clip, text: string) => void) {
  const queue: Clip[] = []
  let current: { clip: Clip, startedAt: number, timer: ReturnType<typeof setTimeout> } | undefined

  function playNext() {
    const clip = queue.shift()
    current = undefined
    if (!clip)
      return
    log(`재생 답${clip.turnId} #${clip.sequence}: ${clip.audio.text}`)
    const timer = setTimeout(() => {
      onPlayed(clip, clip.audio.text) // 끝까지 들렸어요
      playNext()
    }, clip.audio.ms)
    current = { clip, startedAt: Date.now(), timer }
  }

  return {
    enqueue(clip: Clip) {
      queue.push(clip)
      if (!current)
        playNext()
    },
    // 기다리는 조각을 모두 버려요
    clear() {
      const dropped = queue.length
      queue.length = 0
      return dropped
    },
    // 지금 나오는 조각을 줄이며 멈추고, 대기열에 남은 조각이 있으면 이어서 재생해요
    async stop(fadeMs: number) {
      if (!current)
        return
      const { clip, startedAt, timer } = current
      clearTimeout(timer)
      const playedChars = Math.floor((Date.now() - startedAt) / 60) // 한 글자를 읽는 데 60ms
      onPlayed(clip, `${clip.audio.text.slice(0, playedChars)}…`)
      log(`소리 줄이기 답${clip.turnId} #${clip.sequence} (${fadeMs}ms)`)
      await sleep(fadeMs)
      log(`재생 멈춤 답${clip.turnId} #${clip.sequence}`)
      playNext()
    },
  }
}

// ---------- 답 하나 ----------

type Mode = 'turn' | 'playback-only' | 'no-turn-check'

interface Turn {
  id: number
  controller: AbortController // 이 답에 딸린 모든 작업이 같은 중단 신호를 봐요
  generated: string // 언어 모델이 만든 글
  played: string[] // 실제로 재생된 글
}

function createTurn(id: number): Turn {
  return { id, controller: new AbortController(), generated: '', played: [] }
}

async function respond(turn: Turn, answer: string, mode: Mode, player: ReturnType<typeof createPlayer>) {
  const { signal } = turn.controller
  let sentence = ''
  let nextSequence = 0
  let nextToPlay = 0
  const finished = new Map<number, Audio | null>() // 합성이 끝났지만 아직 재생 차례가 아닌 조각

  // 번호 순서대로 재생 대기열에 넣어요
  function scheduleInOrder() {
    while (finished.has(nextToPlay)) {
      const audio = finished.get(nextToPlay)!
      finished.delete(nextToPlay)
      if (audio)
        player.enqueue({ turnId: turn.id, sequence: nextToPlay, audio })
      nextToPlay++
    }
  }

  function request(text: string) {
    const sequence = nextSequence++
    log(`합성 요청 답${turn.id} #${sequence}: ${text}`)
    // --no-turn-check에서는 합성에 중단 신호를 넘기지 않고, 결과가 왔을 때 답이 살아 있는지도 보지 않아요
    const checked = mode === 'turn'
    synthesize(text, checked ? signal : undefined)
      .then((audio) => {
        if (checked && signal.aborted) {
          log(`합성 결과 버림 답${turn.id} #${sequence}`) // 중단된 답의 소리는 재생하지 않아요
          return
        }
        finished.set(sequence, audio)
        scheduleInOrder()
      })
      .catch(() => log(`합성 취소 답${turn.id} #${sequence}`))
  }

  for await (const token of streamAnswer(answer, mode === 'playback-only' ? new AbortController().signal : signal)) {
    turn.generated += token
    for (const char of token) {
      sentence += char
      if ('.?!'.includes(char)) { // 예제를 짧게 하려고 문장 끝에서만 잘라요
        request(sentence.trim())
        sentence = ''
      }
    }
  }
  if (signal.aborted && mode !== 'playback-only') {
    log(`답${turn.id} 생성 중단: ${turn.generated.length}자까지 받음`)
    return
  }
  if (sentence.trim())
    request(sentence.trim())
  log(`답${turn.id} 생성 끝`)
}

// ---------- 끼어들기 ----------

async function interrupt(turn: Turn, mode: Mode, player: ReturnType<typeof createPlayer>) {
  log('끼어들기: 사용자가 말하기 시작')
  if (mode === 'playback-only') {
    await player.stop(FADE_MS) // 지금 나오는 소리만 멈춰요
    return
  }
  turn.controller.abort() // 1. 생성과 진행 중인 합성을 멈춰요
  const dropped = player.clear() // 2. 기다리는 소리를 버려요
  log(`대기열 비움: ${dropped}개 버림`)
  await player.stop(FADE_MS) // 3. 지금 나오는 소리를 줄이며 멈춰요
}

// ---------- 실행 ----------

async function main() {
  const args = process.argv.slice(2)
  const mode: Mode = args.includes('--playback-only')
    ? 'playback-only'
    : args.includes('--no-turn-check') ? 'no-turn-check' : 'turn'

  const turns = new Map<number, Turn>()
  const player = createPlayer((clip, text) => turns.get(clip.turnId)?.played.push(text))

  const first = createTurn(1)
  turns.set(1, first)
  log('사용자: 내일 날씨 어때?')
  void respond(first, FIRST_ANSWER, mode, player)

  await sleep(INTERRUPT_AT)
  await interrupt(first, mode, player)

  await sleep(USER_SPEECH_MS - FADE_MS)
  log('사용자: 아니, 모레 말이야')
  const second = createTurn(2)
  turns.set(2, second)
  await respond(second, SECOND_ANSWER, mode, player)

  await sleep(6000) // 남은 재생이 끝나기를 기다려요
  console.log()
  console.log(`답1 생성: ${first.generated}`)
  console.log(`답1 재생: ${first.played.join(' ')}`)
  process.exit(0)
}

void main()
