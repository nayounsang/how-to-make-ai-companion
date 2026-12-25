// 챕터 3 3장: 실패 스트림 복구하기
// 실행: node examples/ch03/stream-retry.ts

// 공통 형식 (챕터 1 3장, 5장)
interface ChatMessage {
  role: 'system' | 'user' | 'assistant'
  content: string
  interrupted?: true // 완료 이벤트를 받기 전에 멈춘 답이에요
}

interface ChatResult {
  text: string
  finishReason: 'completed' | 'truncated' | 'filtered'
  usage?: { inputTokens: number, outputTokens: number }
}

// 앱의 공통 스트리밍 이벤트
type StreamEvent
  = | { type: 'text-delta', text: string } // 답변 조각
    | { type: 'finish', finishReason: ChatResult['finishReason'], usage?: ChatResult['usage'] } // 끝
    | { type: 'error', message: string } // 스트림 도중 오류

// OpenAI 형식. 이 장에서 쓰는 필드만 적었어요.
interface Usage {
  input_tokens: number
  output_tokens: number
  total_tokens: number
}

// 화면용 메시지
interface UiMessage {
  id: string
  role: 'user' | 'assistant'
  content: string
  status: 'pending' | 'streaming' | 'done' | 'error' | 'aborted'
  finishReason?: ChatResult['finishReason']
  error?: { message: string, retryable: boolean } // 실패했을 때 보여줄 안내
}

const apiKey = process.env.OPENAI_API_KEY

if (!apiKey) {
  console.error('OPENAI_API_KEY를 먼저 설정해 주세요.')
  process.exit(1)
}

// 실패 재현: 'before'는 첫 요청에 503을 돌려주고, 'during'은 첫 응답을 도중에 끊어요.
const FAILURE: 'before' | 'during' | 'none' = 'during'
let failuresLeft = 1

async function flakyFetch(input: string, init: RequestInit): Promise<Response> {
  if (FAILURE === 'before' && failuresLeft > 0) {
    failuresLeft--
    return Response.json({ error: { message: 'Service Unavailable', type: 'server_error', param: null, code: null } }, { status: 503 })
  }

  const response = await fetch(input, init)
  if (FAILURE === 'during' && failuresLeft > 0 && response.ok && response.body) {
    failuresLeft--
    return new Response(cutAfter(response.body, 20), { status: response.status, headers: response.headers })
  }
  return response
}

// 바이트 묶음을 count개 넘긴 뒤 연결이 끊긴 것처럼 오류를 내요.
function cutAfter(body: ReadableStream<Uint8Array>, count: number): ReadableStream<Uint8Array> {
  const reader = body.getReader()
  let read = 0
  return new ReadableStream({
    async pull(controller) {
      if (read++ >= count) {
        await reader.cancel()
        controller.error(new TypeError('terminated'))
        return
      }
      const { done, value } = await reader.read()
      if (done)
        controller.close()
      else
        controller.enqueue(value)
    },
  })
}

// 답을 받기 전에 난 실패
class ChatRequestError extends Error {
  retryable: boolean // 다시 보내면 성공할 수 있는 실패인가요?
  retryAfterMs?: number // 서버가 알려준 대기 시간

  constructor(message: string, retryable: boolean, retryAfterMs?: number) {
    super(message)
    this.retryable = retryable
    this.retryAfterMs = retryAfterMs
  }
}

function isRetryableStatus(status: number) {
  return status === 408 || status === 409 || status === 429 || status >= 500
}

function parseRetryAfter(value: string | null): number | undefined {
  if (!value)
    return undefined
  const seconds = Number(value)
  if (!Number.isNaN(seconds))
    return seconds * 1000
  const date = Date.parse(value) // 날짜로 올 수도 있어요
  return Number.isNaN(date) ? undefined : Math.max(0, date - Date.now())
}

// SSE 읽기
interface SseEvent {
  event: string // 이벤트 이름, event: 줄이 없으면 'message'
  data: string // data: 줄의 내용
}

async function* readSse(body: ReadableStream<Uint8Array>): AsyncGenerator<SseEvent> {
  const decoder = new TextDecoder()
  let buffer = '' // 아직 끝나지 않은 이벤트의 글자

  for await (const bytes of body) {
    buffer += decoder.decode(bytes, { stream: true }) // 잘린 한글은 다음 읽기에서 이어 붙여요
    buffer = buffer.replace(/\r\n/g, '\n')

    let end = buffer.indexOf('\n\n')
    while (end !== -1) {
      const raw = buffer.slice(0, end) // 빈 줄 앞까지가 이벤트 하나예요
      buffer = buffer.slice(end + 2)
      const parsed = parseEvent(raw)
      if (parsed)
        yield parsed
      end = buffer.indexOf('\n\n')
    }
  }
}

function parseEvent(raw: string): SseEvent | undefined {
  let event = 'message'
  const data: string[] = []

  for (const line of raw.split('\n')) {
    if (line.startsWith('event:'))
      event = line.slice(6).trim()
    else if (line.startsWith('data:'))
      data.push(line.slice(5).trimStart())
    // ':'로 시작하는 줄은 연결을 유지하려고 보내는 주석이라 무시해요
  }

  return data.length > 0 ? { event, data: data.join('\n') } : undefined
}

// Responses 어댑터의 stream
async function* streamResponses(messages: ChatMessage[], options: { signal?: AbortSignal } = {}): AsyncGenerator<StreamEvent> {
  let response: Response
  try {
    response = await flakyFetch('https://api.openai.com/v1/responses', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Authorization': `Bearer ${apiKey}`,
      },
      body: JSON.stringify({ model: 'gpt-6-luna', input: messages.map(({ role, content }) => ({ role, content })), stream: true }),
      signal: options.signal,
    })
  }
  catch (error) {
    if (options.signal?.aborted)
      throw error // 취소는 03-2에서 처리해요
    throw new ChatRequestError('서버에 연결하지 못했어요.', true) // 응답을 하나도 못 받았어요
  }

  if (!response.ok || !response.body) {
    const body = await response.json().catch(() => undefined) // 오류 본문이 JSON이 아닐 수도 있어요
    throw new ChatRequestError(
      `요청에 실패했어요: ${response.status} ${body?.error?.message ?? ''}`,
      isRetryableStatus(response.status) && body?.error?.code !== 'insufficient_quota',
      parseRetryAfter(response.headers.get('retry-after')),
    )
  }

  for await (const { data } of readSse(response.body)) {
    const event = JSON.parse(data)

    switch (event.type) {
      case 'response.output_text.delta':
        yield { type: 'text-delta', text: event.delta }
        break
      case 'response.completed':
        yield { type: 'finish', finishReason: 'completed', usage: toUsage(event.response.usage) }
        return
      case 'response.incomplete': {
        const reason = event.response.incomplete_details?.reason
        yield { type: 'finish', finishReason: reason === 'content_filter' ? 'filtered' : 'truncated', usage: toUsage(event.response.usage) }
        return
      }
      case 'response.failed':
        yield { type: 'error', message: event.response.error?.message ?? '응답 생성에 실패했어요.' }
        return
      case 'error':
        yield { type: 'error', message: event.message }
        return
      // 나머지 이벤트는 이 장에서 쓰지 않아요
    }
  }

  yield { type: 'error', message: '완료 이벤트를 받기 전에 응답이 끝났어요.' } // 본문이 조용히 끝났어요
}

function toUsage(usage?: Usage | null): ChatResult['usage'] {
  return usage ? { inputTokens: usage.input_tokens, outputTokens: usage.output_tokens } : undefined
}

// 재시도 대기
const MAX_ATTEMPTS = 3

function backoff(attempt: number) {
  const base = Math.min(1000 * 2 ** (attempt - 1), 8000) // 1초, 2초, 4초 ... 최대 8초
  return base / 2 + Math.random() * (base / 2) // 여러 앱이 같은 순간에 다시 보내지 않게 흩어요
}

function wait(ms: number, signal: AbortSignal) {
  return new Promise<void>((resolve, reject) => {
    const timer = setTimeout(resolve, ms)
    signal.addEventListener('abort', () => {
      clearTimeout(timer)
      reject(signal.reason)
    }, { once: true })
  })
}

// 실패 처리 (중단 처리는 03-2와 같아요)
let currentTurn = 0
let active: { controller: AbortController, message: UiMessage } | undefined

function settleInterrupted(history: ChatMessage[], message: UiMessage) {
  if (message.content === '')
    return // 받은 조각이 없으면 기록에 넣지 않아요
  history.push({ role: 'assistant', content: message.content, interrupted: true })
}

function stop(history: ChatMessage[]) {
  if (!active)
    return
  const { controller, message } = active
  active = undefined
  currentTurn++
  controller.abort()

  message.status = 'aborted'
  settleInterrupted(history, message)
}

async function send(history: ChatMessage[], text: string, message: UiMessage) {
  stop(history)
  history.push({ role: 'user', content: text })
  await run(history, message)
}

async function retry(history: ChatMessage[], message: UiMessage) {
  if (message.status !== 'error' || !message.error?.retryable)
    return // 이미 다시 시도 중이거나, 다시 보내도 같은 결과인 실패예요
  stop(history)

  if (history.at(-1)?.interrupted)
    history.pop() // 실패한 답의 앞부분을 기록에서 빼요
  // 사용자 질문은 이미 기록에 있으니 다시 넣지 않아요

  message.content = '' // 같은 말풍선을 비우고 다시 써요
  message.error = undefined
  await run(history, message)
}

async function run(history: ChatMessage[], message: UiMessage) {
  const controller = new AbortController()
  const turn = ++currentTurn
  message.status = 'pending'
  active = { controller, message }

  for (let attempt = 1; ; attempt++) {
    try {
      for await (const event of streamResponses(history, { signal: controller.signal })) {
        if (turn !== currentTurn)
          return
        switch (event.type) {
          case 'text-delta':
            if (message.content === '')
              process.stdout.write(`[${message.id}] `)
            message.content += event.text
            message.status = 'streaming'
            process.stdout.write(event.text)
            break
          case 'finish':
            message.status = 'done'
            message.finishReason = event.finishReason
            break
          case 'error':
            message.status = 'error'
            message.error = { message: event.message, retryable: true }
            break
        }
      }
      break
    }
    catch (error) {
      if (turn !== currentTurn)
        return // 취소로 난 오류예요. 정리는 stop이 이미 했어요

      const autoRetry = error instanceof ChatRequestError
        && error.retryable
        && message.content === '' // 조각을 하나라도 받았으면 자동으로 다시 보내지 않아요
        && attempt < MAX_ATTEMPTS
      if (!autoRetry) {
        message.status = 'error'
        message.error = error instanceof ChatRequestError
          ? { message: error.message, retryable: error.retryable }
          : { message: '연결이 끊겨 답이 중간에 멈췄어요.', retryable: true }
        break
      }

      const delay = error.retryAfterMs ?? backoff(attempt)
      console.log(`[${message.id}] ${error.message} → ${Math.round(delay)}ms 뒤 다시 보내요 (${attempt + 1}/${MAX_ATTEMPTS})`)
      try {
        await wait(delay, controller.signal)
      }
      catch {
        return // 기다리는 동안 사용자가 멈췄어요
      }
    }
  }

  active = undefined
  if (message.status === 'done')
    history.push({ role: 'assistant', content: message.content })
  else if (message.status === 'error')
    settleInterrupted(history, message)

  if (message.content !== '')
    process.stdout.write('\n')
  console.log(`[${message.id}] 상태: ${message.status}${message.error ? ` (${message.error.message})` : ''}`)
}

function printHistory(history: ChatMessage[]) {
  for (const { role, content, interrupted } of history)
    console.log(`${role}: ${content}${interrupted ? ' (중단됨)' : ''}`)
}

const history: ChatMessage[] = []
const message: UiMessage = { id: '1', role: 'assistant', content: '', status: 'pending' }

await send(history, '스트리밍이 뭔지 자세히 설명해줘.', message)
console.log('--- 대화 기록')
printHistory(history)

if (message.status === 'error') {
  console.log('--- 다시 시도')
  await retry(history, message) // 화면의 다시 시도 버튼을 누른 것과 같아요
  console.log('--- 대화 기록')
  printHistory(history)
}
