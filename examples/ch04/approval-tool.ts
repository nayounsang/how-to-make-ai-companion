// 챕터 4 6장: 도구 실전 적용 하기
// 실행: npm install zod 후 node examples/ch04/approval-tool.ts
// 결과를 모르는 상황 재현: UNKNOWN_OUTCOME=1 node examples/ch04/approval-tool.ts
// 설정 실패 재현: CALENDAR_OFFLINE=1 node examples/ch04/approval-tool.ts

import { createInterface } from 'node:readline/promises'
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

type ChatMessage =
  | { role: 'system' | 'user', content: string }
  | { role: 'assistant', content: string, toolCalls?: ToolCall[] }
  | { role: 'tool', toolCallId: string, content: string, isError?: boolean }

interface ChatResult {
  text: string
  toolCalls: ToolCall[]
  finishReason: 'completed' | 'truncated' | 'filtered' | 'tool-calls'
}

// OpenAI Responses 형식. 이 장에서 쓰는 필드만 적었어요.
type InputItem =
  | { role: 'system' | 'user' | 'assistant', content: string }
  | { type: 'function_call', call_id: string, name: string, arguments: string }
  | { type: 'function_call_output', call_id: string, output: string }

interface OutputItem { type: string }
interface OutputText { type: 'output_text', text: string }
interface OutputMessage extends OutputItem { type: 'message', content: { type: string }[] }
interface FunctionCall extends OutputItem { type: 'function_call', call_id: string, name: string, arguments: string }
interface ModelResponse {
  status: string
  incomplete_details?: { reason: string } | null
  output: OutputItem[]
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

async function chat(messages: ChatMessage[], options?: { tools?: ToolDefinition[] }): Promise<ChatResult> {
  const response = await fetch('https://api.openai.com/v1/responses', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'Authorization': `Bearer ${apiKey}` },
    body: JSON.stringify({
      model: 'gpt-6-luna',
      input: toInput(messages),
      tools: options?.tools?.map(tool => ({ type: 'function', ...tool, strict: true })),
    }),
  })

  if (!response.ok) {
    const { error } = await response.json()
    throw new Error(`요청에 실패했어요: ${response.status} ${error.message}`)
  }

  const data: ModelResponse = await response.json()
  const message = data.output.find((item): item is OutputMessage => item.type === 'message')
  const text = message?.content.find((part): part is OutputText => part.type === 'output_text')?.text ?? ''
  const toolCalls = data.output
    .filter((item): item is FunctionCall => item.type === 'function_call')
    .map(call => ({ id: call.call_id, name: call.name, input: JSON.parse(call.arguments) }))

  let finishReason: ChatResult['finishReason'] = 'completed'
  if (toolCalls.length > 0)
    finishReason = 'tool-calls'
  else if (data.status === 'incomplete')
    finishReason = data.incomplete_details?.reason === 'content_filter' ? 'filtered' : 'truncated'
  return { text, toolCalls, finishReason }
}

// ─── 일정 저장소 ─────────────────────────────────────────────
// 실제 앱이라면 캘린더 API나 MCP 서버예요. 예제는 메모리에 둬요.

interface CalendarEvent {
  id: string
  title: string
  start: string // 'YYYY-MM-DD HH:mm'
}

interface Calendar {
  list: () => Promise<CalendarEvent[]>
  // requestKey가 같은 요청은 한 번만 추가해요. 같은 요청을 다시 보내도 일정이 두 개가 되지 않아요.
  add: (event: Omit<CalendarEvent, 'id'>, requestKey: string) => Promise<CalendarEvent>
  remove: (id: string) => Promise<void>
}

// 일정을 저장했지만 응답을 받지 못한 상황을 나타내요.
class UnknownOutcomeError extends Error {}

function createMemoryCalendar(): Calendar {
  const events = new Map<string, CalendarEvent>([
    ['evt_1', { id: 'evt_1', title: '팀 회의', start: '2026-12-15 10:00' }],
    ['evt_2', { id: 'evt_2', title: '엄마 생신 저녁', start: '2026-12-16 19:00' }],
  ])
  const added = new Map<string, CalendarEvent>() // requestKey → 추가한 일정
  let nextId = 3
  let failNextAdd = process.env.UNKNOWN_OUTCOME === '1'

  return {
    async list() {
      return [...events.values()]
    },
    async add(event, requestKey) {
      const existing = added.get(requestKey)
      if (existing)
        return existing
      const created = { id: `evt_${nextId++}`, ...event }
      events.set(created.id, created)
      added.set(requestKey, created)
      if (failNextAdd) {
        failNextAdd = false
        throw new UnknownOutcomeError('응답을 받기 전에 연결이 끊겼어요.') // 저장은 됐어요
      }
      return created
    },
    async remove(id) {
      events.delete(id)
    },
  }
}

// 일정 서비스에 연결해요. CALENDAR_OFFLINE=1이면 연결에 실패해요.
async function connectCalendar(): Promise<Calendar> {
  if (process.env.CALENDAR_OFFLINE === '1')
    throw new Error('ECONNREFUSED 127.0.0.1:7777')
  return createMemoryCalendar()
}

// ─── 도구 ───────────────────────────────────────────────────

class ToolInputError extends Error {}

interface Tool<Input> {
  definition: ToolDefinition
  schema: z.ZodType<Input>
  // 사용자 확인이 필요한 도구만 describe를 가져요. 실행할 내용을 사람이 읽는 문장으로 만들어요.
  describe?: (input: Input) => Promise<string>
  execute: (input: Input, context: { callId: string, signal: AbortSignal }) => Promise<unknown>
}

function createCalendarTools(calendar: Calendar): Tool<any>[] {
  const listInput = z.object({})
  const addInput = z.object({
    title: z.string().trim().min(1).max(100).describe('일정 제목'),
    start: z.string().regex(/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}$/, 'start는 YYYY-MM-DD HH:mm 형식이어야 해요.').describe('시작 시각. 예: 2026-12-15 15:00'),
  })
  const deleteInput = z.object({
    id: z.string().describe('지울 일정의 id. list_events로 먼저 확인해요.'),
  })

  async function findEvent(id: string) {
    const event = (await calendar.list()).find(item => item.id === id)
    if (!event)
      throw new ToolInputError(`'${id}' 일정이 없어요. list_events로 id를 다시 확인해 주세요.`)
    return event
  }

  const listTool: Tool<z.infer<typeof listInput>> = {
    definition: {
      name: 'list_events',
      description: '사용자의 일정을 모두 조회해요. 일정을 추가하거나 지우기 전에 먼저 확인할 때도 써요.',
      parameters: z.toJSONSchema(listInput),
    },
    schema: listInput,
    execute: () => calendar.list(),
  }

  const addTool: Tool<z.infer<typeof addInput>> = {
    definition: {
      name: 'add_event',
      description: '사용자의 일정에 새 일정을 추가해요. 실행 전에 사용자가 확인 창에서 허락해야 해요.',
      parameters: z.toJSONSchema(addInput),
    },
    schema: addInput,
    describe: async ({ title, start }) => `${start}에 '${title}' 일정을 추가해요.`,
    // 도구 호출 id를 requestKey로 넘겨, 같은 호출이 두 번 실행돼도 일정은 하나만 생겨요.
    execute: ({ title, start }, { callId }) => calendar.add({ title, start }, callId),
  }

  const deleteTool: Tool<z.infer<typeof deleteInput>> = {
    definition: {
      name: 'delete_event',
      description: '사용자의 일정 하나를 지워요. 지운 일정은 되돌릴 수 없어요. 실행 전에 사용자가 확인 창에서 허락해야 해요.',
      parameters: z.toJSONSchema(deleteInput),
    },
    schema: deleteInput,
    // 모델이 보낸 id가 아니라, id로 찾은 실제 일정을 보여줘요.
    describe: async ({ id }) => {
      const event = await findEvent(id)
      return `${event.start} '${event.title}' 일정을 지워요. 지운 일정은 되돌릴 수 없어요.`
    },
    execute: async ({ id }) => {
      await findEvent(id)
      await calendar.remove(id)
      return { deleted: id }
    },
  }

  return [listTool, addTool, deleteTool]
}

// ─── 사용자 확인 ─────────────────────────────────────────────

const terminal = createInterface({ input: process.stdin, output: process.stdout })
const APPROVAL_TIMEOUT_MS = 60_000

// 확인 창 대신 콘솔에서 y/n을 받아요. 시간 안에 답하지 않으면 거절로 봐요.
async function askApproval(summary: string): Promise<'approved' | 'rejected' | 'expired'> {
  try {
    const answer = await terminal.question(`  [확인] ${summary} 실행할까요? (y/n) `, { signal: AbortSignal.timeout(APPROVAL_TIMEOUT_MS) })
    return answer.trim().toLowerCase() === 'y' ? 'approved' : 'rejected'
  }
  catch {
    return 'expired'
  }
}

const approvalMessages = {
  rejected: '사용자가 실행을 거절했어요. 아무것도 바뀌지 않았어요. 같은 도구를 다시 부르지 말고, 사용자에게 원하는 것을 물어보세요.',
  expired: '사용자가 시간 안에 허락하지 않아 실행하지 않았어요. 아무것도 바뀌지 않았어요.',
}

// ─── 도구 실행 ───────────────────────────────────────────────

const tools = new Map<string, Tool<any>>()

function toolMessage(call: ToolCall, content: string, isError = false): ChatMessage {
  return { role: 'tool', toolCallId: call.id, content, isError }
}

async function runToolCall(call: ToolCall): Promise<ChatMessage> {
  const tool = tools.get(call.name)
  if (!tool)
    return toolMessage(call, `'${call.name}'라는 도구는 없어요.`, true)

  try {
    const parsed = tool.schema.safeParse(call.input)
    if (!parsed.success)
      return toolMessage(call, z.prettifyError(parsed.error), true)

    // 확인이 필요한 도구는 실행 전에 사용자에게 물어요. 기다리는 시간은 실행 시간 제한에 넣지 않아요.
    if (tool.describe) {
      const summary = await tool.describe(parsed.data)
      const decision = await askApproval(summary)
      if (decision !== 'approved')
        return toolMessage(call, approvalMessages[decision], true)
    }

    const output = await tool.execute(parsed.data, { callId: call.id, signal: AbortSignal.timeout(10_000) })
    return toolMessage(call, JSON.stringify(output))
  }
  catch (error) {
    if (error instanceof ToolInputError)
      return toolMessage(call, error.message, true)
    console.error(`  [${call.name}] 실행 실패:`, error instanceof Error ? error.message : error)
    if (error instanceof UnknownOutcomeError || (error instanceof Error && error.name === 'TimeoutError'))
      return toolMessage(call, '실행 결과를 확인하지 못했어요. 이미 반영됐을 수 있어요. 같은 일을 다시 하기 전에 list_events로 지금 상태를 먼저 확인하세요.', true)
    return toolMessage(call, '도구를 실행하지 못했어요. 아무것도 바뀌지 않았어요.', true)
  }
}

const MAX_STEPS = 6

async function runConversation(messages: ChatMessage[], definitions: ToolDefinition[]): Promise<string> {
  for (let step = 0; step < MAX_STEPS; step++) {
    const result = await chat(messages, { tools: definitions })
    messages.push({ role: 'assistant', content: result.text, toolCalls: result.toolCalls })

    if (result.finishReason !== 'tool-calls')
      return result.text

    // 확인 창이 겹치지 않게 차례로 실행해요.
    for (const call of result.toolCalls) {
      console.log(`  도구 호출: ${call.name}`, call.input)
      const message = await runToolCall(call)
      if (message.role === 'tool')
        console.log(`  도구 결과${message.isError ? '(오류)' : ''}: ${message.content}`)
      messages.push(message)
    }
  }
  return '도구를 너무 많이 호출해서 답을 멈췄어요.'
}

// ─── 시작하기 ────────────────────────────────────────────────

// 연결에 실패한 기능은 도구를 등록하지 않고, 모델에게 알릴 문장만 남겨요.
const unavailable: string[] = []
try {
  const calendar = await connectCalendar()
  for (const tool of createCalendarTools(calendar))
    tools.set(tool.definition.name, tool)
}
catch (error) {
  console.error('[calendar] 연결 실패:', error instanceof Error ? error.message : error)
  unavailable.push('일정 서비스에 연결하지 못해 지금은 일정을 조회하거나 바꿀 수 없어요. 사용자가 설정 화면에서 다시 연결할 수 있어요.')
}

const systemPrompt = [
  '너는 사용자의 일정을 함께 관리하는 친구야. 반말로 짧게 답해.',
  '오늘은 2026-12-14(월)이야.',
  ...unavailable,
].join('\n')

const definitions = [...tools.values()].map(tool => tool.definition)
const messages: ChatMessage[] = [{ role: 'system', content: systemPrompt }]

const questions = [
  '내일 오후 3시에 치과 예약 넣어줘',
  '아 그리고 팀 회의는 취소됐어. 지워줘',
]

for (const [index, question] of questions.entries()) {
  if (index > 0)
    console.log('---')
  console.log(`> ${question}`)
  messages.push({ role: 'user', content: question })
  const answer = await runConversation(messages, definitions)
  console.log(`답변: ${answer}`)
}

terminal.close()
