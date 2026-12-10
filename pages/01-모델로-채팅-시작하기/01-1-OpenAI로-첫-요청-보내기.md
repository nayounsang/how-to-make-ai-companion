# 01-1. OpenAI로 첫 요청 보내기

간단한 예제로 메시지 하나를 보내 답변을 확인하는 것으로 시작해요. 이 장에서는 요청의 원본을 직접 보기 위해 SDK 없이 Node.js의 `fetch`만으로 OpenAI에 첫 요청을 보내요.

어느 주소로 무엇을 보내고 무엇이 돌아오는지 알고 나면, 챕터 1 3장과 챕터 1 4장에서 다른 클라우드 API나 로컬 모델 서버에 연결할 때 어디를 고쳐야 하는지 알 수 있어요.

예제 코드는 이 책의 [GitHub 저장소](https://github.com/nayounsang/how-to-make-ai-companion)의 `examples/ch01/first-request.ts`에 있어요.

## 학습 목표

- 메시지 하나를 보내고 답변을 출력해요.
- 응답에서 답변, 종료 이유, 토큰 수를 꺼내 읽어요.
- 요청이 실패했을 때 오류 응답을 읽어요.

## 준비하기

### API 키

> 여기서 만드는 키는 외부에 공유하면 안돼요.

[OpenAI 대시보드](https://platform.openai.com/api-keys)에서 API 키를 만들어요.
키는 권한, 요금 한도, 만료 시간을 설정할 수 있어요. 만료 시간은 최대한 짧게 설정해주세요.
키는 환경 변수로 설정해요. 명령어로 간단히 설정해볼게요.

#### macOS, Linux

```bash
export OPENAI_API_KEY="발급받은_API_키"
```

#### Windows powershell

setx로 설정하면 터미널을 다시 열어주세요.

```powershell
setx OPENAI_API_KEY "발급받은_API_키"
```

### 모델 이름

모델은 AI 모델 제공자(Provider)가 제공하는 모델을 사용 가능해요. 어떤 모델을 지원하는지 빠른 주기로 수정된다는 점을 주의해야해요.
OpenAI에서 제공하는 모델은 [이 곳](https://developers.openai.com/api/docs/models)에서 확인 가능해요.
예제로 간단한 작업을 수행하기 위해 가장 싼 `gpt-6-luna`를 사용할게요.

## 요청 형식

> 요청과 응답 모두 이 장에서 쓰는 필드만 적었고, 전체 목록은 OpenAI API 명세에 있어요.

이 형식에 맞춘 body를 통해 HTTP 요청을 해야해요.

```ts
interface ResponsesRequest {
  model: string
  input: InputMessage[]
  max_output_tokens?: number // 모델이 쓸 수 있는 최대 토큰 수
}

interface InputMessage {
  role: 'system' | 'user' | 'assistant' // 누가 한 말인지
  content: string
}
```

`input`은 대화를 이루는 메시지의 배열이에요. 지금은 하나의 원소만 사용해요. 왜 배열인지는 다음장에서 알 수 있어요.
각 메시지는 누가 말했는지를 뜻하는 `role`과 내용인 `content`를 가져요. 여기서 `role`은 다음과 같은 의미에요.

- `user`: 사용자가 한 말
- `assistant`: AI가 한 말
- `system`: AI에게 주는 지시

'assistant'는 다음 장에서, 'system'은 챕터 6에서 학습할 예정이에요.

## 요청 보내기

`안녕! 한 문장으로 자기소개를 해줄래?`라는 요청을 fetch로 보내요.

```ts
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
```

- 주소는 `https://api.openai.com/v1/responses`이고, 방식은 `POST`예요.
- 본문이 JSON이라 `Content-Type: application/json` 헤더를 붙여야 해요.
- API 키는 `Authorization` 헤더에 담아 보내요.

## 응답 형식

요청이 성공하면 이 형식의 JSON이 돌아와요.

### ModelResponse

```ts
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
```

### OutputItem: 모델이 만든 결과 하나

```ts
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
```

`output`에는 모델이 만든 결과가 담겨요. 답변은 `type`이 `'message'`인 항목에 있어요.
모델이 멈춘 이유는 `status`와 `incomplete_details.reason`으로 알 수 있고, 아래 값 중 하나예요.

| `status`     | `incomplete_details.reason` | 뜻                                                   |
| ------------ | --------------------------- | ---------------------------------------------------- |
| `completed`  | `null`                      | 모델이 말을 정상적으로 끝냈어요.                     |
| `incomplete` | `max_output_tokens`         | 요청에서 정한 최대 토큰 수에 닿아서 답변이 잘렸어요. |
| `incomplete` | `content_filter`            | 필터에 걸려 내용이 빠졌어요.                         |

OutputMessage는 모델이 쓴 메시지에요. `content`에는 답변이 `output_text` 항목으로 담겨요. 모델이 안전 또는 정책상의 이유로 답변을 거절하면 `refusal` 항목이, tool(챕터 4)을 호출하면 `output`에 `type`이 `'function_call'`인 항목이 담겨요.

> `refusal`의 조건은 안전상 공개되지 않아요. 주로 사회적 또는 기술적으로 위험한 주제의 대화를 할 때 발생해요.

### Usage: 토큰 사용량

```ts
interface Usage {
  input_tokens: number // 입력 토큰 수
  output_tokens: number // 출력 토큰 수
  total_tokens: number // 합계
}
```

토큰은 모델이 글을 나눠 세는 단위예요. 특정 설정의 스트리밍 응답과 같이 `usage`가 없는 응답도 있을 수 있어요.

## 응답 꺼내 쓰기

```ts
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
```

만약, 문제없다면 다음과 같은 메시지가 출력될 거에요.

```console
안녕하세요! 저는 궁금한 걸 물어보면 답해 주고 글쓰기도 도와주는 AI 어시스턴트예요.
---
종료 이유: completed
토큰: 입력 21 + 출력 38 = 59
```

## 오류 응답 형식

요청이 실패하면 OpenAI는 `error` 객체가 담긴 JSON을 돌려줘요.

```ts
interface ErrorResponse {
  error: {
    message: string // 사람이 읽는 오류 설명
    type: string
    param: string | null
    code: string | null
  }
}
```

`type`, `param`, `code`는 오류의 종류와 원인을 알려줘요. 요청이 실패했는지는 fetch의 `response.ok`로 확인해요.

```ts
if (!response.ok) {
  const { error }: ErrorResponse = await response.json()
  console.error(`요청에 실패했어요: ${response.status} ${error.message}`)
  process.exit(1)
}
```

만약 오류가 발생했다면 다음 메시지가 출력될 거에요. 잘못된 API key로 요청을 보낸 예제에요.

```console
요청에 실패했어요: 401 Incorrect API key provided: wrong-key. You can find your API key at https://platform.openai.com/account/api-keys.
```

## 실행하기

`examples/ch01/first-request.ts`를 실행해요. Node.js 26 version이 필요해요.

```bash
node examples/ch01/first-request.ts
```

## 또 다른 형식: Chat Completions

OpenAI에는 이 장에서 쓴 Responses API보다 먼저 나온 Chat Completions API도 있어요.
주소는 `https://api.openai.com/v1/chat/completions`이고, 같은 질문을 다음과 같이 보내요.

```ts
const request = {
  model: 'gpt-6-luna',
  messages: [
    { role: 'user', content: '안녕! 한 문장으로 자기소개를 해줄래?' },
  ],
}
```

요청 인터페이스는 다음과 같아요.

```ts
interface ChatCompletionsRequest {
  model: string
  messages: ChatMessage[] // Responses의 input에 해당해요
  max_completion_tokens?: number // 모델이 쓸 수 있는 최대 토큰 수
}

interface ChatMessage {
  role: 'system' | 'user' | 'assistant'
  content: string
}
```

응답 인터페이스는 다음과 같아요.

```ts
interface ChatCompletionsResponse {
  id: string // 응답 식별자
  object: 'chat.completion' // 어떤 종류의 객체인지, 지금은 값이 고정됨
  created: number // 응답이 만들어진 Unix Time
  model: string // 응답 생성시 사용한 모델
  choices: Choice[] // 모델이 만든 답변 목록, 보통 하나예요
  usage?: {
    prompt_tokens: number // 입력 토큰 수
    completion_tokens: number // 출력 토큰 수
    total_tokens: number // 합계
  }
}

interface Choice {
  index: number // 답변의 순서
  message: {
    role: 'assistant'
    content: string | null // 모델이 쓴 답변
    refusal: string | null // 모델이 답변을 거절한 이유
  }
  finish_reason: 'stop' | 'length' | 'content_filter' | 'tool_calls' // 모델이 멈춘 이유
}
```

정리하자면 요청 및 응답 형식은 이런 차이가 있어요.

| 종류 | Responses                   | Chat Completions                           |
| ------------ | ------------------------------------- | ------------------------------------------ |
| 대화         | `input`                               | `messages`                                 |
| 답변         | `output[]`의 `output_text`            | `choices[]의 message.content`               |
| 종료 이유    | `status`, `incomplete_details.reason` | `choices[]의 finish_reason`                 |
| 토큰 수      | `usage.input_tokens`, `output_tokens` | `usage.prompt_tokens`, `completion_tokens` |

Chat Completions는 OpenAI가 아닌 다른 모델 공급자도 많이 사용하는 형식이에요. 따라서 챕터 1 3장에서 다시 다룰 예정이에요.

### Chat Completions vs Response API

OpenAI 측에선 신규 프로젝트에서 Chat Completions보단 **Response API 형식을 권장**해요. 단, Chat Completions도 계속 지원할 계획이라 해요. 단순히 요청 & 응답 인터페이스 뿐만 아니라 많인 차이가 있어요.

#### Response

- `previous_response_id`로 대화 상태를 서버에 맡길 수 있어요. (다음 장에서 다룹니다.)
- OpenAI가 실행하는 도구를 바로 쓸 수 있어요. 도구 이름만 적으면 서버가 실행해요. Chat Completions에서는 함수 호출만 되고, 실행은 앱이 맡아요.
- 추론 모델과 잘 맞아요. 추론 모델이 생각한 내용(reasoning)을 다음 턴으로 넘길 수 있어서 여러 턴에 걸친 작업에서 성능과 비용에 이점이 있어요. Chat Completions는 턴마다 추론이 끊겨요.
- 응답을 항목 단위로 줘요. 메시지, 함수 호출, 추론, 도구 결과가 각각 다른 항목으로 담겨요.
- 스트리밍 이벤트에 이름이 붙어 있어요. (챕터 3에서 다룹니다.)

### Chat Completions

- `n`을 통해 답변 여러 개를 한 번에 받을 수 있어요.
- 다른 제공자와 서버가 가장 많이 따르는 형식이라 서비스가 여러 모델을 제공할 때 호환성이 좋아요.

## 정리

- 요청은 `ResponsesRequest` 형식으로 만들어요. 모델과 메시지가 필요해요. `ChatCompletions`이란 형식도 있어요.
- 응답은 메시지 뿐만 아니라 종료 사유, 사용량과 같은 다양한 정보를 알 수 있어요.
- 요청이 실패하면 `error` 객체에서 상태 코드와 메시지로 에러 정보를 알 수 있어요.

지금 예제는 요청을 보낼 때마다 새 대화가 시작돼요. 방금 나눈 이야기를 모델이 기억하지 못해요. 다음 장에서는 앞선 질문과 답을 `input`에 함께 담아서, 모델이 대화를 이어서 답하게 해요.
