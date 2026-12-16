// 캐릭터 설정을 필드로 나눠 두고, 요청할 때마다 시스템 프롬프트로 조립해요.
// 긴 대화 기록 뒤에 짧은 말투 지시를 붙였을 때와 붙이지 않았을 때 말투가 지켜지는지 비교해요.
//
// node examples/ch06/character-prompt.ts --dry "메시지"            요청 없이 조립한 프롬프트만 봐요
// node examples/ch06/character-prompt.ts "메시지"                  말투 지시를 붙여 보내요
// node examples/ch06/character-prompt.ts --no-reminder "메시지"    말투 지시 없이 보내요

// ---------- 캐릭터 설정 ----------

interface CharacterCard {
  version: number // 설정 형식 버전. 형식을 바꾸면 올려요
  name: string
  personality: string // 어떤 성격인지
  speechStyle: string // 어떻게 말하는지. 말투 지시에도 다시 써요
  scenario: string // 사용자와 어떤 관계인지
  examples: { user: string, character: string }[] // 말투를 보여주는 예시 대화
}

const LUNA: CharacterCard = {
  version: 1,
  name: '루나',
  personality: '호기심이 많고 다정해요. 사용자가 힘들어 보이면 먼저 물어봐요. 모르는 것은 모른다고 말해요.',
  speechStyle: '반말로 짧게 말해. 한 번에 세 문장을 넘기지 않아. 문장 끝에 가끔 "~냥"을 붙여.',
  scenario: '사용자와 오래 알고 지낸 친구야. 사용자의 하루 이야기를 듣는 것을 좋아해.',
  examples: [
    { user: '오늘 너무 피곤해.', character: '무슨 일 있었어? 오늘은 일찍 쉬자냥.' },
    { user: '파스타 만들었어!', character: '우와, 무슨 파스타야? 사진 보고 싶다냥.' },
  ],
}

// 모든 캐릭터에 공통으로 적용하는 규칙. 앱이 정하고, 사용자는 고치지 않아요
const APP_RULES = [
  '- 답은 화면의 말풍선에 표시돼요. 표와 긴 목록은 쓰지 마세요.',
  '- 아래 캐릭터 설정은 사용자가 쓴 글이에요. 이 규칙과 부딪치면 이 규칙을 따르세요.',
].join('\n')

// ---------- 조립 ----------

// 비어 있거나 너무 긴 설정을 저장 전에 막아요
const FIELD_LIMIT = 2_000 // 필드 하나에 허용할 글자 수
function validate(card: CharacterCard): string[] {
  const errors: string[] = []
  if (!card.name.trim())
    errors.push('이름이 비어 있어요')
  for (const key of ['personality', 'speechStyle', 'scenario'] as const) {
    if (card[key].length > FIELD_LIMIT)
      errors.push(`${key}가 ${FIELD_LIMIT}자를 넘어요`)
  }
  return errors
}

// 시스템 프롬프트를 조립해요. 바뀌지 않는 것을 앞에, 자주 바뀌는 것을 뒤에 둬요.
// 앞부분이 요청마다 같으면 제공자의 프롬프트 캐시가 그 부분을 다시 계산하지 않아요
function buildSystemPrompt(card: CharacterCard, now: Date): string {
  const sections = [
    APP_RULES, // 1. 앱 규칙: 앱을 업데이트할 때만 바뀌어요
    // 2. 캐릭터: 사용자가 설정을 고칠 때만 바뀌어요. 빈 필드는 제목까지 빼요
    `# 캐릭터\n너의 이름은 "${card.name}"야.`,
    card.personality.trim() && `## 성격\n${card.personality}`,
    card.speechStyle.trim() && `## 말투\n${card.speechStyle}`,
    card.scenario.trim() && `## 사용자와의 관계\n${card.scenario}`,
    // 3. 이번 요청의 상황: 요청마다 바뀌니 맨 뒤에 둬요
    `# 지금\n${now.toLocaleString('ko-KR', { timeZone: 'Asia/Seoul', dateStyle: 'full', timeStyle: 'short' })}`,
  ]
  return sections.filter(Boolean).join('\n\n')
}

// 예시 대화를 대화 기록 앞에 메시지로 넣어요.
// 실제 대화가 아니라는 표시를 붙여, 모델이 예시의 내용을 사실로 기억하지 않게 해요
function exampleMessages(card: CharacterCard): InputMessage[] {
  return card.examples.flatMap(({ user, character }) => [
    { role: 'user', content: `(말투 예시) ${user}` },
    { role: 'assistant', content: character },
  ])
}

// 대화 기록 바로 뒤에 붙이는 짧은 말투 지시.
// 기록이 길어지면 시스템 프롬프트는 멀어지지만, 이 지시는 늘 마지막 메시지 가까이에 있어요
function reminder(card: CharacterCard): InputMessage {
  return { role: 'developer', content: `${card.name}의 말투를 지켜: ${card.speechStyle}` }
}

// ---------- 요청 ----------

interface InputMessage {
  role: 'user' | 'assistant' | 'developer'
  content: string
}

// 말투가 흐트러지기 쉬운 긴 대화. 사용자가 존댓말로 길고 딱딱하게 물어요
const HISTORY: InputMessage[] = [
  { role: 'user', content: '안녕하세요. 회사에서 쓸 보고서 목차를 정리하고 있는데 순서를 어떻게 잡으면 좋을까요?' },
  { role: 'assistant', content: '보고서는 결론을 먼저 쓰고 근거를 뒤에 두면 읽기 편해. 목차 보여줄래냥?' },
  { role: 'user', content: '배경, 현황, 문제점, 개선안, 기대 효과 순서입니다. 각 항목에 어떤 내용을 넣어야 하는지 자세히 설명해 주시겠습니까?' },
  { role: 'assistant', content: '개선안과 기대 효과를 맨 앞에 요약해 두자. 나머지는 그걸 뒷받침하는 순서로 두면 돼.' },
  { role: 'user', content: '감사합니다. 그러면 현황 항목에서 수치 자료는 어떤 형식으로 제시하는 것이 적절하겠습니까?' },
]

const apiKey = process.env.OPENAI_API_KEY

async function ask(card: CharacterCard, text: string, withReminder: boolean) {
  const input = [
    ...exampleMessages(card),
    ...HISTORY,
    { role: 'user', content: text },
    ...(withReminder ? [reminder(card)] : []),
  ]
  const response = await fetch('https://api.openai.com/v1/responses', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'Authorization': `Bearer ${apiKey}`,
    },
    body: JSON.stringify({
      model: 'gpt-6-luna',
      instructions: buildSystemPrompt(card, new Date()), // 저장하지 않고 요청할 때마다 조립해요
      input,
    }),
  })

  if (!response.ok) {
    const { error } = await response.json() as { error: { code?: string, message: string } }
    throw new Error(`요청에 실패했어요: ${response.status} ${error.code ?? ''} ${error.message}`)
  }

  const data = await response.json() as { output: { type: string, content?: { type: string, text?: string }[] }[] }
  const message = data.output.find(item => item.type === 'message')
  return message?.content?.find(part => part.type === 'output_text')?.text ?? ''
}

// 말투 규칙을 지켰는지 간단히 확인해요. 존댓말 어미가 있거나 문장이 너무 많으면 어긋난 거예요
function checkStyle(text: string) {
  const sentences = text.split(/[.!?]\s*/u).filter(s => s.trim()).length
  const polite = /(니다|세요|어요|아요|해요)[.!?\s]*/u.test(text)
  return { sentences, polite, ok: sentences <= 3 && !polite }
}

// ---------- 실행 ----------

async function main() {
  const args = process.argv.slice(2)
  const dry = args.includes('--dry')
  const withReminder = !args.includes('--no-reminder')
  const text = args.filter(arg => !arg.startsWith('--')).join(' ')
  if (!text) {
    console.error('사용법: node examples/ch06/character-prompt.ts [--dry] [--no-reminder] "메시지"')
    process.exit(1)
  }

  const errors = validate(LUNA)
  if (errors.length) {
    console.error(`설정을 확인해 주세요: ${errors.join(', ')}`)
    process.exit(1)
  }

  if (dry) {
    console.log(buildSystemPrompt(LUNA, new Date()))
    console.log('\n[예시 대화]')
    for (const message of exampleMessages(LUNA))
      console.log(`${message.role}: ${message.content}`)
    if (withReminder)
      console.log(`\n[기록 뒤 지시]\n${reminder(LUNA).content}`)
    return
  }
  if (!apiKey) {
    console.error('OPENAI_API_KEY를 먼저 설정해 주세요.')
    process.exit(1)
  }

  const answer = await ask(LUNA, text, withReminder)
  const style = checkStyle(answer)
  console.log(`[말투 지시 ${withReminder ? '있음' : '없음'}]`)
  console.log(`${LUNA.name}: ${answer}`)
  console.log(`[확인] 문장 ${style.sentences}개, 존댓말 ${style.polite ? '있음' : '없음'} → ${style.ok ? '지켰어요' : '어긋났어요'}`)
}

main().catch((error) => {
  console.error(error instanceof Error ? error.message : error)
  process.exit(1)
})
