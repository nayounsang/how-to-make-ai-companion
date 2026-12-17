// 답에 섞인 제어 토큰을 골라내 표정을 바꾸고 잠깐 쉬는 예제예요.
// 언어 모델, 음성 합성, 스피커, 캐릭터 대신 시간이 걸리는 가짜 함수를 써요. 시간은 실제로 흘러요.
//
// node examples/ch07/control-tokens.ts              토큰을 골라내 재생 순서에 맞춰 실행해요
// node examples/ch07/control-tokens.ts --on-arrival 토큰을 받자마자 실행해요
// node examples/ch07/control-tokens.ts --raw        토큰을 골라내지 않아요

// ---------- 토큰 모양 ----------

const OPEN = '<|' // 토큰의 시작. 일반 답에는 거의 나오지 않는 두 글자예요
const CLOSE = '|>' // 토큰의 끝
const EMOTIONS = new Set(['happy', 'sad', 'surprised', 'neutral']) // 캐릭터에 있는 표정
const MAX_DELAY_SECONDS = 3 // 모델이 너무 오래 쉬라고 해도 이만큼만 쉬어요

// ---------- 가짜 언어 모델 ----------

const ANSWER = '<|ACT {"emotion":"happy"}|>오늘 날씨 정말 좋네요! '
  + '<|DELAY 1|>그런데 오후에는 비 소식이 있어요. '
  + '<|ACT {"emotion":"sad"}|>우산 챙기는 거 잊지 마요. '
  + '<|ACT {"emotion":"excited"}|>내일은 다시 맑대요!'

// 답을 다섯 글자씩 40ms마다 보내요. 토큰도 중간에서 잘려서 와요
async function* streamAnswer(): AsyncGenerator<string> {
  for (let i = 0; i < ANSWER.length; i += 5) {
    await sleep(40)
    yield ANSWER.slice(i, i + 5)
  }
}

// ---------- 가짜 음성 합성, 재생, 캐릭터 ----------

// 합성에 300ms, 한 글자를 읽는 데 60ms가 걸려요
async function speakSentence(text: string) {
  await sleep(300)
  log(`재생: ${text}`)
  await sleep(text.length * 60)
}

function setExpression(name: string) {
  log(`표정: ${name}`)
}

// ---------- 1. 글과 토큰 나누기 ----------

// 토큰이 여러 조각에 걸쳐 와도 하나로 모아 내보내요
function createTokenSplitter(onText: (text: string) => void, onToken: (token: string) => void) {
  let buffer = '' // 아직 글인지 토큰인지 모르는 부분
  let inToken = false // <| 를 만났고 |> 를 기다리는 중

  return {
    push(chunk: string) {
      buffer += chunk
      while (buffer.length > 0) {
        if (!inToken) {
          const open = buffer.indexOf(OPEN)
          if (open < 0) {
            // 끝 글자가 < 라면 다음 조각에서 <| 가 될 수 있어서 들고 있어요
            const keep = buffer.endsWith(OPEN[0]) ? 1 : 0
            onText(buffer.slice(0, buffer.length - keep))
            buffer = buffer.slice(buffer.length - keep)
            return
          }
          onText(buffer.slice(0, open)) // <| 앞은 글이에요
          buffer = buffer.slice(open)
          inToken = true
        }
        else {
          const close = buffer.indexOf(CLOSE)
          if (close < 0)
            return // 토큰이 아직 안 끝났어요. 다음 조각을 기다려요
          onToken(buffer.slice(0, close + CLOSE.length))
          buffer = buffer.slice(close + CLOSE.length)
          inToken = false
        }
      }
    },
    // 답이 끝났어요. 남은 글은 내보내고, 닫히지 않은 토큰은 버려요
    end() {
      if (!inToken)
        onText(buffer)
      else
        log(`버림: 닫히지 않은 토큰 ${buffer}`)
      buffer = ''
    },
  }
}

// ---------- 2. 토큰 읽기 ----------

type Control
  = | { type: 'emotion', name: string }
    | { type: 'delay', seconds: number }

// 모양이 틀렸거나 모르는 값이면 undefined를 돌려줘요. 실행하지 않고 버려요
function parseToken(token: string): Control | undefined {
  const body = token.slice(OPEN.length, -CLOSE.length).trim()

  if (body.startsWith('ACT ')) {
    try {
      const name = JSON.parse(body.slice(4))?.emotion
      return EMOTIONS.has(name) ? { type: 'emotion', name } : undefined
    }
    catch {
      return undefined // JSON이 깨졌어요
    }
  }

  if (body.startsWith('DELAY ')) {
    const seconds = Number(body.slice(6))
    if (!Number.isFinite(seconds) || seconds <= 0)
      return undefined
    return { type: 'delay', seconds: Math.min(seconds, MAX_DELAY_SECONDS) }
  }

  return undefined // 모르는 토큰이에요
}

// ---------- 3. 재생 순서에 맞춰 실행하기 ----------

type Item = { type: 'speech', text: string } | { type: 'control', control: Control }

// 문장과 토큰을 받은 순서대로 하나씩 처리해요. 토큰은 앞 문장을 다 읽은 뒤에 실행돼요
function createTimeline() {
  let running = Promise.resolve()
  return {
    add(item: Item) {
      running = running.then(() => run(item))
    },
    done: () => running,
  }
}

async function run(item: Item) {
  if (item.type === 'speech')
    return speakSentence(item.text)
  execute(item.control)
  if (item.control.type === 'delay')
    await sleep(item.control.seconds * 1000) // 쉬는 동안 다음 문장을 재생하지 않아요
}

function execute(control: Control) {
  if (control.type === 'emotion')
    setExpression(control.name)
  else
    log(`쉬기: ${control.seconds}초`)
}

// 문장이 끝나는 부호에서 잘라요. 토큰이 오면 그 앞까지를 한 조각으로 보내요
function createSentenceCutter(emit: (text: string) => void) {
  let sentence = ''
  function cut() {
    const text = sentence.trim()
    sentence = ''
    if (text)
      emit(text)
  }
  return {
    push(text: string) {
      for (const char of text) {
        sentence += char
        if ('.?!'.includes(char))
          cut()
      }
    },
    cut,
  }
}

// ---------- 실행 ----------

const mode = process.argv.includes('--raw') ? 'raw' : process.argv.includes('--on-arrival') ? 'on-arrival' : 'timeline'
const startedAt = Date.now()
let screen = '' // 채팅 화면에 보이는 글

async function main() {
  const timeline = createTimeline()
  const cutter = createSentenceCutter(text => timeline.add({ type: 'speech', text }))

  const splitter = createTokenSplitter(
    (text) => {
      screen += text
      cutter.push(text)
    },
    (token) => {
      const control = parseToken(token)
      if (!control) {
        log(`버림: ${token}`)
        return
      }
      if (mode === 'on-arrival') {
        execute(control) // 받자마자 실행해요. 앞 문장은 아직 읽기 전이에요
        return
      }
      cutter.cut() // 토큰 앞까지의 글을 먼저 보내야 순서가 맞아요
      timeline.add({ type: 'control', control })
    },
  )

  for await (const chunk of streamAnswer()) {
    if (mode === 'raw') {
      screen += chunk
      cutter.push(chunk)
    }
    else {
      splitter.push(chunk)
    }
  }
  log('답 끝')
  if (mode !== 'raw')
    splitter.end()
  cutter.cut()

  await timeline.done()
  log('재생 끝')
  console.log(`\n화면: ${screen}`)
}

function log(message: string) {
  const seconds = ((Date.now() - startedAt) / 1000).toFixed(1).padStart(4)
  console.log(`${seconds}초  ${message}`)
}

function sleep(ms: number) {
  return new Promise(resolve => setTimeout(resolve, ms))
}

await main()
