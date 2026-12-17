// 답이 다 오기 전에 문장 단위로 음성을 만들고 순서대로 재생하는 예제예요.
// 언어 모델, 음성 합성, 스피커 대신 시간이 걸리는 가짜 함수를 써요. 시간은 실제로 흘러요.
//
// node examples/ch07/speak-streaming.ts            처음 두 조각은 쉼표에서도 잘라요
// node examples/ch07/speak-streaming.ts --sentence 문장이 끝날 때만 잘라요
// node examples/ch07/speak-streaming.ts --whole    답이 다 오면 한 번에 음성을 만들어요
// node examples/ch07/speak-streaming.ts --fail 3   3번 조각의 음성 합성이 실패해요

// ---------- 자르는 기준 ----------

const HARD = new Set('.?!…~\n') // 문장이 끝나는 부호. 여기서는 항상 잘라요
const SOFT = new Set(',:;') // 문장 중간의 쉼표. 처음 몇 조각만 여기서 잘라요
const BOOST = 2 // 쉼표에서도 자를 수 있는 처음 조각 수
const MIN_WORDS = 4 // 쉼표에서 자르려면 이만큼은 모여야 해요
const MAX_WORDS = 12 // 문장이 이보다 길면 쉼표에서 잘라요
const MAX_CONCURRENT = 4 // 동시에 보내는 음성 합성 요청 수

// ---------- 가짜 언어 모델 ----------

const ANSWER = '음, 내일 서울 날씨를 찾아보니까, 오후부터 저녁까지 꽤 많은 비가 올 것 같아요. '
  + '우산 꼭 챙겨요! '
  + '기온은 12.5도 정도라 조금 쌀쌀하니까, 겉옷도 하나 걸치고 나가요. '
  + '자세한 건 weather.example.com에서 볼 수 있어요.'

// 답을 세 글자씩 40ms마다 보내요
async function* streamAnswer(): AsyncGenerator<string> {
  for (let i = 0; i < ANSWER.length; i += 3) {
    await sleep(40)
    yield ANSWER.slice(i, i + 3)
  }
}

// ---------- 가짜 음성 합성과 재생 ----------

interface Audio { text: string, ms: number }

let failAt: number | undefined

// 요청마다 고정으로 400ms, 글자마다 20ms가 걸려요. 짧은 조각은 늦게 보내도 먼저 끝날 수 있어요
async function synthesize(text: string, sequence: number): Promise<Audio> {
  await sleep(400 + text.length * 20)
  if (sequence === failAt)
    throw new Error('음성 합성 실패')
  return { text, ms: text.length * 60 } // 한 글자를 읽는 데 60ms
}

async function play(audio: Audio) {
  await sleep(audio.ms)
}

// ---------- 텍스트 조각을 음성으로 만들 단위로 나누기 ----------

const segmenter = new Intl.Segmenter('ko', { granularity: 'word' })
const countWords = (text: string) => [...segmenter.segment(text)].filter(s => s.isWordLike).length
const HAS_SOUND = /[\p{L}\p{N}]/u // 글자나 숫자가 없으면 읽을 것이 없어요
const HANGUL = /\p{Script=Hangul}/u

function createChunker(boost: number, emit: (text: string) => void) {
  let chunk = '' // 지금 모으는 조각
  let emitted = 0 // 지금까지 내보낸 조각 수
  let held: string | undefined // 다음 글자를 봐야 끝인지 알 수 있는 . 이나 ,

  function cut() {
    const text = chunk.trim()
    chunk = ''
    if (!HAS_SOUND.test(text))
      return // 닫는 따옴표만 남은 조각은 보내지 않아요
    emitted++
    emit(text)
  }

  // 부호 하나를 붙이고 여기서 자를지 정해요
  function punctuate(mark: string) {
    chunk += mark
    const words = countWords(chunk)
    if (HARD.has(mark))
      cut() // 문장이 끝났어요
    else if (words > MAX_WORDS)
      cut() // 문장이 너무 길어요
    else if (emitted < boost && words >= MIN_WORDS)
      cut() // 첫 소리를 빨리 내려고 쉼표에서 잘라요
  }

  function feed(char: string) {
    if (held !== undefined) {
      const mark = held
      held = undefined
      const inNumber = /\d/.test(chunk.at(-1) ?? '') && /\d/.test(char) // 12.5, 1,000
      const inToken = mark === '.' && /[\p{L}\p{N}]/u.test(char) && !HANGUL.test(char) // example.com
      if (inNumber || inToken)
        chunk += mark
      else
        punctuate(mark)
    }
    if (char === '.' || char === ',')
      held = char
    else if (HARD.has(char) || SOFT.has(char))
      punctuate(char)
    else
      chunk += char
  }

  return {
    push(text: string) {
      for (const char of text)
        feed(char)
    },
    // 답이 끝나면 남은 글자를 모두 내보내요
    end() {
      if (held !== undefined)
        punctuate(held)
      held = undefined
      cut()
    },
  }
}

// ---------- 음성 합성과 순서대로 재생하기 ----------

const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms))
const startedAt = Date.now()
const log = (message: string) => console.log(`${((Date.now() - startedAt) / 1000).toFixed(1).padStart(4)}초  ${message}`)

async function speak(tokens: AsyncIterable<string>, boost: number) {
  let nextSequence = 0 // 다음 조각에 붙일 번호
  let nextToPlay = 0 // 다음에 재생할 번호
  const finished = new Map<number, Audio | null>() // 합성이 끝났지만 아직 재생 차례가 아닌 조각
  const inFlight = new Set<Promise<void>>() // 진행 중인 합성 요청
  let playing = Promise.resolve() // 재생은 한 번에 하나씩 이어 붙여요
  let firstSound: number | undefined

  // 1. 차례가 된 조각을 번호 순서대로 재생 대기열에 넣어요
  function scheduleInOrder() {
    while (finished.has(nextToPlay)) {
      const sequence = nextToPlay
      const audio = finished.get(sequence)!
      finished.delete(sequence)
      nextToPlay++
      if (!audio)
        continue // 실패한 조각은 건너뛰어요. 기다리면 뒤 조각이 모두 멈춰요
      playing = playing.then(async () => {
        firstSound ??= Date.now()
        log(`재생 #${sequence}: ${audio.text}`)
        await play(audio)
      })
    }
  }

  // 2. 조각마다 번호를 붙여 음성 합성을 요청해요. 결과를 기다리지 않아요
  function request(text: string) {
    const sequence = nextSequence++
    log(`합성 요청 #${sequence}: ${text}`)
    const task = synthesize(text, sequence)
      .catch(() => {
        log(`합성 실패 #${sequence}`)
        return null
      })
      .then((audio) => {
        if (audio && sequence !== nextToPlay)
          log(`합성 완료 #${sequence} (#${nextToPlay} 차례를 기다려요)`)
        finished.set(sequence, audio)
        scheduleInOrder()
      })
      .finally(() => inFlight.delete(task))
    inFlight.add(task)
  }

  const ready: string[] = []
  const chunker = createChunker(boost, text => ready.push(text))

  // 3. 동시 요청 수가 한도를 넘지 않게 보내요
  async function drain() {
    while (ready.length > 0) {
      while (inFlight.size >= MAX_CONCURRENT)
        await Promise.race(inFlight)
      request(ready.shift()!)
    }
  }

  for await (const token of tokens) {
    chunker.push(token)
    await drain()
  }
  log('답 끝')
  chunker.end()
  await drain()

  await Promise.allSettled(inFlight)
  await playing
  log(`재생 끝 (첫 소리 ${((firstSound! - startedAt) / 1000).toFixed(1)}초)`)
}

// 답이 다 온 뒤 한 번에 합성해요
async function speakWhole(tokens: AsyncIterable<string>) {
  let text = ''
  for await (const token of tokens)
    text += token
  log('답 끝')
  log('합성 요청 #0: (답 전체)')
  const audio = await synthesize(text, 0)
  const firstSound = Date.now()
  log('재생 #0: (답 전체)')
  await play(audio)
  log(`재생 끝 (첫 소리 ${((firstSound - startedAt) / 1000).toFixed(1)}초)`)
}

// ---------- 실행 ----------

async function main() {
  const args = process.argv.slice(2)
  const failIndex = args.indexOf('--fail')
  if (failIndex >= 0)
    failAt = Number(args[failIndex + 1])

  if (args.includes('--whole'))
    await speakWhole(streamAnswer())
  else
    await speak(streamAnswer(), args.includes('--sentence') ? 0 : BOOST)
}

main().catch((error) => {
  console.error(error instanceof Error ? error.message : error)
  process.exit(1)
})
