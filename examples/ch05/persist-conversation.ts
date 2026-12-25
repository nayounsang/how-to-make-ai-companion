// 대화를 파일에 저장해, 앱을 다시 실행해도 같은 대화에서 이어가요.
// 실행할 때마다 앱을 새로 켠 것과 같아요. 메모리에는 아무것도 남지 않고, 저장된 파일만 남아요.
//
// node examples/ch05/persist-conversation.ts "메시지"   마지막 대화에 이어서 보내요
// node examples/ch05/persist-conversation.ts --new "메시지"   새 대화를 시작해요
// node examples/ch05/persist-conversation.ts --list   저장된 대화 목록을 보여줘요

import { randomUUID } from 'node:crypto'
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises'
import { join } from 'node:path'

// ---------- 저장 형식 ----------

const FORMAT_VERSION = 1 // 저장 형식을 바꾸면 올리고, migrate에 변환을 더해요

// 저장하는 메시지. 모델에게 보내는 메시지보다 정보가 많아요.
interface StoredMessage {
  id: string // 수정, 삭제, 동기화할 때 메시지를 가리키는 값. 한 번 정하면 바꾸지 않아요
  role: 'user' | 'assistant'
  content: string
  createdAt: number
  interrupted?: true // 완료 이벤트를 받기 전에 멈춘 답이에요
}

// 대화 목록에 보여줄 정보. 메시지를 읽지 않고도 목록을 그릴 수 있어요.
interface SessionMeta {
  id: string
  title: string // 첫 메시지 앞부분
  lastText: string // 마지막 메시지 앞부분
  createdAt: number
  updatedAt: number
}

// 대화 하나. sessions/<id>.json에 저장해요.
interface SessionRecord {
  version: number
  meta: SessionMeta
  messages: StoredMessage[]
}

// 대화 목록. index.json 하나에 저장해요.
interface SessionIndex {
  version: number
  activeSessionId: string | null // 앱을 다시 켜면 열 대화
  sessions: Record<string, SessionMeta>
}

// ---------- 파일 저장소 ----------

const DATA_DIR = join(process.cwd(), '.chat-data') // 예제가 만드는 폴더. 지워도 돼요
const indexPath = join(DATA_DIR, 'index.json')
const sessionPath = (id: string) => join(DATA_DIR, 'sessions', `${id}.json`)

// 임시 파일에 다 쓴 다음 이름을 바꿔요.
// 쓰는 도중에 앱이 꺼져도 원래 파일은 그대로 남아요.
async function writeJsonAtomic(path: string, value: unknown) {
  const temp = `${path}.${randomUUID()}.tmp`
  await writeFile(temp, JSON.stringify(value, null, 2))
  await rename(temp, path)
}

async function readJson<T>(path: string): Promise<T | undefined> {
  try {
    return JSON.parse(await readFile(path, 'utf8')) as T
  }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT')
      return undefined // 아직 저장한 적이 없어요
    throw error
  }
}

// 옛 형식으로 저장된 기록을 지금 형식으로 바꿔요. 지금은 버전 1뿐이라 할 일이 없어요.
function migrate(record: SessionRecord): SessionRecord {
  if (record.version > FORMAT_VERSION)
    throw new Error(`더 새 버전의 앱이 저장한 대화예요: v${record.version}`)
  // 예: if (record.version === 1) { 메시지마다 새 필드를 채우고 version = 2 }
  return record
}

// 저장은 한 줄로 세워 차례대로 실행해요.
// 앞선 저장이 끝나기 전에 다음 저장이 시작되면, 늦게 끝난 옛 내용이 새 내용을 덮어쓸 수 있어요.
let saveQueue: Promise<void> = Promise.resolve()

function enqueueSave(task: () => Promise<void>): Promise<void> {
  const next = saveQueue.then(task)
  saveQueue = next.catch((error) => {
    console.warn('저장에 실패했어요:', error) // 실패해도 다음 저장은 계속해요
  })
  return next // 부른 쪽은 실패를 그대로 받아요
}

const preview = (text: string) => text.replace(/\s+/g, ' ').slice(0, 30)

// 대화 하나와 목록을 함께 저장해요. 목록의 요약은 메시지가 바뀔 때마다 새로 써요.
function saveSession(index: SessionIndex, record: SessionRecord): Promise<void> {
  return enqueueSave(async () => {
    const last = record.messages.at(-1)
    record.meta.updatedAt = Date.now()
    record.meta.lastText = last ? preview(last.content) : ''
    index.sessions[record.meta.id] = { ...record.meta }

    await mkdir(join(DATA_DIR, 'sessions'), { recursive: true })
    await writeJsonAtomic(sessionPath(record.meta.id), record) // 대화를 먼저 쓰고
    await writeJsonAtomic(indexPath, index) // 목록을 나중에 써요
  })
}

async function loadIndex(): Promise<SessionIndex> {
  return await readJson<SessionIndex>(indexPath)
    ?? { version: FORMAT_VERSION, activeSessionId: null, sessions: {} }
}

async function loadSession(id: string): Promise<SessionRecord | undefined> {
  const record = await readJson<SessionRecord>(sessionPath(id))
  return record && migrate(record)
}

function createSession(index: SessionIndex, firstText: string): SessionRecord {
  const now = Date.now()
  const meta: SessionMeta = { id: randomUUID(), title: preview(firstText), lastText: '', createdAt: now, updatedAt: now }
  index.activeSessionId = meta.id
  return { version: FORMAT_VERSION, meta, messages: [] }
}

// ---------- 모델 요청 ----------

interface InputMessage {
  role: 'user' | 'assistant'
  content: string
}

const apiKey = process.env.OPENAI_API_KEY

// 저장한 메시지를 모델 입력으로 바꿔요. id, 시간처럼 앱에서만 쓰는 필드는 보내지 않아요.
function toInput(messages: StoredMessage[]): InputMessage[] {
  return messages.map(({ role, content }) => ({ role, content }))
}

async function ask(input: InputMessage[]): Promise<string> {
  const response = await fetch('https://api.openai.com/v1/responses', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'Authorization': `Bearer ${apiKey}`,
    },
    body: JSON.stringify({ model: 'gpt-6-luna', input }),
  })

  if (!response.ok) {
    const { error } = await response.json() as { error: { message: string } }
    throw new Error(`요청에 실패했어요: ${response.status} ${error.message}`)
  }

  const data = await response.json() as { output: { type: string, content?: { type: string, text?: string }[] }[] }
  const message = data.output.find(item => item.type === 'message')
  const text = message?.content?.find(part => part.type === 'output_text')?.text
  if (text === undefined)
    throw new Error('답변을 받지 못했어요.')
  return text
}

// ---------- 앱 ----------

async function main() {
  const args = process.argv.slice(2)
  const index = await loadIndex()

  if (args[0] === '--list') {
    const metas = Object.values(index.sessions).sort((a, b) => b.updatedAt - a.updatedAt)
    for (const meta of metas) {
      const mark = meta.id === index.activeSessionId ? '*' : ' '
      console.log(`${mark} ${meta.title} — ${meta.lastText}`)
    }
    return
  }

  if (!apiKey) {
    console.error('OPENAI_API_KEY를 먼저 설정해 주세요.')
    process.exit(1)
  }

  const startNew = args[0] === '--new'
  const text = (startNew ? args[1] : args[0])?.trim()
  if (!text) {
    console.error('보낼 메시지를 적어 주세요.')
    process.exit(1)
  }

  // 1. 마지막으로 보던 대화를 열어요. 없거나 새 대화를 원하면 새로 만들어요.
  const active = !startNew && index.activeSessionId ? await loadSession(index.activeSessionId) : undefined
  const record = active ?? createSession(index, text)
  console.log(active ? `[이어가기] ${record.meta.title} (${record.messages.length}개 메시지)` : '[새 대화]')

  // 2. 지난번에 답을 받지 못한 질문이 있는지 봐요.
  if (record.messages.at(-1)?.role === 'user')
    console.log('지난 질문에 대한 답을 받지 못했어요. 이번 메시지와 함께 보내요.')

  // 3. 사용자 메시지는 저장이 끝난 뒤에 보내요. 저장에 실패하면 보내지 않아요.
  record.messages.push({ id: randomUUID(), role: 'user', content: text, createdAt: Date.now() })
  await saveSession(index, record)

  // 4. 답이 오면 그때 저장해요. 요청이 실패하면 질문만 남아요.
  const answer = await ask(toInput(record.messages))
  record.messages.push({ id: randomUUID(), role: 'assistant', content: answer, createdAt: Date.now() })
  await saveSession(index, record)

  console.log(`assistant: ${answer}`)
}

main().catch((error) => {
  console.error(error instanceof Error ? error.message : error)
  process.exit(1)
})
