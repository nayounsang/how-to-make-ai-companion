// 챕터 4 2장: 도구를 실행하고 결과 돌려주기
// 실행: npm install zod 후 node examples/ch04/tool-result.ts

import { z } from 'zod'

// 공통 도구 형식 (챕터 4 1장)
interface ToolDefinition {
  name: string
  description: string
  parameters: object // JSON Schema
}

interface ToolCall {
  id: string
  name: string
  input: unknown
}

// 공통 메시지 형식. 도구 호출과 결과를 담도록 넓혔어요.
type ChatMessage =
  | { role: 'system' | 'user', content: string }
  | { role: 'assistant', content: string, toolCalls?: ToolCall[] }
  | { role: 'tool', toolCallId: string, content: string, isError?: boolean }

interface ChatResult {
  text: string
  toolCalls: ToolCall[]
  finishReason: 'completed' | 'truncated' | 'filtered' | 'tool-calls'
  usage?: { inputTokens: number, outputTokens: number }
}

// OpenAI Responses 형식. 이 장에서 쓰는 필드만 적었어요.
type InputItem =
  | { role: 'system' | 'user' | 'assistant', content: string }
  | { type: 'function_call', call_id: string, name: string, arguments: string }
  | { type: 'function_call_output', call_id: string, output: string }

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
  arguments: string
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

// 공통 메시지를 Responses의 input 항목으로 바꿔요.
function toInput(messages: ChatMessage[]): InputItem[] {
  return messages.flatMap((message): InputItem[] => {
    if (message.role === 'tool') {
      const output = message.isError ? `오류: ${message.content}` : message.content
      return [{ type: 'function_call_output', call_id: message.toolCallId, output }]
    }
    if (message.role === 'assistant' && message.toolCalls?.length) {
      const items: InputItem[] = message.content ? [{ role: 'assistant', content: message.content }] : []
      for (const call of message.toolCalls)
        items.push({ type: 'function_call', call_id: call.id, name: call.name, arguments: JSON.stringify(call.input) })
      return items
    }
    return [{ role: message.role, content: message.content }]
  })
}

function toFinishReason(data: ModelResponse): ChatResult['finishReason'] {
  if (data.status === 'incomplete')
    return data.incomplete_details?.reason === 'content_filter' ? 'filtered' : 'truncated'
  return 'completed'
}

function toUsage(usage?: Usage | null): ChatResult['usage'] {
  return usage ? { inputTokens: usage.input_tokens, outputTokens: usage.output_tokens } : undefined
}

async function chat(messages: ChatMessage[], options?: { tools?: ToolDefinition[] }): Promise<ChatResult> {
  const response = await fetch('https://api.openai.com/v1/responses', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'Authorization': `Bearer ${apiKey}`,
    },
    body: JSON.stringify({
      model: 'gpt-6-luna',
      input: toInput(messages),
      tools: options?.tools?.map(tool => ({ type: 'function', ...tool, strict: true })),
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

// 도구 하나를 이루는 이름, 설명, 입력 스키마, 실행
interface Tool<Input> {
  definition: ToolDefinition // 요청에 담아 모델에게 보여줄 정의
  schema: z.ZodType<Input> // 모델이 보낸 입력값을 검사할 규칙
  execute: (input: Input, signal: AbortSignal) => Promise<unknown>
}

const weatherInputSchema = z.object({
  city: z.string()
    .trim()
    .refine(city => city.length > 0, 'city에 도시 이름을 넣어 주세요.')
    .refine(city => city.length <= 100, 'city가 너무 길어요.')
    .describe('날씨를 조회할 도시의 영어 이름. 예: Seoul, Tokyo'),
  unit: z.enum(['celsius', 'fahrenheit']).describe('온도 단위'),
})

type WeatherInput = z.infer<typeof weatherInputSchema>

// 입력값이 틀렸을 때 던지는 예외. 모델이 고칠 수 있는 오류예요.
class ToolInputError extends Error {}

interface Place {
  name: string
  country: string
  latitude: number
  longitude: number
}

// 1. 도시 이름으로 좌표를 찾아요.
async function findPlace(city: string, signal: AbortSignal): Promise<Place> {
  const url = new URL('https://geocoding-api.open-meteo.com/v1/search')
  url.searchParams.set('name', city)
  url.searchParams.set('count', '1')
  const response = await fetch(url, { signal })
  if (!response.ok)
    throw new Error(`좌표 서비스가 응답하지 않아요: ${response.status}`)

  const { results } = await response.json()
  const place = results?.[0]
  if (!place)
    throw new ToolInputError(`'${city}'라는 도시를 찾지 못했어요. 영어 도시 이름으로 다시 시도해 주세요.`)
  return place
}

// 2. 좌표로 현재 날씨를 조회해요.
async function fetchCurrentWeather(place: Place, unit: WeatherInput['unit'], signal: AbortSignal) {
  const url = new URL('https://api.open-meteo.com/v1/forecast')
  url.searchParams.set('latitude', String(place.latitude))
  url.searchParams.set('longitude', String(place.longitude))
  url.searchParams.set('current', 'temperature_2m,precipitation,weather_code')
  url.searchParams.set('temperature_unit', unit)
  const response = await fetch(url, { signal })
  if (!response.ok)
    throw new Error(`날씨 서비스가 응답하지 않아요: ${response.status}`)

  const { current } = await response.json()
  return current
}

// 날씨 도구의 실행 함수. 두 단계를 이어 붙이고 모델에게 줄 결과를 만들어요.
async function getWeather({ city, unit }: WeatherInput, signal: AbortSignal) {
  const place = await findPlace(city, signal)
  const current = await fetchCurrentWeather(place, unit, signal)

  return {
    city: place.name,
    country: place.country,
    temperature: current.temperature_2m,
    unit,
    precipitation: current.precipitation,
    weatherCode: current.weather_code,
  }
}

const weatherTool: Tool<WeatherInput> = {
  definition: {
    name: 'get_weather',
    description: '도시의 현재 날씨를 조회해요. 사용자가 지금 날씨, 기온, 비나 눈이 오는지 물을 때 써요. 예보는 조회하지 못해요.',
    parameters: z.toJSONSchema(weatherInputSchema),
  },
  schema: weatherInputSchema,
  execute: getWeather,
}

const tools = new Map<string, Tool<any>>([
  [weatherTool.definition.name, weatherTool],
])

// 도구 호출 하나를 실행하고, 성공이든 실패든 tool 메시지로 돌려줘요.
async function runToolCall(call: ToolCall): Promise<ChatMessage> {
  const tool = tools.get(call.name)
  if (!tool)
    return { role: 'tool', toolCallId: call.id, content: `'${call.name}'라는 도구는 없어요.`, isError: true }

  try {
    const parsed = tool.schema.safeParse(call.input)
    if (!parsed.success)
      return { role: 'tool', toolCallId: call.id, content: z.prettifyError(parsed.error), isError: true }

    const output = await tool.execute(parsed.data, AbortSignal.timeout(10_000))
    return { role: 'tool', toolCallId: call.id, content: JSON.stringify(output) }
  }
  catch (error) {
    // 모델이 고칠 수 있는 오류만 자세히 알려주고, 나머지는 짧게 알려줘요.
    const content = error instanceof ToolInputError ? error.message : '도구를 실행하지 못했어요. 잠시 후 다시 시도해 주세요.'
    if (!(error instanceof ToolInputError))
      console.error(`[${call.name}] 실행 실패:`, error)
    return { role: 'tool', toolCallId: call.id, content, isError: true }
  }
}

const MAX_STEPS = 5

// 모델이 도구를 그만 부를 때까지 실행과 요청을 반복해요.
async function runConversation(messages: ChatMessage[]): Promise<string> {
  const definitions = [...tools.values()].map(tool => tool.definition)

  for (let step = 0; step < MAX_STEPS; step++) {
    const result = await chat(messages, { tools: definitions })
    messages.push({ role: 'assistant', content: result.text, toolCalls: result.toolCalls })

    if (result.finishReason !== 'tool-calls')
      return result.text

    for (const call of result.toolCalls)
      console.log(`  도구 호출: ${call.name}`, call.input)

    const toolMessages = await Promise.all(result.toolCalls.map(runToolCall))
    for (const message of toolMessages) {
      if (message.role === 'tool')
        console.log(`  도구 결과${message.isError ? '(오류)' : ''}: ${message.content}`)
    }
    messages.push(...toolMessages)
  }

  return '도구를 너무 많이 호출해서 답을 멈췄어요.'
}

const questions = [
  '지금 서울 날씨 어때?',
  '서울이랑 도쿄 중에 지금 어디가 더 따뜻해?',
  '호그와트 날씨 알려줘',
]

for (const [index, question] of questions.entries()) {
  if (index > 0)
    console.log('---')

  console.log(`> ${question}`)
  const answer = await runConversation([{ role: 'user', content: question }])
  console.log(`답변: ${answer}`)
}
