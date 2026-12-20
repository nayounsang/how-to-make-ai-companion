// 모델 응답, 도구 실행, 음성 재생을 대화 턴 하나로 묶고,
// 새 입력과 늦게 도착한 결과를 한 곳에서 처리하는 예제예요.
// 실제 모델, 도구, 음성 합성, 스피커 대신 시간이 걸리는 가짜 함수를 써요.
//
// node examples/ch09/turn-manager.ts
//   턴 하나가 생성, 도구, 합성, 재생을 모두 가지고, 끝날 때 한 곳에서 기록을 확정해요.
// node examples/ch09/turn-manager.ts --no-turn-check
//   늦게 도착한 합성 결과가 아직 살아 있는 턴의 것인지 확인하지 않아요.
// node examples/ch09/turn-manager.ts --keep-dangling
//   멈춘 턴의 도구 호출에 결과를 채우지 않고 기록을 확정해요.

const NO_TURN_CHECK = process.argv.includes('--no-turn-check')
const KEEP_DANGLING = process.argv.includes('--keep-dangling')

// ---------- 시간과 출력 ----------

const startedAt = Date.now()
const elapsed = () => ((Date.now() - startedAt) / 1000).toFixed(1).padStart(4)
const log = (text: string) => console.log(`${elapsed()}초  ${text}`)

// signal이 오면 기다리기를 멈추고 AbortError를 던져요
function sleep(ms: number, signal?: AbortSignal) {
  return new Promise<void>((resolve, reject) => {
    if (signal?.aborted)
      return reject(signal.reason)
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort)
      resolve()
    }, ms)
    function onAbort() {
      clearTimeout(timer)
      reject(signal!.reason)
    }
    signal?.addEventListener('abort', onAbort, { once: true })
  })
}

// ---------- 대화 기록 ----------

interface ToolCall { id: string, name: string, input: Record<string, string> }

type ChatMessage =
  | { role: 'user', content: string, source?: 'notice' } // 알림으로 시작한 턴은 source를 적어요
  | { role: 'assistant', content: string, toolCalls?: ToolCall[], jobIds?: string[], interrupted?: true }
  | { role: 'tool', toolCallId: string, content: string }

const history: ChatMessage[] = []

// ---------- 턴과 독립된 작업 ----------

interface Job { id: string, summary: string, status: 'running' | 'succeeded' | 'failed' | 'canceled' }
const jobs = new Map<string, Job>()

// 작업은 턴의 신호가 아니라 자기 신호를 가져요. 턴이 끝나도 계속 돌아요
function trackJob(job: Job, durationMs: number) {
  const controller = new AbortController()
  void sleep(durationMs, controller.signal).then(() => {
    job.status = 'succeeded'
    log(`작업 ${job.id} 완료 → 턴을 만들지 않고 작업 기록만 고쳐요`)
  })
}

const statusLabels: Record<Job['status'], string> = { running: '진행 중', succeeded: '완료됨', failed: '실패함', canceled: '사용자가 멈춤' }

// 요청을 만들 때마다 답변에 붙은 작업의 지금 상태를 붙여요
function describeJobs(jobIds: string[] = []) {
  return jobIds.map(id => jobs.get(id)).filter(job => job !== undefined).map(job => `[작업 ${job.id}: ${statusLabels[job.status]}, "${job.summary}"]`).join('\n')
}

// ---------- 가짜 도구 ----------

const tools: Record<string, (input: Record<string, string>, signal: AbortSignal, context: { jobIds: string[] }) => Promise<string>> = {
  // 읽기만 하는 도구라 중간에 멈춰도 괜찮아요. 신호를 그대로 넘겨요
  async read_calendar({ day }, signal) {
    await sleep(day === '모레' ? 1500 : 400, signal) // 모레 일정은 느린 서버에서 읽어요
    return JSON.stringify(day === '모레' ? { day, events: [] } : { day, events: ['15:00 치과'] })
  },
  // 오래 걸리는 작업은 맡기고 바로 돌아와요
  async generate_image({ prompt }, _signal, context) {
    const job: Job = { id: 'img_1', summary: prompt, status: 'running' }
    jobs.set(job.id, job)
    context.jobIds.push(job.id)
    trackJob(job, 7000)
    return JSON.stringify({ jobId: job.id, status: 'started', note: '시작만 했어요. 끝났다고 말하지 마세요.' })
  },
}

// ---------- 가짜 모델 ----------

type ModelEvent = { type: 'text-delta', text: string } | { type: 'tool-calls', calls: ToolCall[] }

// 제공자는 도구 호출마다 결과가 짝지어 있어야 요청을 받아요
function validate(messages: ChatMessage[]) {
  for (const message of messages) {
    for (const call of message.role === 'assistant' ? message.toolCalls ?? [] : []) {
      if (!messages.some(item => item.role === 'tool' && item.toolCallId === call.id))
        throw new Error(`400 No tool output found for function call ${call.id}.`)
    }
  }
}

let callCount = 0

async function* streamModel(messages: ChatMessage[], signal: AbortSignal): AsyncGenerator<ModelEvent> {
  validate(messages)
  await sleep(300, signal) // 첫 조각까지 걸리는 시간
  const last = messages.at(-1)!
  const lastUser = messages.findLast(message => message.role === 'user')!

  let reply = ''
  if (lastUser.content.includes('그림도') && last.role === 'user') {
    yield { type: 'tool-calls', calls: [
      { id: `call_${++callCount}`, name: 'read_calendar', input: { day: '내일' } },
      { id: `call_${++callCount}`, name: 'generate_image', input: { prompt: 'calm sea at sunset, watercolor' } },
    ] }
    return
  }
  if (lastUser.content.includes('모레') && last.role === 'user') {
    yield { type: 'tool-calls', calls: [{ id: `call_${++callCount}`, name: 'read_calendar', input: { day: '모레' } }] }
    return
  }
  if (lastUser.content.includes('그림도'))
    reply = '내일은 오후 세 시에 치과 예약이 있어요. 늦지 않게 두 시 반에는 출발해요. 그림은 방금 그리기 시작했으니까 완성되면 아래에 붙여 드릴게요.'
  else if (lastUser.source === 'notice')
    reply = '빌드가 깨졌어요. 서버 코드 세 번째 줄에서 db 모듈을 못 찾는대요.'
  else if (lastUser.content.includes('그림 다 됐어'))
    reply = messages.some(message => message.role === 'assistant' && describeJobs(message.jobIds).includes('완료됨')) ? '응, 다 그렸어! 답변 아래에 붙여 뒀어.' : '아직 그리는 중이야.'

  for (let index = 0; index < reply.length; index += 4) {
    await sleep(40, signal)
    yield { type: 'text-delta', text: reply.slice(index, index + 4) }
  }
}

// ---------- 가짜 음성 합성과 재생 ----------

// signal을 받지 않는 SDK처럼, 요청을 보내면 결과가 끝까지 와요
async function synthesize(text: string) {
  await sleep(1200 + text.length * 40)
  return text // 예제에서는 소리 대신 글을 그대로 돌려줘요
}

const MS_PER_CHAR = 70 // 한 글자를 읽는 데 걸리는 시간

class Player {
  private queue: { turnId: number, text: string }[] = []
  private current: { turnId: number, text: string, startedAt: number, timer: NodeJS.Timeout, done: () => void } | undefined
  played = new Map<number, string>() // 턴마다 실제로 재생된 글

  enqueue(turnId: number, text: string) {
    this.queue.push({ turnId, text })
    if (!this.current)
      this.next()
  }

  private next() {
    const item = this.queue.shift()
    if (!item)
      return
    log(`재생 턴${item.turnId}: ${item.text}`)
    const done = () => {
      this.played.set(item.turnId, (this.played.get(item.turnId) ?? '') + item.text)
      this.current = undefined
      this.next()
    }
    this.current = { ...item, startedAt: Date.now(), timer: setTimeout(done, item.text.length * MS_PER_CHAR), done }
  }

  // 그 턴의 조각이 모두 재생될 때까지 기다려요
  async drained(turnId: number) {
    while (this.queue.some(item => item.turnId === turnId) || this.current?.turnId === turnId)
      await sleep(20)
  }

  // 그 턴의 조각만 버리고, 지금 나오는 소리가 그 턴의 것이면 재생 위치까지 남기고 멈춰요
  stop(turnId: number) {
    this.queue = this.queue.filter(item => item.turnId !== turnId)
    if (this.current?.turnId !== turnId)
      return
    const { text, startedAt, timer } = this.current
    clearTimeout(timer)
    const chars = Math.floor((Date.now() - startedAt) / MS_PER_CHAR)
    this.played.set(turnId, `${this.played.get(turnId) ?? ''}${text.slice(0, chars)}…`)
    log(`재생 멈춤 턴${turnId}`)
    this.current = undefined
    this.next()
  }
}

// ---------- 대화 턴 ----------

type TurnState = 'thinking' | 'tool' | 'speaking'

interface Turn {
  id: number
  source: 'user' | 'notice'
  state: TurnState
  controller: AbortController // 이 턴에 종속된 모든 작업이 같은 신호를 봐요
  start: number // 이 턴이 대화 기록에 쓰기 시작한 위치
  text: string // 모델이 쓴 글
  pendingCalls: ToolCall[] // 결과를 아직 받지 못한 도구 호출
  jobIds: string[] // 이 턴에서 맡긴 작업
  speaking: Promise<void>[] // 합성이 끝나기를 기다리는 조각
}

interface Notice { text: string, at: number }

const NOTICE_LIMIT_MS = 20_000 // 이보다 오래 기다린 알림은 버려요

class TurnManager {
  private current: Turn | undefined
  private nextId = 0
  private heldNotice: Notice | undefined
  readonly player = new Player()

  // 입력이 들어오는 곳은 여기 하나예요. 입력의 종류에 따라 지금 턴을 어떻게 할지 정해요
  input(event: { type: 'user', text: string } | { type: 'stop' } | { type: 'notice', text: string }) {
    if (event.type === 'notice') {
      if (this.current) {
        log(`알림 "${event.text}" → 턴${this.current.id}이 ${this.current.state} 중이라 보류해요`)
        this.heldNotice = { text: event.text, at: Date.now() }
        return
      }
      void this.run('notice', `[알림] ${event.text}`)
      return
    }
    if (this.current) // 사용자의 입력은 지금 턴보다 먼저예요
      this.cancel(this.current, event.type === 'stop' ? '정지' : '새 입력')
    if (event.type === 'user') {
      log(`사용자: ${event.text}`)
      void this.run('user', event.text)
    }
  }

  // 이 결과가 지금 살아 있는 턴의 것인지 확인해요
  private isLive(turn: Turn) {
    return NO_TURN_CHECK || (this.current === turn && !turn.controller.signal.aborted)
  }

  private async run(source: Turn['source'], text: string) {
    const turn: Turn = { id: ++this.nextId, source, state: 'thinking', controller: new AbortController(), start: history.length, text: '', pendingCalls: [], jobIds: [], speaking: [] }
    this.current = turn
    history.push(source === 'notice' ? { role: 'user', content: text, source } : { role: 'user', content: text })
    log(`턴${turn.id} 시작 (${source === 'notice' ? '알림' : '사용자'})`)

    try {
      for (let step = 0; step < 5; step++) {
        turn.state = 'thinking'
        const messages = history.map(message => message.role === 'assistant' && message.jobIds ? { ...message, content: [message.content, describeJobs(message.jobIds)].filter(Boolean).join('\n') } : message)
        let calls: ToolCall[] = []
        let sentence = ''
        for await (const event of streamModel(messages, turn.controller.signal)) {
          if (event.type === 'tool-calls') {
            calls = event.calls
            continue
          }
          turn.text += event.text
          sentence += event.text
          const end = sentence.search(/[.!?]/)
          if (end >= 0) { // 문장이 끝나면 바로 합성을 맡겨요
            this.speak(turn, sentence.slice(0, end + 1).trim())
            sentence = sentence.slice(end + 1)
          }
        }
        if (calls.length === 0)
          break

        // 도구 호출을 기록에 남기고, 결과를 받을 때마다 짝을 채워요
        turn.state = 'tool'
        history.push({ role: 'assistant', content: '', toolCalls: calls })
        turn.pendingCalls.push(...calls)
        log(`턴${turn.id} 도구 실행: ${calls.map(call => `${call.name}(${Object.values(call.input).join()})`).join(', ')}`)
        await Promise.all(calls.map(async (call) => {
          const result = await tools[call.name](call.input, turn.controller.signal, turn)
          history.push({ role: 'tool', toolCallId: call.id, content: result })
          turn.pendingCalls = turn.pendingCalls.filter(item => item !== call)
        }))
      }
      await Promise.all(turn.speaking)
      await this.player.drained(turn.id)
      this.close(turn, 'done')
    }
    catch (error) {
      if (turn.controller.signal.aborted)
        return // 취소예요. 정리는 cancel이 이미 했어요
      log(`턴${turn.id} 실패: ${(error as Error).message}`)
      this.close(turn, 'failed')
    }
  }

  private speak(turn: Turn, sentence: string) {
    turn.state = 'speaking'
    const order = turn.speaking.length
    const previous = turn.speaking.at(-1) ?? Promise.resolve()
    const audio = synthesize(sentence)
    turn.speaking.push((async () => {
      const result = await audio.catch(() => undefined)
      await previous // 합성이 먼저 끝나도 순서대로 재생해요
      if (result === undefined)
        return
      if (!this.isLive(turn)) {
        log(`늦게 온 합성 결과 버림: 턴${turn.id} #${order}`)
        return
      }
      this.player.enqueue(turn.id, result)
    })())
  }

  // 사용자가 끼어들거나 정지했을 때. 신호 하나로 생성, 도구, 합성, 재생을 멈춰요
  private cancel(turn: Turn, reason: string) {
    log(`턴${turn.id} 취소 (${reason}, ${turn.state} 중)`)
    turn.controller.abort(new Error(reason))
    this.player.stop(turn.id)
    this.close(turn, 'interrupted')
  }

  // 턴 종료 처리는 여기 하나예요. 기록을 확정하고, 보류한 알림을 처리해요
  private close(turn: Turn, outcome: 'done' | 'interrupted' | 'failed') {
    if (this.current !== turn)
      return // 이미 종료된 턴이에요
    this.current = undefined

    if (!KEEP_DANGLING) {
      // 결과를 받지 못한 도구 호출에 취소 결과를 채워 짝을 맞춰요
      for (const call of turn.pendingCalls)
        history.push({ role: 'tool', toolCallId: call.id, content: JSON.stringify({ status: 'canceled', note: '사용자가 멈춰서 결과를 받지 못했어요.' }) })
    }

    // 모델이 쓴 글 대신 사용자가 들은 글을 남겨요
    const heard = this.player.played.get(turn.id) ?? ''
    if (outcome === 'interrupted' && heard)
      history.push({ role: 'assistant', content: heard, interrupted: true, ...(turn.jobIds.length ? { jobIds: turn.jobIds } : {}) })
    else if (outcome === 'interrupted' && turn.jobIds.length)
      history.push({ role: 'assistant', content: '', interrupted: true, jobIds: turn.jobIds })
    else if (outcome === 'done')
      history.push({ role: 'assistant', content: turn.text, ...(turn.jobIds.length ? { jobIds: turn.jobIds } : {}) })
    log(`턴${turn.id} 종료: ${outcome}`)

    // 턴이 비었으니 보류한 알림을 꺼내요. 너무 오래됐으면 버려요
    const notice = this.heldNotice
    this.heldNotice = undefined
    if (notice && outcome !== 'interrupted') {
      if (Date.now() - notice.at > NOTICE_LIMIT_MS)
        log(`알림 "${notice.text}" → 너무 오래돼서 버려요`)
      else
        setTimeout(() => this.input({ type: 'notice', text: notice.text }), 0)
    }
    else if (notice) {
      this.heldNotice = notice // 사용자가 끼어든 거라면 다음 턴이 끝날 때까지 계속 보류해요
    }
  }
}

// ---------- 시나리오 ----------

const manager = new TurnManager()
const at = (seconds: number, action: () => void) => setTimeout(action, seconds * 1000)

at(0, () => manager.input({ type: 'user', text: '내일 일정 알려주고, 바다 그림도 하나 그려줘' }))
at(1.5, () => manager.input({ type: 'notice', text: '빌드 실패: Cannot find module ./db (server.ts:3)' }))
at(4.0, () => manager.input({ type: 'user', text: '아니, 모레 일정 말이야' }))
at(4.8, () => manager.input({ type: 'stop' }))
at(10, () => manager.input({ type: 'user', text: '그림 다 됐어?' }))
at(20, () => {
  console.log('\n--- 대화 기록')
  for (const message of history) {
    if (message.role === 'tool')
      console.log(`tool(${message.toolCallId}): ${message.content}`)
    else if (message.role === 'assistant')
      console.log(`assistant: ${message.content || '(도구 호출)'}${message.toolCalls ? ` ${message.toolCalls.map(call => call.id).join(', ')}` : ''}${message.jobIds ? ` [${message.jobIds.join()}]` : ''}${message.interrupted ? ' (끊김)' : ''}`)
    else
      console.log(`user: ${message.content}`)
  }
})
