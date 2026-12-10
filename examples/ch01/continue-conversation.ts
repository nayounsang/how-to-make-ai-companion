// 요청과 응답 형식은 01-1과 같아요. 이 장에서 쓰는 필드만 적었어요.
interface ResponsesRequest {
  model: string
  input: InputMessage[]
}

interface InputMessage {
  role: 'system' | 'user' | 'assistant' // 누가 한 말인지
  content: string
}

interface ModelResponse {
  output: OutputItem[] // 모델이 만든 결과 목록
  usage?: Usage | null // 이번 요청에서 사용한 토큰 사용량
}

interface OutputItem {
  type: string // 결과의 종류, 답변이면 'message'
}

interface OutputMessage extends OutputItem {
  type: 'message'
  role: 'assistant' // 모델이 생성한 메시지이므로 assistant
  content: (OutputText | Refusal)[] // 모델이 쓴 답변 또는 거절
}

interface OutputText {
  type: 'output_text'
  text: string // 모델이 쓴 답변
}

interface Refusal {
  type: 'refusal'
  refusal: string // 모델이 답변을 거절한 이유
}

interface Usage {
  input_tokens: number // 입력 토큰 수
}

interface ErrorResponse {
  error: {
    message: string // 사람이 읽는 오류 설명
  }
}

const apiKey = process.env.OPENAI_API_KEY

if (!apiKey) {
  console.error('OPENAI_API_KEY를 먼저 설정해 주세요.')
  process.exit(1)
}

// 01-1의 요청 보내기, 오류 확인, 응답 꺼내 쓰기를 함수 하나로 묶었어요.
async function ask(input: InputMessage[]): Promise<{ text: string, inputTokens: number | undefined }> {
  // 요청 보내기
  const request: ResponsesRequest = {
    model: 'gpt-6-luna',
    input,
  }

  const response = await fetch('https://api.openai.com/v1/responses', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'Authorization': `Bearer ${apiKey}`,
    },
    body: JSON.stringify(request),
  })

  // 오류 확인
  if (!response.ok) {
    const { error }: ErrorResponse = await response.json()
    console.error(`요청에 실패했어요: ${response.status} ${error.message}`)
    process.exit(1)
  }

  // 응답 꺼내 쓰기
  const data: ModelResponse = await response.json()
  const message = data.output.find((item): item is OutputMessage => item.type === 'message') // 답변이 담긴 메시지 항목
  const text = message?.content.find((part): part is OutputText => part.type === 'output_text')?.text

  if (text === undefined) {
    console.error('답변을 받지 못했어요.')
    process.exit(1)
  }

  return { text, inputTokens: data.usage?.input_tokens }
}

const question1: InputMessage = { role: 'user', content: '내가 제일 좋아하는 색은 파란색이야. 기억해줘!' }
const question2: InputMessage = { role: 'user', content: '내가 제일 좋아하는 색이 뭐라고 했지?' }

// 1. 첫 질문을 보내요.
const answer1 = await ask([question1])
console.log('[1] 첫 질문')
console.log(answer1.text)

// 2. 대화 기록 없이 두 번째 질문만 보내요.
const answer2 = await ask([question2])
console.log('\n[2] 두 번째 질문만 보내면')
console.log(answer2.text)

// 3. 앞선 질문과 답을 함께 보내요. 가장 오래된 말부터, 마지막은 지금 하는 질문이에요.
const history: InputMessage[] = [
  question1,
  { role: 'assistant', content: answer1.text },
  question2,
]
const withHistory = await ask(history)
console.log('\n[3] 대화 기록과 함께 보내면')
console.log(withHistory.text)

console.log('\n---')
console.log(`입력 토큰: [1] ${answer1.inputTokens} / [2] ${answer2.inputTokens} / [3] ${withHistory.inputTokens}`)
