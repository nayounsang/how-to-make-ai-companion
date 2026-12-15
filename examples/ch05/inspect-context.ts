// 모델에게 보낸 요청을 그대로 남기고, 그 안의 각 항목이 어디서 왔는지 함께 기록해요.
// 답이 이상할 때 기록을 열어 무엇이 들어갔고 무엇이 빠졌는지 확인하고, 일부를 빼고 다시 보내 원인을 좁혀요.
//
// node examples/ch05/inspect-context.ts "메시지"                       요청을 만들고 기록한 뒤 보내요
// node examples/ch05/inspect-context.ts --dry --window 1000 "메시지"   보내지 않고 기록만 남겨요
// node examples/ch05/inspect-context.ts --last                         마지막 요청의 구성을 보여줘요
// node examples/ch05/inspect-context.ts --find "파란색"                 마지막 요청에서 글이 들어 있는 항목을 찾아요
// node examples/ch05/inspect-context.ts --replay --without summary     마지막 요청에서 요약을 빼고 다시 보내요
// node examples/ch05/inspect-context.ts --reset                        기록을 모두 지워요

import { randomUUID } from 'node:crypto'
import { mkdir, readdir, readFile, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'

// ---------- 요청에 들어가는 재료 ----------

interface StoredMessage {
  id: string
  role: 'user' | 'assistant'
  content: string
}

// 캐릭터 설정. 모든 요청에 들어가요
const SYSTEM_PROMPT = '너는 사용자의 친구 같은 AI 캐릭터 "루나"야. 짧고 다정하게 반말로 답해.'

// 장기 기억. 사용자가 좋아하는 색을 초록색으로 고친 뒤예요
const MEMORIES = [
  { id: '3f9a1c2e', description: '좋아하는 색은 초록색 (전에는 파란색)' },
  { id: '7b20d4aa', description: '다음 달 제주도 3박 4일 여행' },
]

// 이전에 만든 요약. 기억을 고치기 전에 만들어서 옛 사실이 남아 있어요
const SUMMARY = {
  text: '사용자가 좋아하는 색은 파란색. 다음 달 제주도 3박 4일 여행 예정(1일 공항 근처 휴식, 2일 한라산, 3일 우도, 4일 오후 귀가).',
  coveredIds: ['m1', 'm2', 'm3', 'm4'],
}

// 저장된 대화 기록. 오래된 것부터 차례대로예요
const HISTORY: StoredMessage[] = [
  { id: 'm1', role: 'user', content: '내가 제일 좋아하는 색은 파란색이야. 기억해줘!' },
  { id: 'm2', role: 'assistant', content: '알겠어! 파란색, 기억해 둘게.' },
  { id: 'm3', role: 'user', content: '다음 달에 제주도로 3박 4일 여행을 가. 첫날은 공항 근처에서 쉬고, 둘째 날은 한라산에 오를 거야. 셋째 날은 우도에 가고 넷째 날 오후 비행기로 돌아와.' },
  { id: 'm4', role: 'assistant', content: '멋진 일정이다! 한라산은 새벽에 출발해야 하니까 둘째 날 전날엔 일찍 자. 우도는 배 시간을 미리 확인해 두면 좋아. 날씨가 바뀌기 쉬우니 얇은 옷을 여러 겹 챙겨.' },
  { id: 'm5', role: 'user', content: '요즘 영어 공부를 하는데 단어가 잘 안 외워져.' },
  { id: 'm6', role: 'assistant', content: '하루에 많이 외우기보다 조금씩 자주 보는 게 좋아. 외운 단어로 짧은 문장을 직접 만들어 보면 훨씬 오래 남아.' },
  { id: 'm7', role: 'user', content: '오늘 회사에서 발표했는데 너무 떨렸어.' },
  { id: 'm8', role: 'assistant', content: '떨렸는데도 끝까지 해낸 거잖아. 정말 잘했어! 어떤 부분이 제일 떨렸어?' },
]

// 모델에게 주는 도구. 정의도 입력 토큰을 차지해요
const TOOLS = [
  {
    type: 'function',
    name: 'read_memory',
    description: '기억 목록의 id로 기억 본문을 읽어요.',
    parameters: {
      type: 'object',
      properties: { ids: { type: 'array', items: { type: 'string' } } },
      required: ['ids'],
      additionalProperties: false,
    },
    strict: true,
  },
]

// ---------- 예산 ----------

const DEFAULT_WINDOW = 128_000 // 모델의 컨텍스트 윈도우
const OUTPUT_TOKENS = 300 // 답변에 남겨 둘 토큰. 요청의 max_output_tokens로도 보내요
const MESSAGE_OVERHEAD = 4 // 메시지마다 제공자가 덧붙이는 역할 표시 같은 몫

// 입력에 쓸 수 있는 토큰 = 윈도우 - 답변 공간 - 여유분
function inputBudget(window: number) {
  return window - OUTPUT_TOKENS - Math.max(256, Math.ceil(window * 0.05))
}

// 한글·한자·가나는 한 글자를 1토큰으로, 나머지는 공백을 뺀 4글자를 1토큰으로 넉넉하게 세요
function estimateTokens(text: string) {
  let cjk = 0
  let other = 0
  for (const char of text) {
    if (/[぀-ヿ㐀-鿿가-힯]/u.test(char))
      cjk += 1
    else if (!/\s/u.test(char))
      other += 1
  }
  return cjk + Math.ceil(other / 4) + MESSAGE_OVERHEAD
}

// 사용자 메시지 하나와 그 뒤의 답을 한 턴으로 묶어요
function toTurns(messages: StoredMessage[]): StoredMessage[][] {
  const turns: StoredMessage[][] = []
  for (const message of messages) {
    if (message.role === 'user' || turns.length === 0)
      turns.push([message])
    else
      turns.at(-1)!.push(message)
  }
  return turns
}

// ---------- 요청과 기록 ----------

type InputItem = { role: 'system' | 'developer' | 'user' | 'assistant', content: string }

interface RequestBody {
  model: string
  input: InputItem[]
  tools: typeof TOOLS
  max_output_tokens: number
}

// 입력 항목이 어디서 왔는지. 종류마다 하나씩 붙여요
type SectionKind = 'system' | 'memory' | 'summary' | 'history' | 'current' | 'tools'

interface Section {
  kind: SectionKind
  at: string // 요청 본문의 어디에 있는지. input[2]처럼 적어요
  sources: string[] // 원래 데이터의 id. 메시지 id, 기억 id 같은 것
  tokens: number // 앱이 추정한 토큰
}

// 요청 하나의 기록
interface RequestRecord {
  id: string
  sentAt: string
  body: RequestBody // fetch에 넘긴 그대로. 다시 조립하지 않아요
  sections: Section[]
  budget: number
  estimated: number // 모든 항목의 추정 토큰 합
  dropped: string[] // 예산 밖으로 밀려나 원문으로 보내지 않은 메시지 id
  usage?: { input_tokens: number, output_tokens: number } // 응답이 오면 채워요
  answer?: string
  replayOf?: string // 다시 보낸 요청이면 원래 요청의 id
}

// 재료를 모아 요청 본문을 만들면서, 넣은 항목마다 어디서 왔는지 적어요
function buildRequest(current: string, window: number): RequestRecord {
  const input: InputItem[] = []
  const sections: Section[] = []
  // 항목 하나를 넣을 때 기록도 함께 남겨요. 따로 만들면 둘이 어긋나요
  function add(kind: SectionKind, item: InputItem, sources: string[]) {
    sections.push({ kind, at: `input[${input.length}]`, sources, tokens: estimateTokens(item.content) })
    input.push(item)
  }

  const budget = inputBudget(window)
  add('system', { role: 'system', content: SYSTEM_PROMPT }, [])
  const index = MEMORIES.map(entry => `- ${entry.id}: ${entry.description}`).join('\n')
  add('memory', { role: 'developer', content: `[장기 기억]\n${index}` }, MEMORIES.map(entry => entry.id))

  // 요약 자리까지 먼저 떼어 두고, 남은 예산을 최근 턴부터 채워요
  const summaryItem: InputItem = { role: 'developer', content: `[이전 대화 요약] 모델이 요약한 참고 자료야.\n${SUMMARY.text}` }
  const toolTokens = estimateTokens(JSON.stringify(TOOLS))
  let remaining = budget - sections.reduce((sum, section) => sum + section.tokens, 0)
    - estimateTokens(current) - estimateTokens(summaryItem.content) - toolTokens
  const turns = toTurns(HISTORY)
  let start = turns.length
  for (let i = turns.length - 1; i >= 0; i--) {
    const cost = turns[i].reduce((sum, message) => sum + estimateTokens(message.content), 0)
    if (cost > remaining)
      break
    remaining -= cost
    start = i
  }
  const kept = turns.slice(start).flat()
  const dropped = turns.slice(0, start).flat().map(message => message.id)

  // 밀려난 턴이 있고, 요약이 그 턴을 덮을 때만 요약을 넣어요
  if (dropped.length > 0 && dropped.every(id => SUMMARY.coveredIds.includes(id)))
    add('summary', summaryItem, SUMMARY.coveredIds)
  for (const message of kept)
    add('history', { role: message.role, content: message.content }, [message.id])
  add('current', { role: 'user', content: current }, [])
  sections.push({ kind: 'tools', at: 'tools', sources: TOOLS.map(tool => tool.name), tokens: toolTokens })

  return {
    id: randomUUID().slice(0, 8),
    sentAt: new Date().toISOString(),
    body: { model: 'gpt-6-luna', input, tools: TOOLS, max_output_tokens: OUTPUT_TOKENS },
    sections,
    budget,
    estimated: sections.reduce((sum, section) => sum + section.tokens, 0),
    dropped,
  }
}

// ---------- 기록 저장 ----------

// 기록에는 대화와 기억이 그대로 들어 있어요. 기기 안에만 두고 최근 것만 남겨요
const LOG_DIR = '.chat-data/requests'
const MAX_RECORDS = 20

async function saveRecord(record: RequestRecord) {
  await mkdir(LOG_DIR, { recursive: true })
  // 파일 이름이 시간 순서대로 정렬되게 보낸 시각을 앞에 붙여요
  await writeFile(join(LOG_DIR, `${record.sentAt.replaceAll(':', '-')}_${record.id}.json`), JSON.stringify(record, null, 2))
  const files = (await readdir(LOG_DIR)).sort()
  for (const file of files.slice(0, Math.max(0, files.length - MAX_RECORDS)))
    await rm(join(LOG_DIR, file))
}

async function loadLastRecord(): Promise<RequestRecord> {
  const files = await readdir(LOG_DIR).catch(() => [] as string[])
  const last = files.sort().at(-1)
  if (!last)
    throw new Error('남긴 기록이 없어요. 먼저 메시지를 보내 보세요.')
  return JSON.parse(await readFile(join(LOG_DIR, last), 'utf8')) as RequestRecord
}

// ---------- 기록 보기 ----------

function preview(text: string) {
  const line = text.replaceAll('\n', ' ')
  return line.length > 30 ? `${line.slice(0, 30)}…` : line
}

// 항목마다 한 줄씩, 어디서 왔고 몇 토큰인지 보여줘요
function printRecord(record: RequestRecord) {
  console.log(`[요청 ${record.id}] 추정 ${record.estimated} / 예산 ${record.budget}토큰${record.replayOf ? ` (${record.replayOf} 다시 보냄)` : ''}`)
  for (const section of record.sections) {
    const index = Number(section.at.match(/\d+/)?.[0])
    const text = section.kind === 'tools' ? section.sources.join(', ') : record.body.input[index].content
    const sources = section.sources.length > 0 && section.kind !== 'tools' ? ` [${section.sources.join(', ')}]` : ''
    console.log(`  ${section.at.padEnd(9)} ${section.kind.padEnd(8)} ${String(section.tokens).padStart(4)}${sources} ${preview(text)}`)
  }
  if (record.dropped.length > 0)
    console.log(`  밀려남: ${record.dropped.join(', ')}`)
  if (record.usage) {
    const diff = record.usage.input_tokens - record.estimated
    console.log(`  [실제] 입력 ${record.usage.input_tokens} (추정과 ${diff >= 0 ? '+' : ''}${diff}), 출력 ${record.usage.output_tokens}`)
  }
}

// 글이 들어 있는 항목을 찾아요. 어느 재료에서 들어왔는지 알려줘요
function findText(record: RequestRecord, query: string) {
  const hits = record.sections.filter((section) => {
    const index = Number(section.at.match(/\d+/)?.[0])
    const text = section.kind === 'tools' ? JSON.stringify(record.body.tools) : record.body.input[index].content
    return text.includes(query)
  })
  if (hits.length === 0) {
    console.log(`"${query}"는 요청 ${record.id}에 없어요.`)
    return
  }
  for (const hit of hits)
    console.log(`${hit.at} ${hit.kind}${hit.sources.length > 0 ? ` [${hit.sources.join(', ')}]` : ''}`)
}

// ---------- 모델 요청 ----------

const apiKey = process.env.OPENAI_API_KEY

async function send(record: RequestRecord) {
  // 보내기 전에 먼저 기록해요. 요청이 실패해도 무엇을 보냈는지 남아요
  await saveRecord(record)
  const response = await fetch('https://api.openai.com/v1/responses', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'Authorization': `Bearer ${apiKey}` },
    body: JSON.stringify(record.body),
  })
  if (!response.ok) {
    const { error } = await response.json()
    throw new Error(`요청에 실패했어요: ${response.status} ${error.message}`)
  }
  const data = await response.json()
  record.answer = data.output
    .find((item: any) => item.type === 'message')
    ?.content.find((part: any) => part.type === 'output_text')
    ?.text ?? ''
  record.usage = { input_tokens: data.usage.input_tokens, output_tokens: data.usage.output_tokens }
  // 같은 파일에 답과 실제 사용량을 더해요
  await saveRecord(record)
}

// 마지막 요청에서 한 종류의 항목을 빼고 다시 보내요. 나머지는 바이트 하나 바꾸지 않아요
async function replay(without?: SectionKind) {
  const original = await loadLastRecord()
  const removed = new Set(original.sections.filter(section => section.kind === without).map(section => section.at))
  const input: InputItem[] = []
  const sections: Section[] = []
  original.sections.forEach((section) => {
    if (section.kind === 'tools') {
      if (without !== 'tools')
        sections.push(section)
      return
    }
    if (removed.has(section.at))
      return
    const index = Number(section.at.match(/\d+/)?.[0])
    sections.push({ ...section, at: `input[${input.length}]` })
    input.push(original.body.input[index])
  })
  const record: RequestRecord = {
    ...original,
    id: randomUUID().slice(0, 8),
    sentAt: new Date().toISOString(),
    body: { ...original.body, input, tools: without === 'tools' ? [] : original.body.tools },
    sections,
    estimated: sections.reduce((sum, section) => sum + section.tokens, 0),
    usage: undefined,
    answer: undefined,
    replayOf: original.id,
  }
  await send(record)
  printRecord(record)
  console.log(`assistant: ${record.answer}`)
}

// ---------- 실행 ----------

const args = process.argv.slice(2)
function option(name: string) {
  const index = args.indexOf(name)
  return index === -1 ? undefined : args.splice(index, 2)[1]
}

if (args[0] === '--reset') {
  await rm(LOG_DIR, { recursive: true, force: true })
  console.log('[기록 삭제]')
}
else if (args[0] === '--last') {
  printRecord(await loadLastRecord())
}
else if (args[0] === '--find') {
  findText(await loadLastRecord(), args.slice(1).join(' '))
}
else {
  const dry = args.includes('--dry')
  if (dry)
    args.splice(args.indexOf('--dry'), 1)
  if (!dry && !apiKey) {
    console.error('OPENAI_API_KEY를 먼저 설정해 주세요.')
    process.exit(1)
  }
  if (args[0] === '--replay') {
    args.shift()
    await replay(option('--without') as SectionKind | undefined)
  }
  else {
    const window = Number(option('--window') ?? DEFAULT_WINDOW)
    const message = args.join(' ').trim()
    if (!message) {
      console.error('보낼 메시지를 적어 주세요.')
      process.exit(1)
    }
    const record = buildRequest(message, window)
    if (dry) {
      await saveRecord(record)
    }
    else {
      await send(record)
    }
    printRecord(record)
    if (record.answer !== undefined)
      console.log(`assistant: ${record.answer}`)
  }
}
