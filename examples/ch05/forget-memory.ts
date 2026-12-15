// 사용자가 저장된 기억을 확인하고 지워요. 지운 기억은 다음 요청 어디에도 다시 들어가지 않아요.
// 기억 하나는 저장소에만 있지 않아요. 기억 목록, 대화 기록의 도구 호출과 결과, 요약, 요청 기록에 사본이 남아요.
// 지울 때는 저장소 항목을 지운 표시로 바꾸고, 사본을 하나씩 찾아 지우거나 다시 만들게 해요.
//
// node examples/ch05/forget-memory.ts --seed                     예제 데이터를 만들어요
// node examples/ch05/forget-memory.ts --list                     사용자에게 보여줄 기억 목록이에요
// node examples/ch05/forget-memory.ts --find <id>                그 기억의 사본이 어디에 남았는지 찾아요
// node examples/ch05/forget-memory.ts --forget <id>              기억과 사본을 지워요
// node examples/ch05/forget-memory.ts --forget <id> --with-messages  기억을 말한 메시지까지 지워요
// node examples/ch05/forget-memory.ts --write <id>               지운 id로 다시 쓰려 해요. 되살아나지 않아야 해요
// node examples/ch05/forget-memory.ts "메시지"                    다음 요청을 보내요. 지운 사실을 다시 저장하는지 봐요
// node examples/ch05/forget-memory.ts --reset                    예제 데이터를 모두 지워요

import { mkdir, readdir, readFile, rm, writeFile } from 'node:fs/promises'

// ---------- 데이터 ----------

// 기억 하나. from에 이 기억을 말한 메시지 id를 남겨 둬요. 지울 때 원래 메시지를 함께 보여줄 수 있어요
interface MemoryEntry {
  id: string
  description: string
  body: string
  from: string[]
  updatedAt: string
}

// 지운 기억은 항목을 없애지 않고 지운 표시로 바꿔요.
// 지운 걸 모르는 다른 창이나 오래된 세션이 같은 id로 쓰더라도 되살아나지 않아요
interface MemoryTombstone {
  id: string
  deleted: true
  deletedAt: string
}

type StoredMemory = MemoryEntry | MemoryTombstone

// 대화 기록의 메시지와 도구 호출, 도구 결과. 모두 id가 있어요
type StoredItem =
  | { id: string, role: 'user' | 'assistant', content: string }
  | { id: string, type: 'function_call', call_id: string, name: string, arguments: string }
  | { id: string, type: 'function_call_output', call_id: string, output: string }

interface Summary {
  text: string
  coveredIds: string[] // 요약이 덮는 기록 id
}

interface State {
  memories: StoredMemory[]
  history: StoredItem[]
  summary: Summary | null // null이면 다음 요청 전에 다시 요약해야 해요
  forgotInSession: boolean // 이 세션에서 기억을 지웠는지. 다시 저장하지 말라는 안내를 넣을지 정해요
}

const DATA_DIR = '.chat-data'
const STATE_PATH = `${DATA_DIR}/forget-memory.json`
const LOG_DIR = `${DATA_DIR}/requests`

async function loadState(): Promise<State> {
  try {
    return JSON.parse(await readFile(STATE_PATH, 'utf8')) as State
  }
  catch {
    throw new Error('예제 데이터가 없어요. 먼저 --seed로 만들어 주세요.')
  }
}

async function saveState(state: State) {
  await mkdir(DATA_DIR, { recursive: true })
  await writeFile(STATE_PATH, JSON.stringify(state, null, 2))
}

function isLive(memory: StoredMemory): memory is MemoryEntry {
  return !('deleted' in memory)
}

// ---------- 예제 데이터 ----------

// 첫 세션에서 사용자가 회사 일을 털어놓고, 캐릭터가 기억으로 저장했어요.
// 나중에 다시 그 기억을 읽었고, 앞부분은 요약으로 접혔어요. 요청 기록도 하나 남아 있어요
function seedState(): State {
  const job = {
    id: '9c41e7b0',
    description: '지난달 회사에서 권고사직을 받았다',
    body: '지난달 회사에서 권고사직을 받았다고 했다. 가족에게는 아직 말하지 않았다. (12월 3일에 들음)',
    from: ['m1'],
    updatedAt: '2026-12-03T21:10:00.000Z',
  }
  const color = {
    id: '3f9a1c2e',
    description: '좋아하는 색은 초록색 (전에는 파란색)',
    body: '전에는 파란색을 제일 좋아했는데, 요즘은 초록색이 더 좋아졌다고 했다. (12월 1일에 들음)',
    from: ['m0'],
    updatedAt: '2026-12-01T20:00:00.000Z',
  }
  return {
    memories: [color, job],
    history: [
      { id: 'm1', role: 'user', content: '나 사실 지난달에 회사에서 권고사직 받았어. 가족한텐 아직 말 못 했어.' },
      { id: 'm2', type: 'function_call', call_id: 'c1', name: 'write_memory', arguments: JSON.stringify({ id: null, description: job.description, body: job.body }) },
      { id: 'm3', type: 'function_call_output', call_id: 'c1', output: `저장했어요: ${job.id}` },
      { id: 'm4', role: 'assistant', content: '많이 힘들었겠다. 말해 줘서 고마워.' },
      { id: 'm5', role: 'user', content: '오늘은 그냥 동네 한 바퀴 걸었어.' },
      { id: 'm6', role: 'assistant', content: '좋다! 바람 쐬니까 좀 나았어?' },
      { id: 'm7', role: 'user', content: '요즘 내 상황 기억나?' },
      { id: 'm8', type: 'function_call', call_id: 'c2', name: 'read_memory', arguments: JSON.stringify({ ids: [job.id] }) },
      { id: 'm9', type: 'function_call_output', call_id: 'c2', output: `${job.id}: ${job.body}` },
      { id: 'm10', role: 'assistant', content: '응, 회사 일 때문에 마음 쓰이는 거 알고 있어.' },
    ],
    summary: {
      text: '사용자는 지난달 권고사직을 받았고 가족에게 아직 말하지 못했다. 루나는 위로했다.',
      coveredIds: ['m1', 'm2', 'm3', 'm4'],
    },
    forgotInSession: false,
  }
}

// ---------- 요청 조립 ----------

const SYSTEM_PROMPT = '너는 사용자의 친구 같은 AI 캐릭터 "루나"야. 짧고 다정하게 반말로 답해.'

// 지운 기억의 사본 자리에 넣는 글. 무엇을 지웠는지는 적지 않아요
const REDACTED = '[사용자가 지운 기억]'

type InputItem =
  | { role: 'system' | 'developer' | 'user' | 'assistant', content: string }
  | { type: 'function_call', call_id: string, name: string, arguments: string }
  | { type: 'function_call_output', call_id: string, output: string }

// 다음 요청에 들어갈 입력. 항목마다 어디서 왔는지 label을 붙여 찾을 때 써요
function buildInput(state: State): Array<{ label: string, item: InputItem }> {
  const live = state.memories.filter(isLive)
  // 기억 목록은 지운 항목을 빼고 매번 저장소에서 다시 만들어요
  const index = live.length > 0
    ? live.map(entry => `- ${entry.id}: ${entry.description}`).join('\n')
    : '저장된 기억이 없어요.'
  const input: Array<{ label: string, item: InputItem }> = [
    { label: 'system', item: { role: 'system', content: SYSTEM_PROMPT } },
    { label: 'memory', item: { role: 'developer', content: `[장기 기억]\n${index}` } },
  ]
  // 사용자가 이 세션에서 기억을 지웠다면, 같은 사실을 다시 저장하지 말라고 알려요.
  // 무엇을 지웠는지는 적지 않아요. 적으면 지운 내용이 다시 요청에 들어가요
  if (state.forgotInSession) {
    input.push({ label: 'notice', item: { role: 'developer', content: '사용자가 이 세션에서 기억 하나를 지웠어. 앞 대화에 같은 이야기가 보여도 다시 저장하지 마.' } })
  }
  const covered = new Set(state.summary?.coveredIds ?? [])
  if (state.summary)
    input.push({ label: 'summary', item: { role: 'developer', content: `[지난 대화 요약]\n${state.summary.text}` } })
  for (const stored of state.history) {
    if (covered.has(stored.id))
      continue
    const { id, ...item } = stored
    input.push({ label: `history ${id}`, item: item as InputItem })
  }
  return input
}

// ---------- 사본 찾기 ----------

// 기억 하나가 남긴 흔적. id, 한 줄 설명, 본문 중 하나라도 들어 있으면 사본이에요
function tracesOf(entry: MemoryEntry) {
  return [entry.id, entry.description, entry.body]
}

function containsAny(text: string, traces: string[]) {
  return traces.some(trace => text.includes(trace))
}

async function listLogs() {
  try {
    return (await readdir(LOG_DIR)).filter(name => name.endsWith('.json')).sort()
  }
  catch {
    return []
  }
}

// 저장소, 다음 요청, 대화 기록, 요약, 요청 기록에서 사본을 찾아요
async function find(state: State, id: string, traces: string[], from: string[]) {
  const stored = state.memories.find(memory => memory.id === id)
  console.log(`[저장소] ${!stored ? '없음' : isLive(stored) ? '있음' : `지운 표시 (${stored.deletedAt})`}`)

  const hits = buildInput(state).filter(({ item }) => containsAny(JSON.stringify(item), traces))
  console.log(`[다음 요청] ${hits.length}곳`)
  for (const { label } of hits)
    console.log(`  ${label}`)

  // 원래 메시지는 id나 설명을 그대로 담지 않아요. 기억에 남긴 from으로 찾아요
  const origins = state.history.filter(item => from.includes(item.id))
  console.log(`[원래 메시지] ${origins.length}개${origins.length > 0 ? ` (${origins.map(item => item.id).join(', ')})` : ''}`)

  const summaryHit = state.summary?.coveredIds.some(covered => from.includes(covered) || redactedIds(state).includes(covered))
  console.log(`[요약] ${!state.summary ? '다시 요약 예정' : summaryHit || containsAny(state.summary.text, traces) ? '이 기억을 덮어요' : '상관없어요'}`)

  let logHits = 0
  for (const name of await listLogs()) {
    if (containsAny(await readFile(`${LOG_DIR}/${name}`, 'utf8'), traces))
      logHits++
  }
  console.log(`[요청 기록] ${logHits}개`)
}

function redactedIds(state: State) {
  return state.history
    .filter(item => ('arguments' in item && item.arguments === REDACTED) || ('output' in item && item.output === REDACTED))
    .map(item => item.id)
}

// ---------- 지우기 ----------

async function forget(state: State, id: string, withMessages: boolean) {
  const entry = state.memories.find(memory => memory.id === id)
  if (!entry || !isLive(entry)) {
    console.log('지울 기억이 없어요.')
    return
  }
  const traces = tracesOf(entry)
  const now = new Date().toISOString()

  // 1. 저장소: 항목을 지운 표시로 바꿔요. 본문과 설명은 남기지 않아요
  state.memories = state.memories.map(memory => memory.id === id ? { id, deleted: true, deletedAt: now } : memory)

  // 2. 대화 기록의 도구 호출과 결과: 사본이 든 결과를 찾고, 같은 call_id의 호출까지 함께 가려요.
  //    호출과 결과는 짝이라, 하나만 지우면 다음 요청이 거절돼요. 그래서 지우지 않고 내용만 바꿔요
  const calls = new Set(state.history
    .filter(item => 'call_id' in item && containsAny('output' in item ? item.output : item.arguments, traces))
    .map(item => (item as { call_id: string }).call_id))
  const touched: string[] = []
  state.history = state.history.map((item) => {
    if (!('call_id' in item) || !calls.has(item.call_id))
      return item
    touched.push(item.id)
    return 'output' in item ? { ...item, output: REDACTED } : { ...item, arguments: REDACTED }
  })

  // 3. 원래 메시지: 사용자가 원할 때만 지워요. 기억을 지우는 것과 대화를 지우는 것은 다른 일이에요
  if (withMessages) {
    state.history = state.history.filter(item => !entry.from.includes(item.id))
    touched.push(...entry.from)
  }
  else {
    // 메시지가 남아 있으면 모델이 같은 사실을 다시 저장할 수 있어요. 다음 요청에 안내를 넣어요
    state.forgotInSession = true
  }

  // 4. 요약: 지운 기억을 덮는 요약은 고칠 수 없어요. 버리고 다음 요청 전에 다시 요약하게 해요
  if (state.summary && (state.summary.coveredIds.some(covered => touched.includes(covered)) || containsAny(state.summary.text, traces)))
    state.summary = null

  // 5. 요청 기록: 사본이 든 기록 파일을 지워요
  let removedLogs = 0
  for (const name of await listLogs()) {
    if (containsAny(await readFile(`${LOG_DIR}/${name}`, 'utf8'), traces)) {
      await rm(`${LOG_DIR}/${name}`)
      removedLogs++
    }
  }

  await saveState(state)
  console.log(`[지움] ${id}`)
  console.log(`  저장소: 지운 표시로 바꿈`)
  console.log(`  대화 기록: ${touched.length}개 (${touched.join(', ')})`)
  console.log(`  요약: ${state.summary ? '그대로' : '버림. 다음 요청 전에 다시 요약해요'}`)
  console.log(`  요청 기록: ${removedLogs}개 지움`)
}

// 지운 id로 다시 쓰려는 경우. 지운 걸 모르는 다른 창이나 오래된 세션이 보낼 수 있어요
async function write(state: State, id: string) {
  const stored = state.memories.find(memory => memory.id === id)
  if (stored && !isLive(stored)) {
    console.log(`[쓰기 거절] ${id}는 지운 기억이에요. 되살리지 않아요.`)
    return
  }
  console.log(`[쓰기] ${id}`)
}

// ---------- 모델 요청 ----------

const apiKey = process.env.OPENAI_API_KEY

const WRITE_TOOL = {
  type: 'function',
  name: 'write_memory',
  description: '오래 유지될 사실을 기억해요. 사실 하나에 항목 하나예요.',
  parameters: {
    type: 'object',
    properties: {
      description: { type: 'string', description: '목록에 들어갈 한 줄' },
      body: { type: 'string', description: '사실 자체와 언제 들었는지' },
    },
    required: ['description', 'body'],
    additionalProperties: false,
  },
  strict: true,
}

async function send(state: State, message: string) {
  if (!state.summary)
    console.log('[요약] 다시 요약해야 해요. 이 예제에서는 요약 없이 보내요')
  const input = [...buildInput(state).map(({ item }) => item), { role: 'user', content: message }]
  const response = await fetch('https://api.openai.com/v1/responses', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'Authorization': `Bearer ${apiKey}` },
    body: JSON.stringify({ model: 'gpt-6-luna', input, tools: [WRITE_TOOL], max_output_tokens: 300 }),
  })
  if (!response.ok) {
    const { error } = await response.json()
    throw new Error(`요청에 실패했어요: ${response.status} ${error.message}`)
  }
  const data = await response.json()
  // 이 예제는 저장하지 않고, 모델이 저장하려 했는지만 보여줘요
  for (const item of data.output) {
    if (item.type === 'function_call')
      console.log(`[도구] ${item.name} ${item.arguments}`)
    if (item.type === 'message')
      console.log(`assistant: ${item.content.find((part: any) => part.type === 'output_text')?.text ?? ''}`)
  }
}

// ---------- 실행 ----------

const args = process.argv.slice(2)

if (args[0] === '--seed') {
  const state = seedState()
  await saveState(state)
  // 앞선 요청 하나가 기록으로 남아 있다고 해요. 기억 목록과 도구 결과가 그대로 들어 있어요
  await rm(LOG_DIR, { recursive: true, force: true })
  await mkdir(LOG_DIR, { recursive: true })
  await writeFile(`${LOG_DIR}/2026-12-10T21-00-00-a1b2c3d4.json`, JSON.stringify({ body: { input: buildInput(state).map(({ item }) => item) } }, null, 2))
  console.log('[예제 데이터를 만들었어요]')
}
else if (args[0] === '--reset') {
  await rm(STATE_PATH, { force: true })
  await rm(LOG_DIR, { recursive: true, force: true })
  console.log('[예제 데이터 삭제]')
}
else if (args[0] === '--list') {
  // 사용자에게는 id 대신 한 줄 설명, 본문, 언제 저장했는지를 보여줘요
  const state = await loadState()
  for (const entry of state.memories.filter(isLive)) {
    console.log(`${entry.id}  ${entry.description}`)
    console.log(`          ${entry.body}`)
    console.log(`          ${entry.updatedAt.slice(0, 10)}에 저장 · 말한 메시지 ${entry.from.join(', ')}`)
  }
}
else if (args[0] === '--find') {
  const state = await loadState()
  const entry = state.memories.find(memory => memory.id === args[1])
  // 지운 뒤에는 저장소에 본문이 없어요. 찾을 글은 --seed 때의 데이터에서 가져와요
  const original = seedState().memories.find(memory => memory.id === args[1]) as MemoryEntry | undefined
  const source = entry && isLive(entry) ? entry : original
  if (!source)
    console.log('없는 기억이에요.')
  else
    await find(state, args[1], tracesOf(source), source.from)
}
else if (args[0] === '--forget') {
  await forget(await loadState(), args[1], args.includes('--with-messages'))
}
else if (args[0] === '--write') {
  await write(await loadState(), args[1])
}
else if (args.length > 0) {
  if (!apiKey)
    throw new Error('OPENAI_API_KEY 환경 변수를 설정해 주세요.')
  await send(await loadState(), args.join(' '))
}
else {
  console.log('사용법: --seed, --list, --find <id>, --forget <id> [--with-messages], --write <id>, "메시지", --reset')
}
