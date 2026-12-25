// 챕터 3 2장: 중단 처리하기
// 실행: node examples/ch03/stream-abort.ts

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

interface ErrorResponse {
  error: {
    message: string
    type: string
    param: string | null
    code: string | null
  }
}

// 화면용 메시지
interface UiMessage {
  id: string
  role: 'user' | 'assistant'
  content: string
  status: 'pending' | 'streaming' | 'done' | 'error' | 'aborted'
  finishReason?: ChatResult['finishReason']
}

const apiKey = process.env.OPENAI_API_KEY

if (!apiKey) {
  console.error('OPENAI_API_KEY를 먼저 설정해 주세요.')
  process.exit(1)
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
  const response = await fetch('https://api.openai.com/v1/responses', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'Authorization': `Bearer ${apiKey}`,
    },
    body: JSON.stringify({ model: 'gpt-6-luna', input: messages.map(({ role, content }) => ({ role, content })), stream: true }),
    signal: options.signal, // 취소 신호를 fetch까지 넘겨요
  })

  if (!response.ok || !response.body) {
    const { error }: ErrorResponse = await response.json()
    throw new Error(`요청에 실패했어요: ${response.status} ${error.message}`)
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
}

function toUsage(usage?: Usage | null): ChatResult['usage'] {
  return usage ? { inputTokens: usage.input_tokens, outputTokens: usage.output_tokens } : undefined
}

// 중단 처리
let currentTurn = 0
let active: { controller: AbortController, message: UiMessage } | undefined

function settleAborted(history: ChatMessage[], message: UiMessage) {
  if (message.content === '')
    return // 받은 조각이 없으면 기록에 넣지 않아요
  history.push({ role: 'assistant', content: message.content, interrupted: true }) // 중단 표시와 함께 남겨요
}

function stop(history: ChatMessage[]) {
  if (!active)
    return
  const { controller, message } = active
  active = undefined
  currentTurn++ // 이제부터 이전 스트림의 조각은 모두 늦은 조각이에요
  controller.abort()

  message.status = 'aborted'
  settleAborted(history, message) // 새 질문보다 먼저 기록에 남겨요
  console.log('\n--- 정지')
  console.log(`[${message.id}] 상태: ${message.status}`)
}

async function send(history: ChatMessage[], text: string, id: string) {
  stop(history) // 이전 답을 먼저 정리해요

  const controller = new AbortController()
  const turn = ++currentTurn
  history.push({ role: 'user', content: text })
  const message: UiMessage = { id, role: 'assistant', content: '', status: 'pending' }
  active = { controller, message }

  try {
    for await (const event of streamResponses(history, { signal: controller.signal })) {
      if (turn !== currentTurn)
        return // 늦은 조각이에요. 정리는 stop이 이미 했어요
      switch (event.type) {
        case 'text-delta':
          if (message.content === '')
            process.stdout.write(`[${id}] `)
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
          break
      }
    }
  }
  catch (error) {
    if (turn !== currentTurn)
      return // 취소로 난 오류예요
    message.status = 'error'
    console.error(error)
  }

  active = undefined
  if (message.status === 'done')
    history.push({ role: 'assistant', content: message.content })
  console.log(`\n[${id}] 상태: ${message.status}`)
}

const STOP_AFTER_MS = 1000 // 0으로 바꾸면 첫 조각 전에 멈춰요
const history: ChatMessage[] = []

const first = send(history, '스트리밍이 뭔지 자세히 설명해줘.', '1')
await new Promise(resolve => setTimeout(resolve, STOP_AFTER_MS))
const second = send(history, '한 문장으로 줄여줘.', '2') // 답이 끝나기 전에 새 질문을 보내요
await Promise.all([first, second])

console.log('--- 대화 기록')
for (const { role, content, interrupted } of history)
  console.log(`${role}: ${content}${interrupted ? ' (중단됨)' : ''}`)
