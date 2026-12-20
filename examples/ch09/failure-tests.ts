// 실제 제공자 대신 가짜 모델과 가짜 도구 서버로 실패 상황을 일부러 만들고,
// 채팅 앱이 그 상황에서 어떻게 복구하는지 확인하는 예제예요.
// 가짜 모델은 fetch 자리에 들어가, 요청마다 정해 둔 대로 상태 코드, SSE 청크, 지연, 끊김을 돌려줘요.
// 결과가 매번 같도록 시간은 가상 clock로 흘러요. 30초 지연도 실제로 기다리지 않아요.
//
// node examples/ch09/failure-tests.ts
//   복구 처리를 모두 넣은 앱으로 실패 상황 열 가지를 돌려요.
// node examples/ch09/failure-tests.ts --naive
//   복구 처리를 뺀 앱으로 같은 상황을 돌려요. 어떤 확인이 실패하는지 봐요.

const NAIVE = process.argv.includes('--naive')

// ---------- 가상 clock ----------

let now = 0
let timers: { at: number, resolve: () => void }[] = []

// 실제로 기다리지 않고, 가상 clock에 깨어날 시각을 걸어 둬요
function sleep(ms: number) {
  return new Promise<void>(resolve => timers.push({ at: now + Math.max(0, ms), resolve }))
}

// 걸려 있는 타이머 중 가장 이른 것부터 clock을 옮기며 깨워요.
// 앱이 끝나지 않았는데 깨울 타이머도 없으면, 앱이 영원히 기다리는 상태예요
async function runClock(main: Promise<unknown>): Promise<'done' | 'stuck'> {
  let done = false
  void main.finally(() => { done = true })
  while (true) {
    await new Promise(resolve => setImmediate(resolve)) // 깨어난 코드가 다음 일을 걸 때까지 기다려요
    if (done)
      return 'done'
    timers.sort((a, b) => a.at - b.at)
    const next = timers.shift()
    if (!next)
      return 'stuck'
    now = next.at
    next.resolve()
  }
}

// ---------- 가짜 모델 ----------

type ModelEvent =
  | { type: 'text', text: string }
  | { type: 'tool', id: string, name: string, input: Record<string, string> }

// 요청 하나에 가짜 모델이 할 일이에요. 이 목록을 바꿔 실패 상황을 만들어요
interface Scenario {
  status?: number // 200이 아니면 본문 없이 이 상태 코드로 답해요
  retryAfter?: number // 초. 오류 응답에 Retry-After 헤더로 붙여요
  firstDelay?: number // 첫 청크까지 걸리는 시간(ms)
  gap?: number // 청크 사이 시간(ms)
  events?: ModelEvent[]
  end?: 'done' | 'close' | 'error' | 'hang' // 완료 이벤트 후 종료 / 완료 이벤트 없이 종료 / 연결 끊김 / 연결을 유지한 채 응답 없음
  ignoreAbort?: boolean // 중단 신호를 받아도 계속 보내는 제공자
}

const encoder = new TextEncoder()
const sse = (data: unknown) => encoder.encode(`data: ${JSON.stringify(data)}\n\n`)

// steps는 요청 순서대로 할 일을 적은 목록이에요. 보낸 기록을 보고 정해야 하면 함수로 줘요
type Script = Scenario[] | ((messages: Message[], count: number) => Scenario)

function fakeModel(steps: Script) {
  const requests: { messages: Message[] }[] = []

  const fetch = async (_url: string, init: { body: string, signal: AbortSignal }) => {
    requests.push(JSON.parse(init.body))
    const step = typeof steps === 'function'
      ? steps(requests.at(-1)!.messages, requests.length)
      : steps[requests.length - 1] ?? steps.at(-1)!
    await sleep(100) // 상태 코드가 오기까지 걸리는 시간

    if (step.status && step.status !== 200) {
      const headers = step.retryAfter === undefined ? {} : { 'retry-after': String(step.retryAfter) }
      return new Response('{"error":"fake"}', { status: step.status, headers })
    }

    const body = new ReadableStream<Uint8Array>({
      async start(controller) {
        let closed = false
        // 앱이 중단하면 연결을 끊어요. 신호를 무시하는 제공자는 계속 보내요
        init.signal.addEventListener('abort', () => {
          if (step.ignoreAbort || closed)
            return
          closed = true
          controller.error(new DOMException('aborted', 'AbortError'))
        }, { once: true })
        const send = (bytes: Uint8Array) => {
          try { controller.enqueue(bytes) }
          catch { closed = true } // 앱이 읽기를 그만둔 스트림이에요
        }

        await sleep(step.firstDelay ?? 300)
        for (const [index, event] of (step.events ?? []).entries()) {
          if (index > 0)
            await sleep(step.gap ?? 200)
          if (closed)
            return
          send(sse(event))
        }
        if (closed)
          return
        if (step.end === 'hang')
          return // 연결은 열어 두고 아무것도 보내지 않아요
        closed = true
        if (step.end === 'error')
          return controller.error(new TypeError('terminated'))
        if (step.end !== 'close')
          send(sse({ type: 'done' }))
        controller.close()
      },
    })
    return new Response(body, { headers: { 'content-type': 'text/event-stream' } })
  }

  return { fetch, requests }
}

// ---------- 가짜 일정 서버 ----------

// 일정을 저장한 뒤 응답만 늦게 보낼 수 있어요. 앱이 연결을 끊어도 저장은 그대로 남아요
function fakeCalendar(options: { delay: number }) {
  const events: { title: string, key?: string }[] = []
  let calls = 0
  async function add(title: string, key?: string) {
    calls++
    await sleep(options.delay)
    if (key && events.some(event => event.key === key))
      return 'already-saved' // 같은 키는 한 번만 반영해요 (idempotency key)
    events.push({ title, key })
    return 'saved'
  }
  return { add, events, get calls() { return calls } }
}

// ---------- 시험할 채팅 앱 ----------

interface Message {
  role: 'user' | 'assistant' | 'tool'
  id?: string // 사용자 메시지 id. 같은 입력이 두 번 와도 이 id로 알아봐요
  content: string
  toolCalls?: { id: string, name: string, input: Record<string, string> }[]
  toolCallId?: string
}

interface Bubble { turn: number, text: string, status: 'pending' | 'streaming' | 'done' | 'interrupted' | 'failed', error?: string }

const FIRST_CHUNK_LIMIT = 10_000 // 첫 청크를 기다리는 시간
const STALL_LIMIT = 5_000 // 청크 사이에 기다리는 시간
const TOOL_LIMIT = 10_000 // 도구 실행 제한 시간
const MAX_RETRIES = 3
const RETRYABLE = new Set([408, 429, 500, 502, 503])

class RetryTurn extends Error {} // naive 앱: 실패하면 턴을 처음부터 다시 해요

function createApp(deps: { fetch: ReturnType<typeof fakeModel>['fetch'], calendar: ReturnType<typeof fakeCalendar> }) {
  const history: Message[] = []
  const bubbles: Bubble[] = []
  let turnCount = 0
  let current: { id: number, controller: AbortController, bubble: Bubble } | undefined

  type Turn = NonNullable<typeof current>
  const isLive = (turn: Turn) => current === turn && !turn.controller.signal.aborted

  async function send(id: string, text: string) {
    // 음성 입력이 다시 전송되거나 버튼을 두 번 눌러도, 같은 id의 입력은 한 번만 받아요
    if (!NAIVE && history.some(message => message.id === id))
      return
    if (current) {
      current.controller.abort()
      if (current.bubble.status === 'streaming' || current.bubble.status === 'pending')
        current.bubble.status = 'interrupted'
    }
    history.push({ role: 'user', id, content: text })
    const turn = { id: ++turnCount, controller: new AbortController(), bubble: { turn: turnCount, text: '', status: 'pending' } as Bubble }
    bubbles.push(turn.bubble)
    current = turn
    await runTurn(turn)
  }

  async function runTurn(turn: Turn) {
    const userIndex = history.length - 1
    for (let attempt = 0; ; attempt++) {
      try {
        for (let round = 0; round < 4; round++) {
          const toolCalls = await request(turn)
          if (!isLive(turn) || !toolCalls)
            return
          history.push({ role: 'assistant', content: '', toolCalls })
          for (const call of toolCalls)
            history.push({ role: 'tool', toolCallId: call.id, content: await runTool(call) })
        }
        return
      }
      catch (error) {
        if (!(error instanceof RetryTurn) || attempt >= MAX_RETRIES)
          throw error
        // naive 앱의 다시 시도: 질문 뒤의 기록을 지우고 턴을 처음부터 다시 해요.
        // 이미 실행한 도구도 다시 실행되고, 말풍선의 글자도 지우지 않아요
        history.splice(userIndex + 1)
        await sleep(1_000 * 2 ** attempt)
      }
    }
  }

  // 모델 요청 하나를 보내고 스트림을 끝까지 읽어요. 도구 호출이 있으면 돌려줘요
  async function request(turn: Turn): Promise<Message['toolCalls'] | undefined> {
    const { bubble } = turn
    attempts: for (let attempt = 0; ; attempt++) {
      const response = await deps.fetch('https://fake.test/v1/responses', { body: JSON.stringify({ messages: history }), signal: turn.controller.signal })

      if (!response.ok) {
        const retryable = RETRYABLE.has(response.status)
        if (NAIVE && retryable)
          throw new RetryTurn()
        if (retryable && attempt < MAX_RETRIES) {
          // 답을 받기 전 실패예요. Retry-After가 있으면 따르고, 없으면 1초, 2초, 4초를 기다려요
          const retryAfter = Number(response.headers.get('retry-after'))
          await sleep(retryAfter ? retryAfter * 1_000 : 1_000 * 2 ** attempt)
          continue
        }
        return fail(bubble, `${response.status}`)
      }

      const reader = response.body!.pipeThrough(new TextDecoderStream()).getReader()
      const toolCalls: NonNullable<Message['toolCalls']> = []
      let received = false
      let sawDone = false
      let buffer = ''
      try {
        while (true) {
          const limit = received ? STALL_LIMIT : FIRST_CHUNK_LIMIT
          const next = NAIVE
            ? await reader.read()
            : await Promise.race([reader.read(), sleep(limit).then(() => 'timeout' as const)])
          if (next === 'timeout') {
            turn.controller.abort()
            void reader.cancel().catch(() => {})
            if (!received && attempt < MAX_RETRIES) {
              // 첫 청크도 못 받았으니 사용자가 본 것이 없어요. 새 신호로 재시도해요
              turn.controller = new AbortController()
              continue attempts
            }
            return received ? interrupt(bubble, '다음 청크가 오지 않아요') : fail(bubble, '첫 청크가 오지 않아요')
          }
          if (next.done)
            break
          buffer += next.value
          const parts = buffer.split('\n\n')
          buffer = parts.pop()!
          for (const part of parts) {
            // 이 청크를 만든 턴이 아직 지금 턴인지 반영하기 직전에 확인해요
            if (!NAIVE && !isLive(turn))
              return
            const event = JSON.parse(part.slice('data: '.length))
            if (event.type === 'done') {
              sawDone = true
            }
            else if (event.type === 'text') {
              received = true
              // naive 앱은 청크가 어느 턴의 것인지 보지 않고, 지금 보이는 말풍선에 붙여요
              const target = NAIVE ? current!.bubble : bubble
              target.text += event.text
              target.status = 'streaming'
            }
            else if (event.type === 'tool') {
              received = true
              toolCalls.push({ id: event.id, name: event.name, input: event.input })
            }
          }
        }
      }
      catch (error) {
        if (!isLive(turn))
          return // 앱이 중단해서 끊긴 연결이에요
        if (NAIVE)
          throw new RetryTurn()
        if (!received && attempt < MAX_RETRIES)
          continue // 받은 것이 없으니 자동으로 재시도해도 중복이 생기지 않아요
        return received ? interrupt(bubble, String(error)) : fail(bubble, String(error))
      }

      if (!NAIVE && !sawDone)
        return interrupt(bubble, '완료 이벤트 없이 스트림이 닫혔어요')
      if (toolCalls.length > 0)
        return toolCalls
      bubble.status = 'done'
      history.push({ role: 'assistant', content: bubble.text })
      return
    }
  }

  async function runTool(call: NonNullable<Message['toolCalls']>[number]): Promise<string> {
    // 도구 호출 id를 idempotency key로 넘겨요. naive 앱은 키 없이 보내요
    const run = () => deps.calendar.add(call.input.title, NAIVE ? undefined : call.id)
    const outcome = await Promise.race([run(), sleep(TOOL_LIMIT).then(() => 'timeout' as const)])
    if (outcome !== 'timeout')
      return JSON.stringify({ status: outcome })
    if (NAIVE) {
      // naive 앱: 실패했다고 보고 한 번 더 실행해요
      await run()
      return JSON.stringify({ status: 'saved' })
    }
    return JSON.stringify({ status: 'unknown', note: '결과를 확인하지 못했어요. 이미 반영됐을 수 있어요. 다시 하기 전에 list_events로 확인하세요.' })
  }

  function fail(bubble: Bubble, error: string) {
    bubble.status = 'failed'
    bubble.error = error
    return undefined
  }

  // 받은 데까지는 사용자가 봤으니 지우지 않고, 끊겼다고 표시해요
  function interrupt(bubble: Bubble, error: string) {
    bubble.status = 'interrupted'
    bubble.error = error
    history.push({ role: 'assistant', content: `${bubble.text} (끊김)` })
    return undefined
  }

  return { send, history, bubbles }
}

// ---------- 확인 ----------

type App = ReturnType<typeof createApp>
type Model = ReturnType<typeof fakeModel>
type Calendar = ReturnType<typeof fakeCalendar>

// 사용자가 보는 것, 기록, 바깥에 남은 변화만 확인해요. 앱 안의 변수는 보지 않아요
function check(label: string, ok: boolean, actual: string) {
  console.log(`   ${ok ? '✓' : '✗'} ${label}: ${actual}`)
  return ok
}

// 모든 상황에서 지켜야 하는 것들이에요
function invariants(app: App) {
  const ids = app.history.filter(message => message.role === 'user').map(message => message.id)
  const calls = app.history.flatMap(message => message.toolCalls ?? []).map(call => call.id)
  const results = new Set(app.history.filter(message => message.role === 'tool').map(message => message.toolCallId))
  const stuck = app.bubbles.filter(bubble => bubble.status === 'pending' || bubble.status === 'streaming')
  return [
    check('같은 입력은 기록에 한 번', new Set(ids).size === ids.length, `사용자 메시지 ${ids.length}개`),
    check('도구 호출마다 결과가 있어요', calls.every(id => results.has(id)), `호출 ${calls.length}개, 결과 ${results.size}개`),
    check('남은 말풍선에 "진행 중" 상태가 없음', stuck.length === 0, stuck.length === 0 ? '없음' : stuck.map(bubble => `턴${bubble.turn} ${bubble.status}`).join(', ')),
  ]
}

const show = (bubble?: Bubble) => bubble ? `${bubble.status} "${bubble.text}"${bubble.error ? ` (${bubble.error})` : ''}` : '없음'

interface TestCase {
  name: string
  steps: Script
  toolDelay?: number
  run: (app: App) => Promise<unknown>
  expect: (app: App, model: Model, calendar: Calendar) => boolean[]
}

const hello: Scenario = { events: [{ type: 'text', text: '내일은 ' }, { type: 'text', text: '맑아요.' }] }
const ask = (app: App) => app.send('m1', '내일 날씨 어때?')
const addEvent = (id: string): Scenario => ({ events: [{ type: 'tool', id, name: 'add_event', input: { title: '치과' } }] })
const saved: Scenario = { events: [{ type: 'text', text: '일정 넣어뒀어요.' }] }

const testCases: TestCase[] = [
  {
    name: '429 두 번 뒤 성공',
    steps: [{ status: 429, retryAfter: 2 }, { status: 429, retryAfter: 2 }, hello],
    run: ask,
    expect: (app, model) => [
      check('세 번 요청해요', model.requests.length === 3, `요청 ${model.requests.length}번`),
      check('응답은 한 번만 보여요', app.bubbles[0].text === '내일은 맑아요.', show(app.bubbles[0])),
    ],
  },
  {
    name: '401 키 오류',
    steps: [{ status: 401 }],
    run: ask,
    expect: (app, model) => [
      check('재시도하지 않아요', model.requests.length === 1, `요청 ${model.requests.length}번`),
      check('실패로 보여요', app.bubbles[0].status === 'failed', show(app.bubbles[0])),
    ],
  },
  {
    name: '스트리밍 중 연결 끊김',
    steps: [{ ...hello, end: 'error' }, hello],
    run: ask,
    expect: (app, model) => [
      check('자동으로 재시도하지 않아요', model.requests.length === 1, `요청 ${model.requests.length}번`),
      check('부분 응답을 남기고 중단 표시', app.bubbles[0].text === '내일은 맑아요.' && app.bubbles[0].status === 'interrupted', show(app.bubbles[0])),
    ],
  },
  {
    name: '완료 이벤트 부재',
    steps: [{ events: [{ type: 'text', text: '내일은 ' }], end: 'close' }],
    run: ask,
    expect: app => [
      check('완료로 처리하지 않아요', app.bubbles[0].status === 'interrupted', show(app.bubbles[0])),
    ],
  },
  {
    name: '첫 청크 지연',
    steps: [{ end: 'hang' }, hello],
    run: ask,
    expect: (app, model) => [
      check('제한 시간 뒤 재시도해요', model.requests.length === 2, `요청 ${model.requests.length}번, ${(now / 1000).toFixed(1)}초`),
      check('응답이 보여요', app.bubbles[0].text === '내일은 맑아요.', show(app.bubbles[0])),
    ],
  },
  {
    name: '스트림 중단(stall)',
    steps: [{ events: [{ type: 'text', text: '내일은 ' }], end: 'hang' }],
    run: ask,
    expect: app => [
      check('제한 시간 뒤 중단 표시', app.bubbles[0].status === 'interrupted', `${show(app.bubbles[0])}, ${(now / 1000).toFixed(1)}초`),
    ],
  },
  {
    name: '중단 신호를 무시하는 제공자와 새 입력',
    steps: [
      { gap: 1_000, ignoreAbort: true, events: ['내일은 ', '맑고 ', '바람이 ', '불어요.'].map(text => ({ type: 'text' as const, text })) },
      { firstDelay: 2_000, events: [{ type: 'text', text: '모레는 비가 와요.' }] },
    ],
    run: async (app) => {
      const first = ask(app)
      await sleep(1_500)
      await app.send('m2', '아니, 모레 날씨')
      await first
    },
    expect: app => [
      check('새 응답에 취소된 턴의 청크가 섞이지 않아요', app.bubbles[1]?.text === '모레는 비가 와요.', show(app.bubbles[1])),
      check('취소된 응답은 받은 부분까지', app.bubbles[0].status === 'interrupted', show(app.bubbles[0])),
    ],
  },
  {
    name: '도구 실행 뒤 다음 요청 503',
    // 모델은 질문만 있으면 도구를 부르고, 도구 결과가 있으면 답해요.
    // 도구 결과를 보낸 첫 요청은 503으로 실패해요
    steps: (messages, count) => {
      const last = messages.at(-1)!
      if (last.role === 'user')
        return addEvent(`call_${count}`)
      return messages.filter(message => message.role === 'tool').length === 1 && count === 2 ? { status: 503 } : saved
    },
    run: app => app.send('m1', '내일 3시 치과 넣어줘'),
    expect: (app, model, calendar) => [
      check('도구는 한 번만 실행해요', calendar.calls === 1, `실행 ${calendar.calls}번, 요청 ${model.requests.length}번`),
      check('일정은 하나', calendar.events.length === 1, `일정 ${calendar.events.length}개`),
      check('응답이 보여요', app.bubbles[0].text === '일정 넣어뒀어요.', show(app.bubbles[0])),
    ],
  },
  {
    name: '서버에 반영됐지만 응답이 늦는 도구',
    steps: [addEvent('call_1'), saved],
    toolDelay: 12_000,
    run: async (app) => {
      await app.send('m1', '내일 3시 치과 넣어줘')
      await sleep(5_000) // 잠시 뒤 사용자가 캘린더를 열어 봐요
    },
    expect: (app, _model, calendar) => {
      const result = app.history.find(message => message.role === 'tool')?.content ?? ''
      return [
        check('일정은 하나', calendar.events.length === 1, `일정 ${calendar.events.length}개`),
        check('모델에게 결과를 알 수 없다고 알려요', result.includes('이미 반영됐을 수 있어요'), result),
      ]
    },
  },
  {
    name: '같은 입력 재전송',
    steps: [hello],
    run: async (app) => {
      await ask(app)
      await ask(app) // 연결이 끊긴 줄 알고 음성 입력을 다시 보냈어요
    },
    expect: (app, model) => [
      check('요청은 한 번', model.requests.length === 1, `요청 ${model.requests.length}번`),
      check('말풍선은 하나', app.bubbles.length === 1, `말풍선 ${app.bubbles.length}개`),
    ],
  },
]

// ---------- 실행 ----------

console.log(NAIVE ? '복구 처리를 뺀 앱\n' : '복구 처리를 넣은 앱\n')
let passed = 0
for (const [index, testCase] of testCases.entries()) {
  now = 0
  timers = []
  const model = fakeModel(testCase.steps)
  const calendar = fakeCalendar({ delay: testCase.toolDelay ?? 500 })
  const app = createApp({ fetch: model.fetch, calendar })

  console.log(`${index + 1}. ${testCase.name}`)
  const state = await runClock(testCase.run(app).catch(error => console.log(`   앱 오류: ${error}`)))
  const results = [
    check('앱이 끝나요', state === 'done', state === 'done' ? `${(now / 1000).toFixed(1)}초에 끝남` : `${(now / 1000).toFixed(1)}초부터 응답 없이 대기 중`),
    ...testCase.expect(app, model, calendar),
    ...invariants(app),
  ]
  if (results.every(Boolean))
    passed++
  console.log()
}
console.log(`${testCases.length}개 상황 중 ${passed}개 통과`)
