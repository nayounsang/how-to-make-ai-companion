// 요청 형식. 이 장에서 쓰는 필드만 적었어요.
interface ResponsesRequest {
  model: string
  input: InputMessage[]
  max_output_tokens?: number // 모델이 쓸 수 있는 최대 토큰 수
}

interface InputMessage {
  role: 'system' | 'user' | 'assistant' // 누가 한 말인지
  content: string
}

// 응답 형식. 이 장에서 쓰는 필드만 적었어요.
interface ModelResponse {
  id: string // 응답 식별자
  object: 'response' // 어떤 종류의 객체인지, 지금은 값이 고정됨
  created_at: number // 응답이 만들어진 Unix Time
  model: string // 응답 생성시 사용한 모델
  status: 'completed' | 'incomplete' | 'failed' | 'in_progress' | 'cancelled' | 'queued' // 응답의 상태
  incomplete_details?: { reason: 'max_output_tokens' | 'content_filter' | 'max_messages' | 'steered' } | null // 응답이 끝까지 만들어지지 못한 이유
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
  output_tokens: number // 출력 토큰 수
  total_tokens: number // 합계
}

// 오류 응답 형식
interface ErrorResponse {
  error: {
    message: string // 사람이 읽는 오류 설명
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

const request: ResponsesRequest = {
  model: 'gpt-6-luna',
  input: [
    { role: 'user', content: '안녕! 한 문장으로 자기소개를 해줄래?' },
  ],
}

const response = await fetch('https://api.openai.com/v1/responses', {
  method: 'POST',
  headers: {
    'Content-Type': 'application/json',
    'Authorization': `Bearer ${apiKey}`,
  },
  body: JSON.stringify(request),
})

if (!response.ok) {
  const { error }: ErrorResponse = await response.json()
  console.error(`요청에 실패했어요: ${response.status} ${error.message}`)
  process.exit(1)
}

const data: ModelResponse = await response.json()
const message = data.output.find((item): item is OutputMessage => item.type === 'message') // 답변이 담긴 메시지 항목
const text = message?.content.find((part): part is OutputText => part.type === 'output_text')?.text

console.log(text)
console.log('---')
console.log('종료 이유:', data.incomplete_details?.reason ?? data.status)

if (data.usage) {
  const { input_tokens, output_tokens, total_tokens } = data.usage
  console.log(`토큰: 입력 ${input_tokens} + 출력 ${output_tokens} = ${total_tokens}`)
}
