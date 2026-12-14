// 챕터 4 5장: 오래 걸리는 도구 적용하기
// 실행: npm install zod 후 OPENAI_API_KEY, REPLICATE_API_TOKEN을 설정하고
//       node examples/ch04/image-tool.ts

import { mkdir, writeFile } from 'node:fs/promises'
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

// 메시지에 연결되는 작업. 결과물이 아니라 작업의 상태를 담아요.
interface JobAttachment {
  id: string
  summary: string // 모델에게 알려줄 짧은 설명. 이미지라면 프롬프트
  input: unknown // 다시 시도할 때 그대로 다시 맡길 입력
  status: 'queued' | 'running' | 'succeeded' | 'failed' | 'canceled'
  progress?: number // 0~1. 제공자가 알려줄 때만 있어요
  path?: string // 끝나면 앱이 저장한 위치
  error?: string // 사용자에게 보여줄 실패 이유
}

// 공통 메시지 형식. assistant 메시지에 작업을 연결할 수 있게 넓혔어요.
type ChatMessage =
  | { role: 'system' | 'user', content: string }
  | { role: 'assistant', content: string, toolCalls?: ToolCall[], jobIds?: string[] }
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

interface OutputItem {
  type: string
  [key: string]: any
}

interface ModelResponse {
  status: string
  incomplete_details?: { reason: string } | null
  output: OutputItem[]
}

const openaiKey = process.env.OPENAI_API_KEY
const replicateToken = process.env.REPLICATE_API_TOKEN

if (!openaiKey) {
  console.error('OPENAI_API_KEY를 먼저 설정해 주세요.')
  process.exit(1)
}

// ---------------------------------------------------------------
// 작업 상태 저장소: 화면은 이 값이 바뀔 때마다 다시 그려요.
// ---------------------------------------------------------------

const jobs = new Map<string, JobAttachment>()
const listeners = new Set<(job: JobAttachment) => void>()
let nextJobId = 1

function createJob(prefix: string, summary: string, input: unknown): JobAttachment {
  const job: JobAttachment = { id: `${prefix}_${nextJobId++}`, summary, input, status: 'queued' }
  jobs.set(job.id, job)
  return job
}

function updateJob(id: string, patch: Partial<JobAttachment>) {
  const job = jobs.get(id)
  if (!job)
    return
  Object.assign(job, patch)
  for (const listener of listeners)
    listener(job)
}

// 작업 종류마다 다른 세 가지: 맡기기, 상태 확인, 저장
interface LongTask {
  start: (input: unknown) => Promise<{ jobId: string }>
  wait: (jobId: string, options: { signal: AbortSignal, onProgress: (status: 'queued' | 'running', progress?: number) => void }) => Promise<unknown>
  save: (id: string, output: unknown) => Promise<string>
}

// ---------------------------------------------------------------
// 이미지 생성 제공자 (챕터 2 5장)
// ---------------------------------------------------------------

type ImageJobStatus
  = | { status: 'queued' | 'running', progress?: number }
    | { status: 'succeeded', image: string }
    | { status: 'failed', error: string }
    | { status: 'canceled' }

interface ImageGenerationProvider {
  start: (prompt: string, options: { size: string }) => Promise<{ jobId: string }>
  getStatus: (jobId: string) => Promise<ImageJobStatus>
  cancel?: (jobId: string) => Promise<void>
}

function createReplicateImageProvider(config: { apiToken: string, model: string }): ImageGenerationProvider {
  const headers = {
    'Authorization': `Bearer ${config.apiToken}`,
    'Content-Type': 'application/json',
  }

  return {
    async start(prompt, { size }) {
      const response = await fetch(`https://api.replicate.com/v1/models/${config.model}/predictions`, {
        method: 'POST',
        headers,
        body: JSON.stringify({ input: { prompt, aspect_ratio: size } }),
      })
      if (!response.ok)
        throw new Error(`이미지 생성 요청 실패: ${response.status} ${await response.text()}`)

      const prediction = await response.json()
      return { jobId: prediction.id }
    },
    async getStatus(jobId) {
      const response = await fetch(`https://api.replicate.com/v1/predictions/${jobId}`, { headers })
      if (!response.ok)
        throw new Error(`상태 확인 실패: ${response.status}`)

      const prediction = await response.json()
      switch (prediction.status) {
        case 'starting': return { status: 'queued' }
        case 'processing': return { status: 'running' }
        case 'succeeded': return { status: 'succeeded', image: [prediction.output].flat()[0] }
        case 'canceled': return { status: 'canceled' }
        default: return { status: 'failed', error: prediction.error ?? '알 수 없는 오류' }
      }
    },
    async cancel(jobId) {
      await fetch(`https://api.replicate.com/v1/predictions/${jobId}/cancel`, { method: 'POST', headers })
    },
  }
}

async function waitForImage(
  provider: ImageGenerationProvider,
  jobId: string,
  options: { signal?: AbortSignal, onProgress?: (status: ImageJobStatus) => void } = {},
): Promise<string> {
  const startedAt = Date.now()
  const timeout = 5 * 60 * 1000
  const interval = 2000

  while (true) {
    if (options.signal?.aborted) {
      await provider.cancel?.(jobId)
      throw new Error('사용자가 생성을 취소했어요')
    }
    if (Date.now() - startedAt > timeout) {
      await provider.cancel?.(jobId)
      throw new Error('이미지 생성이 5분을 넘겨 멈췄어요')
    }

    const status = await provider.getStatus(jobId)
    options.onProgress?.(status)

    if (status.status === 'succeeded')
      return status.image
    if (status.status === 'failed')
      throw new Error(status.error)
    if (status.status === 'canceled')
      throw new Error('작업이 취소됐어요')

    await new Promise(resolve => setTimeout(resolve, interval))
  }
}

// 예제에서는 앱이 관리하는 저장 위치를 examples/ch04/images 폴더로 써요.
async function saveImage(id: string, image: string): Promise<string> {
  const response = await fetch(image)
  if (!response.ok)
    throw new Error(`이미지 내려받기 실패: ${response.status}`)

  const extension = response.headers.get('content-type')?.split('/')[1] ?? 'png'
  const path = `examples/ch04/images/${id}.${extension}`
  await mkdir('examples/ch04/images', { recursive: true })
  await writeFile(path, Buffer.from(await response.arrayBuffer()))
  return path
}

const imageProvider = replicateToken
  ? createReplicateImageProvider({ apiToken: replicateToken, model: 'black-forest-labs/flux-schnell' })
  : undefined

// ---------------------------------------------------------------
// 작업 추적: 도구는 작업을 맡기고 끝나요. 이 함수가 끝까지 지켜봐요.
// 무슨 작업인지는 모르고 LongTask의 세 가지만 써요.
// ---------------------------------------------------------------

const controllers = new Map<string, AbortController>()
const tracking = new Set<Promise<void>>()

function trackJob(task: LongTask, id: string, jobId: string) {
  const controller = new AbortController()
  controllers.set(id, controller)

  const running = (async () => {
    try {
      const output = await task.wait(jobId, {
        signal: controller.signal,
        onProgress: (status, progress) => updateJob(id, { status, progress }),
      })
      const path = await task.save(id, output)
      updateJob(id, { status: 'succeeded', path }) // 저장까지 끝난 뒤에 알려요
    }
    catch (error) {
      if (controller.signal.aborted) {
        updateJob(id, { status: 'canceled' })
      }
      else {
        console.error(`[${id}] 작업 실패:`, error)
        updateJob(id, { status: 'failed', error: '작업을 끝내지 못했어요.' })
      }
    }
    finally {
      controllers.delete(id)
    }
  })()

  tracking.add(running)
  running.finally(() => tracking.delete(running))
}

// 다시 시도 버튼. 모델을 부르지 않고 저장해 둔 입력으로 작업만 다시 맡겨요.
async function retryJob(task: LongTask, id: string) {
  const job = jobs.get(id)
  if (!job || (job.status !== 'failed' && job.status !== 'canceled'))
    return
  updateJob(id, { status: 'queued', progress: undefined, error: undefined })
  const { jobId } = await task.start(job.input)
  trackJob(task, id, jobId)
}

// 멈추기 버튼
function cancelJob(id: string) {
  controllers.get(id)?.abort()
}

// ---------------------------------------------------------------
// 이미지 생성 도구
// ---------------------------------------------------------------

// 입력값이 틀렸을 때 던지는 예외. 모델이 고칠 수 있는 오류예요.
class ToolInputError extends Error {}

interface ToolContext {
  jobIds: string[] // 이번 답변에서 도구가 맡긴 작업
}

interface Tool<Input> {
  definition: ToolDefinition
  schema: z.ZodType<Input>
  execute: (input: Input, signal: AbortSignal, context: ToolContext) => Promise<unknown>
}

const imageInputSchema = z.object({
  prompt: z.string()
    .trim()
    .refine(prompt => prompt.length > 0, 'prompt에 그릴 장면을 넣어 주세요.')
    .refine(prompt => prompt.length <= 1000, 'prompt가 너무 길어요. 1000자 안으로 줄여 주세요.')
    .describe('그릴 장면을 영어로 적어요. 대상, 장소, 시간, 분위기, 화풍을 구체적으로 적어요. 예: calm sea at sunset, soft pink sky, watercolor'),
  size: z.enum(['square', 'landscape', 'portrait']).describe('그림 비율. square는 정사각형, landscape는 가로, portrait는 세로예요.'),
})

type ImageInput = z.infer<typeof imageInputSchema>
type ImageSize = ImageInput['size']

// 모델에게 보여준 비율을 제공자가 받는 값으로 바꿔요.
const aspectRatios: Record<ImageSize, string> = {
  square: '1:1',
  landscape: '16:9',
  portrait: '9:16',
}

const MAX_IMAGES_PER_ANSWER = 1

// 이미지 생성 제공자를 LongTask의 세 가지로 연결해요.
function createImageTask(provider: ImageGenerationProvider): LongTask {
  return {
    start: (input) => {
      const { prompt, size } = input as ImageInput
      return provider.start(prompt, { size: aspectRatios[size] })
    },
    wait: (jobId, { signal, onProgress }) => waitForImage(provider, jobId, {
      signal,
      onProgress: (status) => {
        if (status.status === 'queued' || status.status === 'running')
          onProgress(status.status, status.progress)
      },
    }),
    save: (id, output) => saveImage(id, output as string),
  }
}

function createImageTool(task: LongTask): Tool<ImageInput> {
  return {
    definition: {
      name: 'generate_image',
      description: '대화에 붙일 그림을 그려요. 사용자가 그림을 그려 달라고 하거나 장면을 보여 달라고 할 때 써요. '
        + '이 도구는 그리기를 시작만 해요. 그림은 수십 초 뒤에 답변 아래에 붙어요. 결과를 받아도 그림이 완성된 것은 아니에요.',
      parameters: z.toJSONSchema(imageInputSchema),
    },
    schema: imageInputSchema,
    async execute(input, _signal, context) {
      const imageCount = context.jobIds.filter(id => id.startsWith('img_')).length
      if (imageCount >= MAX_IMAGES_PER_ANSWER)
        throw new ToolInputError(`한 답변에는 그림을 ${MAX_IMAGES_PER_ANSWER}장까지 그릴 수 있어요.`)

      // 맡기기가 실패하면 예외가 그대로 올라가 모델에게 실패로 돌아가요.
      const { jobId } = await task.start(input)

      const job = createJob('img', input.prompt, input)
      context.jobIds.push(job.id)
      trackJob(task, job.id, jobId) // 기다리지 않아요

      return {
        jobId: job.id,
        status: 'started',
        note: '작업을 시작했어요. 끝나면 앱이 답변 아래에 붙여요. 끝났다고 말하지 말고, 시작했다고만 알려 주세요.',
      }
    },
  }
}

// 이미지 생성이 설정돼 있을 때만 도구를 등록해요.
const tools = new Map<string, Tool<any>>()
const imageTask = imageProvider ? createImageTask(imageProvider) : undefined
if (imageTask) {
  const imageTool = createImageTool(imageTask)
  tools.set(imageTool.definition.name, imageTool)
}

// ---------------------------------------------------------------
// 모델 요청 (챕터 4 2장)
// ---------------------------------------------------------------

const statusLabels: Record<JobAttachment['status'], string> = {
  queued: '진행 중',
  running: '진행 중',
  succeeded: '완료됨',
  failed: '실패함',
  canceled: '사용자가 멈춤',
}

// 다음 요청에서 모델이 작업의 현재 상태를 알 수 있게 짧은 글로 붙여요.
function describeJobs(jobIds: string[] = []): string {
  return jobIds
    .map(id => jobs.get(id))
    .filter(job => job !== undefined)
    .map(job => `[작업 ${job.id}: ${statusLabels[job.status]}, "${job.summary}"]`)
    .join('\n')
}

function toInput(messages: ChatMessage[]): InputItem[] {
  return messages.flatMap((message): InputItem[] => {
    if (message.role === 'tool') {
      const output = message.isError ? `오류: ${message.content}` : message.content
      return [{ type: 'function_call_output', call_id: message.toolCallId, output }]
    }
    if (message.role === 'assistant') {
      const content = [message.content, describeJobs(message.jobIds)].filter(Boolean).join('\n')
      const items: InputItem[] = content ? [{ role: 'assistant', content }] : []
      for (const call of message.toolCalls ?? [])
        items.push({ type: 'function_call', call_id: call.id, name: call.name, arguments: JSON.stringify(call.input) })
      return items
    }
    return [{ role: message.role, content: message.content }]
  })
}

async function chat(messages: ChatMessage[], options?: { tools?: ToolDefinition[] }): Promise<ChatResult> {
  const response = await fetch('https://api.openai.com/v1/responses', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'Authorization': `Bearer ${openaiKey}`,
    },
    body: JSON.stringify({
      model: 'gpt-6-luna',
      input: toInput(messages),
      tools: options?.tools?.length
        ? options.tools.map(tool => ({ type: 'function', ...tool, strict: true }))
        : undefined,
    }),
  })

  if (!response.ok) {
    const { error } = await response.json()
    throw new Error(`요청에 실패했어요: ${response.status} ${error.message}`)
  }

  const data: ModelResponse = await response.json()
  const message = data.output.find(item => item.type === 'message')
  const text = message?.content.find((part: OutputItem) => part.type === 'output_text')?.text ?? ''
  const toolCalls: ToolCall[] = data.output
    .filter(item => item.type === 'function_call')
    .map(call => ({ id: call.call_id, name: call.name, input: JSON.parse(call.arguments) }))

  let finishReason: ChatResult['finishReason'] = 'completed'
  if (toolCalls.length > 0)
    finishReason = 'tool-calls'
  else if (data.status === 'incomplete')
    finishReason = data.incomplete_details?.reason === 'content_filter' ? 'filtered' : 'truncated'

  return { text, toolCalls, finishReason }
}

async function runToolCall(call: ToolCall, context: ToolContext): Promise<ChatMessage> {
  const tool = tools.get(call.name)
  if (!tool)
    return { role: 'tool', toolCallId: call.id, content: `'${call.name}'라는 도구는 없어요.`, isError: true }

  try {
    const parsed = tool.schema.safeParse(call.input)
    if (!parsed.success)
      return { role: 'tool', toolCallId: call.id, content: z.prettifyError(parsed.error), isError: true }

    const output = await tool.execute(parsed.data, AbortSignal.timeout(10_000), context)
    return { role: 'tool', toolCallId: call.id, content: JSON.stringify(output) }
  }
  catch (error) {
    const content = error instanceof ToolInputError ? error.message : '도구를 실행하지 못했어요. 잠시 후 다시 시도해 주세요.'
    if (!(error instanceof ToolInputError))
      console.error(`[${call.name}] 실행 실패:`, error)
    return { role: 'tool', toolCallId: call.id, content, isError: true }
  }
}

const MAX_STEPS = 5

// 답변 하나를 만들어요. 도구가 맡긴 작업은 마지막 assistant 메시지에 붙여요.
async function runConversation(messages: ChatMessage[]): Promise<ChatMessage> {
  const definitions = [...tools.values()].map(tool => tool.definition)
  const context: ToolContext = { jobIds: [] }

  for (let step = 0; step < MAX_STEPS; step++) {
    const result = await chat(messages, { tools: definitions })

    if (result.finishReason !== 'tool-calls') {
      const answer: ChatMessage = { role: 'assistant', content: result.text, jobIds: context.jobIds }
      messages.push(answer)
      return answer
    }

    messages.push({ role: 'assistant', content: result.text, toolCalls: result.toolCalls })
    for (const call of result.toolCalls)
      console.log(`  도구 호출: ${call.name}`, call.input)

    const toolMessages = await Promise.all(result.toolCalls.map(call => runToolCall(call, context)))
    for (const message of toolMessages) {
      if (message.role === 'tool')
        console.log(`  도구 결과${message.isError ? '(오류)' : ''}: ${message.content}`)
    }
    messages.push(...toolMessages)
  }

  const answer: ChatMessage = { role: 'assistant', content: '도구를 너무 많이 호출해서 답을 멈췄어요.', jobIds: context.jobIds }
  messages.push(answer)
  return answer
}

// ---------------------------------------------------------------
// 실행
// ---------------------------------------------------------------

// 화면 대신 콘솔에 작업 상태를 출력해요. 같은 상태는 한 번만 출력해요.
const printed = new Map<string, string>()
listeners.add((job) => {
  const line = job.status === 'succeeded'
    ? `succeeded → ${job.path}`
    : job.status === 'failed' ? `failed (${job.error})` : job.status
  if (printed.get(job.id) === line)
    return
  printed.set(job.id, line)
  console.log(`  [작업 ${job.id}] ${line}`)
})

// Ctrl+C를 누르면 진행 중인 작업을 멈춰요.
process.on('SIGINT', () => {
  for (const id of controllers.keys())
    cancelJob(id)
})

if (!imageProvider)
  console.log('(REPLICATE_API_TOKEN이 없어서 이미지 생성 도구 없이 대화해요)')

const messages: ChatMessage[] = [
  { role: 'system', content: '너는 사용자의 다정한 친구야. 짧게 답해.' },
]

const questions = [
  '오늘 본 바다 너무 예뻤어. 그 느낌으로 그림 하나 그려줄래?',
  '고마워! 방금 그림 다 됐어?',
]

for (const [index, question] of questions.entries()) {
  if (index > 0) {
    // 다음 질문 전에 작업이 끝나기를 기다려요. 실제 앱에서는 기다리지 않고 대화를 이어가요.
    await Promise.all(tracking)
    console.log('---')
  }

  console.log(`> ${question}`)
  messages.push({ role: 'user', content: question })
  const answer = await runConversation(messages)
  console.log(`답변: ${answer.content}`)
}

await Promise.all(tracking)

// retryJob은 화면의 다시 시도 버튼에서 불러요. 예제에서는 실패한 작업이 있으면 한 번 다시 맡겨요.
for (const job of jobs.values()) {
  if (job.status === 'failed' && imageTask) {
    console.log(`  [작업 ${job.id}] 다시 시도`)
    await retryJob(imageTask, job.id)
  }
}
await Promise.all(tracking)
