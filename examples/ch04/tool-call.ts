// 챕터 4 1장: 모델에 도구 연동하기
// 실행: node examples/ch04/tool-call.ts

// 공통 형식 (챕터 1 3장, 5장)
interface ChatMessage {
  role: 'system' | 'user' | 'assistant'
  content: string
}

// 공통 도구 형식 (이 장에서 추가)
interface ToolDefinition {
  name: string
  description: string
  parameters: object // JSON Schema
}

interface ToolCall {
  id: string // 제공자가 준 호출 식별자
  name: string
  input: unknown // 어댑터가 파싱까지 마친 입력값
}

interface ChatResult {
  text: string
  toolCalls: ToolCall[]
  finishReason: 'completed' | 'truncated' | 'filtered' | 'tool-calls'
  usage?: { inputTokens: number, outputTokens: number }
}

// OpenAI Responses 형식. 이 장에서 쓰는 필드만 적었어요.
interface OutputItem {
  type: string
}

interface OutputText {
  type: 'output_text'
  text: string
}

interface OutputMessage extends OutputItem {
  type: 'message'
  role: 'assistant'
  content: { type: string }[]
}

interface FunctionCall extends OutputItem {
  type: 'function_call'
  id: string
  call_id: string
  name: string
  arguments: string // JSON 문자열
  status: 'in_progress' | 'completed' | 'incomplete'
}

interface Usage {
  input_tokens: number
  output_tokens: number
  total_tokens: number
}

interface ModelResponse {
  status: 'completed' | 'incomplete' | 'failed' | 'in_progress' | 'cancelled' | 'queued'
  incomplete_details?: { reason: string } | null
  output: OutputItem[]
  usage?: Usage | null
}

interface ErrorResponse {
  error: {
    message: string
    type: string
    param: string | null
    code: string | null
  }
}

const apiKey = process.env.OPENAI_API_KEY

if (!apiKey) {
  console.error('OPENAI_API_KEY를 먼저 설정해 주세요.')
  process.exit(1)
}

const weatherTool: ToolDefinition = {
  name: 'get_weather',
  description: '도시의 현재 날씨를 조회해요. 사용자가 지금 날씨, 기온, 비나 눈이 오는지 물을 때 써요. 예보는 조회하지 못해요.',
  parameters: {
    type: 'object',
    properties: {
      city: {
        type: 'string',
        description: '날씨를 조회할 도시의 영어 이름. 예: Seoul, Tokyo',
      },
      unit: {
        type: 'string',
        enum: ['celsius', 'fahrenheit'],
        description: '온도 단위',
      },
    },
    required: ['city', 'unit'],
    additionalProperties: false,
  },
}

function toFinishReason(data: ModelResponse): ChatResult['finishReason'] {
  if (data.status === 'incomplete')
    return data.incomplete_details?.reason === 'content_filter' ? 'filtered' : 'truncated'
  return 'completed'
}

function toUsage(usage?: Usage | null): ChatResult['usage'] {
  return usage ? { inputTokens: usage.input_tokens, outputTokens: usage.output_tokens } : undefined
}

// Responses 어댑터의 chat
async function chat(messages: ChatMessage[], options?: { tools?: ToolDefinition[] }): Promise<ChatResult> {
  const response = await fetch('https://api.openai.com/v1/responses', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'Authorization': `Bearer ${apiKey}`,
    },
    body: JSON.stringify({
      model: 'gpt-6-luna',
      input: messages,
      tools: options?.tools?.map(tool => ({ type: 'function', ...tool, strict: true })),
      tool_choice: 'auto',
    }),
  })

  if (!response.ok) {
    const { error }: ErrorResponse = await response.json()
    throw new Error(`요청에 실패했어요: ${response.status} ${error.message}`)
  }

  const data: ModelResponse = await response.json()
  const message = data.output.find((item): item is OutputMessage => item.type === 'message')
  const text = message?.content.find((part): part is OutputText => part.type === 'output_text')?.text ?? ''
  const toolCalls = data.output
    .filter((item): item is FunctionCall => item.type === 'function_call')
    .map(call => ({ id: call.call_id, name: call.name, input: JSON.parse(call.arguments) }))

  return {
    text,
    toolCalls,
    finishReason: toolCalls.length > 0 ? 'tool-calls' : toFinishReason(data),
    usage: toUsage(data.usage),
  }
}

const questions = [
  '지금 서울 날씨 어때?',
  '안녕!',
  '날씨 API가 뭐야?',
  '서울이랑 도쿄 날씨 알려줘',
]

for (const [index, question] of questions.entries()) {
  if (index > 0)
    console.log('---')

  console.log(`> ${question}`)
  const result = await chat([{ role: 'user', content: question }], { tools: [weatherTool] })

  console.log('종료 이유:', result.finishReason)
  if (result.text)
    console.log('답변:', result.text)
  for (const call of result.toolCalls)
    console.log(`도구 호출: ${call.name}`, call.input, `(id: ${call.id})`)
}
