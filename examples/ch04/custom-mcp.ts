// 챕터 4 4장: 커스텀 MCP 구성하기 - 일정 서버에 연결하는 앱
// 실행: npm install zod @modelcontextprotocol/sdk 후 node examples/ch04/custom-mcp.ts

import { fileURLToPath } from 'node:url'

import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js'
import { z } from 'zod'

// 공통 도구 형식 (챕터 4 1장). strict를 끌 수 있게 넓혔어요.
interface ToolDefinition {
  name: string
  description: string
  parameters: object // JSON Schema
  strict?: boolean // 기본값 true. MCP 도구는 false로 보내요.
}

interface ToolCall {
  id: string
  name: string
  input: unknown
}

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
      // 정의에 strict가 없으면 true로 보내요.
      tools: options?.tools?.map(({ strict = true, ...tool }) => ({ type: 'function', ...tool, strict })),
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
    .map((call) => {
      // strict가 꺼진 도구는 JSON이 아닌 문자열이 올 수 있어요. 파싱하지 못하면 원문을 그대로 넘겨 검증에서 걸러요.
      let input: unknown
      try {
        input = JSON.parse(call.arguments)
      }
      catch {
        input = call.arguments
      }
      return { id: call.call_id, name: call.name, input }
    })

  return {
    text,
    toolCalls,
    finishReason: toolCalls.length > 0 ? 'tool-calls' : toFinishReason(data),
    usage: toUsage(data.usage),
  }
}

// 도구 하나를 이루는 정의, 검증 규칙, 실행 (챕터 4 2장)
interface Tool<Input> {
  definition: ToolDefinition
  schema: z.ZodType<Input>
  execute: (input: Input, signal: AbortSignal) => Promise<unknown>
}

class ToolInputError extends Error {}

// 1. 직접 만든 일정 서버에 연결해요. 챕터 4 3장과 달라진 곳은 실행할 명령뿐이에요.
const serverPath = fileURLToPath(new URL('./schedule-server.ts', import.meta.url))

const client = new Client({ name: 'companion-app', version: '1.0.0' })
const transport = new StdioClientTransport({
  command: process.execPath, // 지금 앱을 실행 중인 node
  args: [serverPath],
  stderr: 'ignore', // 서버가 남기는 시작 로그를 숨겨요
})
await client.connect(transport)

// 2. 서버의 도구 목록을 읽어요.
const { tools: mcpTools } = await client.listTools()
console.log(`서버가 제공하는 도구 ${mcpTools.length}개: ${mcpTools.map(tool => tool.name).join(', ')}`)

// 3. 모델에게 보여줄 도구를 골라요. 이름으로 허용한 도구만 넘겨요.
const serverName = 'schedule'
const allowedTools = new Set(['list_schedule']) // add_schedule은 사용자 확인을 붙이는 04-6까지 열지 않아요

// MCP 도구의 결과를 모델에게 줄 문자열로 바꿔요. 이미지는 04-5에서 다뤄요.
function toToolOutput(content: unknown): string {
  if (!Array.isArray(content))
    return ''
  return content
    .map(part => part.type === 'text' ? part.text : `[${part.type} 결과는 아직 지원하지 않아요]`)
    .join('\n')
}

function toAppTool(mcpTool: (typeof mcpTools)[number]): Tool<Record<string, unknown>> {
  return {
    definition: {
      name: `${serverName}__${mcpTool.name}`, // 다른 서버의 도구와 이름이 겹치지 않게 해요
      description: mcpTool.description ?? '',
      parameters: mcpTool.inputSchema,
      strict: false, // MCP 서버의 입력 형식은 strict 조건을 지키지 않을 수 있어요
    },
    schema: z.record(z.string(), z.unknown()), // 객체인지만 확인하고, 내용은 서버가 검사해요
    execute: async (input, signal) => {
      const result = await client.callTool({ name: mcpTool.name, arguments: input }, undefined, { signal })
      const output = toToolOutput(result.content)
      if (result.isError)
        throw new ToolInputError(output) // 서버가 알려준 실패는 모델이 고칠 수 있게 그대로 전해요
      return output
    },
  }
}

const tools = new Map<string, Tool<any>>(
  mcpTools
    .filter(tool => allowedTools.has(tool.name))
    .map(toAppTool)
    .map(tool => [tool.definition.name, tool]),
)
console.log(`모델에게 보여줄 도구: ${[...tools.keys()].join(', ')}`)

// 4. 아래는 챕터 4 2장과 같아요.
async function runToolCall(call: ToolCall): Promise<ChatMessage> {
  const tool = tools.get(call.name)
  if (!tool)
    return { role: 'tool', toolCallId: call.id, content: `'${call.name}'라는 도구는 없어요.`, isError: true }

  try {
    const parsed = tool.schema.safeParse(call.input)
    if (!parsed.success)
      return { role: 'tool', toolCallId: call.id, content: z.prettifyError(parsed.error), isError: true }

    const output = await tool.execute(parsed.data, AbortSignal.timeout(10_000))
    return { role: 'tool', toolCallId: call.id, content: typeof output === 'string' ? output : JSON.stringify(output) }
  }
  catch (error) {
    const content = error instanceof ToolInputError ? error.message : '도구를 실행하지 못했어요. 잠시 후 다시 시도해 주세요.'
    if (!(error instanceof ToolInputError))
      console.error(`[${call.name}] 실행 실패:`, error)
    return { role: 'tool', toolCallId: call.id, content, isError: true }
  }
}

const MAX_STEPS = 5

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

const system: ChatMessage = { role: 'system', content: '오늘은 2026-12-13 일요일이에요.' }
const questions = [
  '내일 일정 알려줘',
  '모레 아침에 뭐 있어?',
  '내일 오후 3시에 미용실 일정 넣어줘',
]

try {
  for (const [index, question] of questions.entries()) {
    if (index > 0)
      console.log('---')

    console.log(`> ${question}`)
    const answer = await runConversation([system, { role: 'user', content: question }])
    console.log(`답변: ${answer}`)
  }
}
finally {
  // 5. 다 쓰면 연결을 닫아요. stdio 서버 프로세스도 함께 끝나요.
  await client.close()
}
