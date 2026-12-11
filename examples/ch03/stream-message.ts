// 챕터 3 1장: 응답 조각을 받아 한 메시지로 보여주기
// 실행: node examples/ch03/stream-message.ts

// 공통 형식 (챕터 1 3장, 5장)
interface ChatMessage {
  role: 'system' | 'user' | 'assistant'
  content: string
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
  status: 'pending' | 'streaming' | 'done' | 'error'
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
async function* streamResponses(messages: ChatMessage[]): AsyncGenerator<StreamEvent> {
  const response = await fetch('https://api.openai.com/v1/responses', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'Authorization': `Bearer ${apiKey}`,
    },
    body: JSON.stringify({ model: 'gpt-6-luna', input: messages, stream: true }),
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

// 조각을 한 메시지로 이어 붙이기
async function send(history: ChatMessage[], text: string, render: (message: UiMessage, delta?: string) => void) {
  history.push({ role: 'user', content: text })

  const message: UiMessage = { id: crypto.randomUUID(), role: 'assistant', content: '', status: 'pending' }
  render(message)

  let usage: ChatResult['usage']

  for await (const event of streamResponses(history)) {
    switch (event.type) {
      case 'text-delta':
        message.content += event.text
        message.status = 'streaming'
        render(message, event.text)
        break
      case 'finish':
        message.status = 'done'
        message.finishReason = event.finishReason
        usage = event.usage
        render(message)
        break
      case 'error':
        message.status = 'error'
        render(message)
        break
    }
  }

  if (message.status === 'done')
    history.push({ role: 'assistant', content: message.content })

  return { message, usage }
}

// 터미널에서는 render 대신 도착한 조각을 바로 출력해요
const history: ChatMessage[] = []
const startedAt = performance.now()
let firstDeltaAt: number | undefined

const { message, usage } = await send(history, '스트리밍이 뭔지 세 문장으로 설명해줘.', (_message, delta) => {
  if (delta === undefined)
    return
  firstDeltaAt ??= performance.now()
  process.stdout.write(delta)
})

const endedAt = performance.now()

console.log('\n---')
console.log('상태:', message.status)
console.log('종료 이유:', message.finishReason ?? '-')
if (firstDeltaAt !== undefined)
  console.log(`첫 조각까지: ${Math.round(firstDeltaAt - startedAt)}ms / 전체: ${Math.round(endedAt - startedAt)}ms`)
if (usage)
  console.log(`토큰: 입력 ${usage.inputTokens} + 출력 ${usage.outputTokens}`)
