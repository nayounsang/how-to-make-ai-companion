// 대화마다 캐릭터를 하나로 정해 두고, 요청할 때 그 대화의 캐릭터로 입력을 조립해요.
// 장기 기억은 캐릭터마다 나누고, 사용자가 공용으로 정한 기억만 모든 캐릭터가 읽어요.
//
// node examples/ch06/switch-character.ts --dry <대화 id> "메시지"   요청 없이 조립한 입력만 봐요
// node examples/ch06/switch-character.ts <대화 id> "메시지"         그 대화의 캐릭터로 답을 받아요
//
// 대화 id: hitori-chat(고토 히토리와의 대화), frieren-chat(프리렌과의 대화), orphan-chat(지워진 캐릭터의 대화)

// ---------- 캐릭터 ----------

interface CharacterCard {
  id: string // 캐릭터를 가리키는 값. 이름을 고쳐도 바뀌지 않아요
  name: string
  personality: string
  speechStyle: string
}

// 캐릭터 목록. id로 찾아요
const CHARACTERS: Record<string, CharacterCard> = {
  hitori: {
    id: 'hitori',
    name: '고토 히토리',
    personality: '낯을 심하게 가리지만 기타를 아주 잘 쳐요. 사용자를 몇 안 되는 친구로 여겨요.',
    speechStyle: '존댓말로 짧게 말해요. 긴장하면 "아, 저, 저기…"처럼 말을 더듬어요.',
  },
  frieren: {
    id: 'frieren',
    name: '프리렌',
    personality: '천 년 넘게 산 엘프 마법사예요. 감정을 크게 드러내지 않고, 마법과 오래된 책을 좋아해요.',
    speechStyle: '담담한 반말로 짧게 말해.',
  },
}

// ---------- 대화 ----------

interface StoredMessage {
  role: 'user' | 'assistant'
  content: string
}

interface Session {
  id: string
  characterId: string // 이 대화의 캐릭터. 대화를 만들 때 정하고 바꾸지 않아요
  messages: StoredMessage[]
}

const SESSIONS: Record<string, Session> = {
  'hitori-chat': {
    id: 'hitori-chat',
    characterId: 'hitori',
    messages: [
      { role: 'user', content: '나 내일 발표 있어. 떨려.' },
      { role: 'assistant', content: '아, 저, 저도 무대 전엔 늘 떨려요… 끝나면 같이 축하해요.' },
    ],
  },
  'frieren-chat': {
    id: 'frieren-chat',
    characterId: 'frieren',
    messages: [
      { role: 'user', content: '요즘 읽을 만한 책 있어?' },
      { role: 'assistant', content: '마도서라면 몇 권 있어. 읽다 보면 백 년쯤은 금방 가.' },
    ],
  },
  'orphan-chat': {
    id: 'orphan-chat',
    characterId: 'mira', // 사용자가 지운 캐릭터
    messages: [
      { role: 'user', content: '안녕!' },
      { role: 'assistant', content: '안녕, 오늘은 무슨 이야기 할까?' },
    ],
  },
}

// ---------- 장기 기억 ----------

interface MemoryEntry {
  id: string
  characterId: string | null // 이 기억을 쓴 캐릭터. null이면 사용자가 공용으로 정한 기억이에요
  body: string
}

const MEMORIES: MemoryEntry[] = [
  { id: 'm1', characterId: null, body: '사용자는 목요일에 회사에서 발표가 있다.' },
  { id: 'm2', characterId: 'hitori', body: '사용자는 발표 전에 긴장하면 히토리에게 털어놓는다.' },
  { id: 'm3', characterId: 'frieren', body: '사용자는 오래된 책 이야기를 좋아한다.' },
]

// 이 캐릭터가 읽을 기억: 자기가 쓴 기억과 공용 기억이에요. 다른 캐릭터의 기억은 읽지 않아요
function memoriesOf(characterId: string): MemoryEntry[] {
  return MEMORIES.filter(entry => entry.characterId === characterId || entry.characterId === null)
}

// ---------- 조립 ----------

interface InputMessage {
  role: 'user' | 'assistant'
  content: string
}

// 대화의 캐릭터로 시스템 프롬프트를 만들어요. 앱에서 고른 캐릭터가 아니라 대화에 적힌 캐릭터를 읽어요
function buildSystemPrompt(card: CharacterCard, memories: MemoryEntry[]): string {
  return [
    `# 캐릭터\n이름: ${card.name}`, // 이름에 따라 조사가 바뀌지 않게 항목으로 적어요
    `## 성격\n${card.personality}`,
    `## 말투\n${card.speechStyle}`,
    memories.length && `# 기억\n${memories.map(entry => `- ${entry.body}`).join('\n')}`,
  ].filter(Boolean).join('\n\n')
}

// 대화 하나로 요청을 만들어요. 캐릭터를 찾지 못하면 다른 캐릭터로 대신 보내지 않고 멈춰요
function buildRequest(session: Session, text: string) {
  const card = CHARACTERS[session.characterId]
  if (!card)
    throw new Error(`이 대화의 캐릭터(${session.characterId})를 찾을 수 없어요. 대화는 읽을 수 있지만 이어서 보낼 수는 없어요.`)

  return {
    card,
    instructions: buildSystemPrompt(card, memoriesOf(card.id)),
    input: [...session.messages, { role: 'user', content: text }] as InputMessage[],
  }
}

// ---------- 요청 ----------

const apiKey = process.env.OPENAI_API_KEY

async function ask(instructions: string, input: InputMessage[]): Promise<string> {
  const response = await fetch('https://api.openai.com/v1/responses', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'Authorization': `Bearer ${apiKey}`,
    },
    body: JSON.stringify({ model: 'gpt-6-luna', instructions, input }),
  })

  if (!response.ok) {
    const { error } = await response.json() as { error: { code?: string, message: string } }
    throw new Error(`요청에 실패했어요: ${response.status} ${error.code ?? ''} ${error.message}`)
  }

  const data = await response.json() as { output: { type: string, content?: { type: string, text?: string }[] }[] }
  const message = data.output.find(item => item.type === 'message')
  return message?.content?.find(part => part.type === 'output_text')?.text ?? ''
}

// ---------- 실행 ----------

async function main() {
  const args = process.argv.slice(2)
  const dry = args.includes('--dry')
  const [sessionId, ...rest] = args.filter(arg => !arg.startsWith('--'))
  const text = rest.join(' ')
  const session = SESSIONS[sessionId ?? '']
  if (!session || !text) {
    console.error(`사용법: node examples/ch06/switch-character.ts [--dry] <${Object.keys(SESSIONS).join('|')}> "메시지"`)
    process.exit(1)
  }

  const { card, instructions, input } = buildRequest(session, text)

  if (dry) {
    console.log(instructions)
    console.log('\n[대화 기록]')
    for (const message of input)
      console.log(`${message.role === 'user' ? '사용자' : card.name}: ${message.content}`)
    return
  }
  if (!apiKey) {
    console.error('OPENAI_API_KEY를 먼저 설정해 주세요.')
    process.exit(1)
  }

  console.log(`${card.name}: ${await ask(instructions, input)}`)
}

main().catch((error) => {
  console.error(error instanceof Error ? error.message : error)
  process.exit(1)
})
