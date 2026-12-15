// 컨텍스트 윈도우에서 답변 공간을 먼저 빼고, 남은 예산 안에서 보낼 대화를 골라요.
// 긴 대화 기록을 예제 안에 넣어 두고, 윈도우 크기를 바꿔 가며 어떤 메시지가 빠지는지 확인해요.
//
// node examples/ch05/context-budget.ts "메시지"                  기본 윈도우로 보내요
// node examples/ch05/context-budget.ts --window 900 "메시지"     윈도우가 작은 모델인 척해요
// node examples/ch05/context-budget.ts --dry --window 900 "메시지"   요청 없이 고른 결과만 봐요

// ---------- 요청에 들어가는 것 ----------

interface StoredMessage {
  id: string
  role: 'user' | 'assistant'
  content: string
}

// 캐릭터 설정. 모든 요청에 들어가요
const SYSTEM_PROMPT = '너는 사용자의 친구 같은 AI 캐릭터 "루나"야. 짧고 다정하게 반말로 답해.'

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

// ---------- 예산 ----------

const DEFAULT_WINDOW = 128_000 // 모델의 컨텍스트 윈도우. 실제로는 모델마다 설정에서 읽어요
const OUTPUT_TOKENS = 300 // 답변에 남겨 둘 토큰. 요청의 max_output_tokens로도 보내요
const MESSAGE_OVERHEAD = 4 // 메시지마다 제공자가 덧붙이는 역할 표시 같은 몫

// 입력에 쓸 수 있는 토큰 = 윈도우 - 답변 공간 - 여유분
// 여유분은 추정이 틀릴 몫이에요. 윈도우의 5%로 잡되 최소 256은 남겨요
function inputBudget(window: number) {
  const margin = Math.max(256, Math.ceil(window * 0.05))
  return window - OUTPUT_TOKENS - margin
}

// 토큰 수를 글자로 추정해요. 한글·한자·가나는 한 글자를 1토큰으로,
// 나머지는 공백을 뺀 4글자를 1토큰으로 셉니다. 실제보다 넉넉하게 잡히는 쪽이에요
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

// 대화를 턴으로 묶어요. 턴은 사용자 메시지 하나와 그 뒤에 이어진 답이에요.
// 자를 때 질문만 남고 답이 빠지거나, 답만 남고 질문이 빠지지 않게 턴 단위로 다뤄요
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

interface Selection {
  budget: number
  fixedTokens: number // 시스템 프롬프트와 이번 메시지
  historyTokens: number // 고른 기록
  kept: StoredMessage[]
  dropped: StoredMessage[]
}

// 반드시 들어갈 것을 먼저 세고, 남은 예산을 최근 턴부터 채워요
function selectContext(history: StoredMessage[], current: string, window: number): Selection {
  const budget = inputBudget(window)
  if (budget <= 0)
    throw new Error(`윈도우 ${window}토큰으로는 답변 공간과 여유분을 빼면 입력에 쓸 공간이 없어요.`)
  const fixedTokens = estimateTokens(SYSTEM_PROMPT) + estimateTokens(current)
  if (fixedTokens > budget)
    throw new Error(`이번 메시지가 너무 길어요. 입력 예산 ${budget}토큰 중 ${fixedTokens}토큰이 필요해요.`)

  let remaining = budget - fixedTokens
  const turns = toTurns(history)
  let start = turns.length // 이 턴부터 끝까지 보내요
  for (let i = turns.length - 1; i >= 0; i--) {
    const cost = turns[i].reduce((sum, message) => sum + estimateTokens(message.content), 0)
    if (cost > remaining)
      break // 중간 턴을 건너뛰고 더 옛 턴을 넣지 않아요. 대화가 끊겨 보여요
    remaining -= cost
    start = i
  }

  const kept = turns.slice(start).flat()
  const dropped = turns.slice(0, start).flat()
  return { budget, fixedTokens, historyTokens: budget - fixedTokens - remaining, kept, dropped }
}

// ---------- 모델 요청 ----------

const apiKey = process.env.OPENAI_API_KEY

interface ResponseBody {
  status: string
  incomplete_details?: { reason: string }
  usage?: { input_tokens: number, output_tokens: number }
  output: { type: string, content?: { type: string, text?: string }[] }[]
}

async function ask(selection: Selection, current: string) {
  const input = [
    ...selection.kept.map(({ role, content }) => ({ role, content })),
    { role: 'user', content: current },
  ]
  const response = await fetch('https://api.openai.com/v1/responses', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'Authorization': `Bearer ${apiKey}`,
    },
    body: JSON.stringify({
      model: 'gpt-6-luna',
      instructions: SYSTEM_PROMPT,
      input,
      max_output_tokens: OUTPUT_TOKENS, // 예산에서 뺀 만큼만 답하게 해요
    }),
  })

  if (!response.ok) {
    const { error } = await response.json() as { error: { code?: string, message: string } }
    throw new Error(`요청에 실패했어요: ${response.status} ${error.code ?? ''} ${error.message}`)
  }

  const data = await response.json() as ResponseBody
  const message = data.output.find(item => item.type === 'message')
  const text = message?.content?.find(part => part.type === 'output_text')?.text ?? ''
  // 답변 공간이 모자라 중간에 끊긴 답이에요
  const cut = data.status === 'incomplete' && data.incomplete_details?.reason === 'max_output_tokens'
  return { text, cut, usage: data.usage }
}

// ---------- 앱 ----------

function readArgs() {
  const args = process.argv.slice(2)
  let window = DEFAULT_WINDOW
  let dry = false
  const rest: string[] = []
  for (let i = 0; i < args.length; i++) {
    if (args[i] === '--window')
      window = Number(args[++i])
    else if (args[i] === '--dry')
      dry = true
    else
      rest.push(args[i])
  }
  return { window, dry, text: rest.join(' ').trim() }
}

async function main() {
  const { window, dry, text } = readArgs()
  if (!text || !Number.isSafeInteger(window) || window <= 0) {
    console.error('사용법: node examples/ch05/context-budget.ts [--dry] [--window 토큰] "메시지"')
    process.exit(1)
  }

  // 1. 예산 안에서 보낼 기록을 골라요
  const selection = selectContext(HISTORY, text, window)
  console.log(`[예산] 윈도우 ${window} - 답변 ${OUTPUT_TOKENS} - 여유분 = 입력 ${selection.budget}`)
  console.log(`[추정] 고정 ${selection.fixedTokens} + 기록 ${selection.historyTokens} = ${selection.fixedTokens + selection.historyTokens}`)
  console.log(`[보냄] ${selection.kept.length}개 메시지, [뺌] ${selection.dropped.length}개 메시지`)
  for (const message of selection.dropped)
    console.log(`  - ${message.role}: ${message.content.slice(0, 30)}`)

  if (dry)
    return
  if (!apiKey) {
    console.error('OPENAI_API_KEY를 먼저 설정해 주세요.')
    process.exit(1)
  }

  // 2. 고른 기록으로 요청하고, 제공자가 센 실제 토큰 수와 추정을 비교해요
  const { text: answer, cut, usage } = await ask(selection, text)
  console.log(`assistant: ${answer}${cut ? ' …(답변 공간이 모자라 끊겼어요)' : ''}`)
  if (usage)
    console.log(`[실제] 입력 ${usage.input_tokens}, 출력 ${usage.output_tokens}`)
}

main().catch((error) => {
  console.error(error instanceof Error ? error.message : error)
  process.exit(1)
})
