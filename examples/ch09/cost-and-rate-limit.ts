// 음성 대화 앱이 쓰는 비용을 단계별로 모으고, 제공자의 요청 한도(rate limit)에 걸렸을 때
// 대화 요청과 백그라운드 작업이 한도를 어떻게 나눠 쓸지 비교하는 예제예요.
// 실제 제공자 대신 가짜 제공자를 쓰고, 가격과 한도는 설명을 위해 정한 가상 값이에요.
// 결과가 매번 같도록 시간은 가상 clock로 흐르고, 무작위 값은 고정된 난수로 만들어요.
//
// node examples/ch09/cost-and-rate-limit.ts cost
//   하루 대화 60턴의 비용을 단계별로 모아요. 메시지 순서 두 가지(바뀌는 정보를 앞에 / 뒤에)를 비교해요.
// node examples/ch09/cost-and-rate-limit.ts limit
//   대화 중에 백그라운드 요약 작업이 한꺼번에 몰릴 때, 키 하나로 모든 요청을 순서 없이 보내는 방식과 앱이 한도를 나눠 쓰는 방식을 비교해요.

const MODE = process.argv[2] ?? 'cost'

// ---------- 가상 clock ----------

let now = 0
const timers: { at: number, resolve: () => void }[] = []

// 실제로 기다리지 않고, 가상 clock에 깨어날 시각을 걸어 둬요
function sleep(ms: number) {
  return new Promise<void>(resolve => timers.push({ at: now + Math.max(0, ms), resolve }))
}

// 걸려 있는 타이머 중 가장 이른 것부터 clock을 옮기며 깨워요
async function runClock(main: Promise<unknown>) {
  let done = false
  void main.finally(() => { done = true })
  while (true) {
    await new Promise(resolve => setImmediate(resolve)) // 깨어난 코드가 다음 sleep을 걸 때까지 기다려요
    if (done)
      return main
    timers.sort((a, b) => a.at - b.at)
    const next = timers.shift()
    if (!next)
      throw new Error('기다리는 타이머가 없어요')
    now = next.at
    next.resolve()
  }
}

// 고정된 씨앗으로 만든 난수라 실행할 때마다 같은 무작위 값이 나와요
let seed = 11
function random() {
  seed = (seed + 0x6D2B79F5) | 0
  let t = Math.imul(seed ^ (seed >>> 15), 1 | seed)
  t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
  return ((t ^ (t >>> 14)) >>> 0) / 4294967296
}
const between = (min: number, max: number) => Math.round(min + random() * (max - min))

// ---------- 가격표 (가상 값) ----------

// 모델 토큰 가격은 100만 토큰당 달러예요. 캐시에서 읽은 입력은 일반 입력의 10%로 정했어요
const PRICE = {
  input: 2.0,
  cachedInput: 0.2,
  output: 8.0,
  embedding: 0.02, // 100만 토큰당
  ttsPerMillionChars: 15, // 음성 합성은 글자 수로 받아요
  sttPerMinute: 0.006, // 음성 인식은 오디오 길이로 받아요
}

// 단계마다 쓴 양을 모아요. 단위가 달라서(토큰, 글자, 초) 단계마다 따로 적어요
type Stage = '대화 답변' | '기억 요약' | '기억 임베딩' | '음성 합성' | '음성 인식'

interface Usage {
  stage: Stage
  turnId: number // 어느 턴 때문에 쓴 비용인지. 백그라운드 작업도 계기가 된 턴을 적어요
  inputTokens?: number
  cachedInputTokens?: number // inputTokens 가운데 캐시에서 읽은 토큰이에요
  outputTokens?: number
  chars?: number
  audioSeconds?: number
}

// 쓴 양을 가격표로 달러로 바꿔요
function priceOf(u: Usage) {
  const uncached = (u.inputTokens ?? 0) - (u.cachedInputTokens ?? 0)
  if (u.stage === '기억 임베딩')
    return (u.inputTokens ?? 0) * PRICE.embedding / 1e6
  if (u.stage === '음성 합성')
    return (u.chars ?? 0) * PRICE.ttsPerMillionChars / 1e6
  if (u.stage === '음성 인식')
    return (u.audioSeconds ?? 0) / 60 * PRICE.sttPerMinute
  return (uncached * PRICE.input + (u.cachedInputTokens ?? 0) * PRICE.cachedInput + (u.outputTokens ?? 0) * PRICE.output) / 1e6
}

// ---------- 1. 비용 모으기 ----------

const SYSTEM_TOKENS = 2_500 // 시스템 프롬프트와 도구 설명
const CHARACTER_TOKENS = 900 // 캐릭터 설정
const CACHE_MIN_TOKENS = 1_024 // 이보다 짧은 앞부분은 캐시하지 않아요
const CACHE_TTL_MS = 5 * 60_000 // 마지막으로 쓴 뒤 5분이 지나면 캐시가 사라져요
const HISTORY_LIMIT = 4_000 // 대화 기록이 이보다 길어지면 요약으로 바꿔요
const SUMMARY_TOKENS = 400

function runCostDay(order: 'volatile-first' | 'stable-first') {
  seed = 11
  const usages: Usage[] = []
  let clock = 0
  let lastRequestAt = -Infinity
  let history = 0 // 지금까지 쌓인 대화 기록 토큰
  let cachedPrefix = 0 // 지난 요청에서 캐시에 남긴 앞부분의 길이

  for (let turnId = 1; turnId <= 60; turnId++) {
    // 턴 사이 간격. 30번째 턴 앞에서는 12분 쉬어요
    clock += turnId === 30 ? 12 * 60_000 : between(20_000, 90_000)

    const memory = between(300, 700) // 이번 턴에 검색한 기억
    const timeNote = 20 // 지금 시각, 화면 상태처럼 매번 바뀌는 정보
    const userTokens = between(20, 60)
    const outputTokens = between(80, 200)
    const input = SYSTEM_TOKENS + CHARACTER_TOKENS + history + memory + timeNote + userTokens

    // 앞 요청과 앞부분이 같은 만큼만 캐시에서 읽어요
    let cached = 0
    const cacheAlive = clock - lastRequestAt < CACHE_TTL_MS
    if (order === 'stable-first' && cacheAlive && cachedPrefix >= CACHE_MIN_TOKENS)
      cached = cachedPrefix
    // 바뀌는 정보가 맨 앞에 있으면 첫 토큰부터 달라서 캐시할 앞부분이 없어요
    cachedPrefix = order === 'stable-first' ? SYSTEM_TOKENS + CHARACTER_TOKENS + history : 0

    usages.push({ stage: '음성 인식', turnId, audioSeconds: between(2, 7) })
    usages.push({ stage: '기억 임베딩', turnId, inputTokens: userTokens }) // 기억을 검색하려고 입력을 임베딩해요
    usages.push({ stage: '대화 답변', turnId, inputTokens: input, cachedInputTokens: cached, outputTokens })
    usages.push({ stage: '음성 합성', turnId, chars: Math.round(outputTokens * 1.3) })
    usages.push({ stage: '기억 임베딩', turnId, inputTokens: userTokens + outputTokens }) // 이번 턴을 기억으로 저장해요
    lastRequestAt = clock

    history += userTokens + outputTokens
    if (history > HISTORY_LIMIT) {
      // 대화 기록을 요약으로 바꿔요. 요약 요청도 비용이에요
      usages.push({ stage: '기억 요약', turnId, inputTokens: history + 300, outputTokens: SUMMARY_TOKENS })
      history = SUMMARY_TOKENS
      // 기록이 바뀌었으니 캐시는 시스템 프롬프트와 캐릭터 설정까지만 맞아요
      cachedPrefix = Math.min(cachedPrefix, SYSTEM_TOKENS + CHARACTER_TOKENS)
    }
  }
  return usages
}

const usd = (n: number) => `$${n.toFixed(4)}`

function printCost() {
  const volatile = runCostDay('volatile-first')
  const stable = runCostDay('stable-first')
  const stages: Stage[] = ['대화 답변', '기억 요약', '기억 임베딩', '음성 합성', '음성 인식']
  const sum = (us: Usage[], s?: Stage) => us.filter(u => !s || u.stage === s).reduce((a, u) => a + priceOf(u), 0)

  console.log('단계별 하루 비용 (60턴)')
  console.log('| 단계 | 쓴 양 | 바뀌는 정보를 앞에 | 바뀌는 정보를 뒤에 |')
  console.log('| --- | --- | --- | --- |')
  for (const s of stages) {
    const us = stable.filter(u => u.stage === s)
    const amount = s === '음성 합성'
      ? `${us.reduce((a, u) => a + (u.chars ?? 0), 0).toLocaleString()}자`
      : s === '음성 인식'
        ? `${us.reduce((a, u) => a + (u.audioSeconds ?? 0), 0)}초`
        : `입력 ${us.reduce((a, u) => a + (u.inputTokens ?? 0), 0).toLocaleString()} / 출력 ${us.reduce((a, u) => a + (u.outputTokens ?? 0), 0).toLocaleString()}토큰`
    console.log(`| ${s} | ${amount} | ${usd(sum(volatile, s))} | ${usd(sum(stable, s))} |`)
  }
  console.log(`| 합계 | | ${usd(sum(volatile))} | ${usd(sum(stable))} |`)

  const answers = stable.filter(u => u.stage === '대화 답변')
  const input = answers.reduce((a, u) => a + u.inputTokens!, 0)
  const cached = answers.reduce((a, u) => a + u.cachedInputTokens!, 0)
  console.log(`\n대화 답변 입력 중 캐시에서 읽은 비율: ${(cached / input * 100).toFixed(0)}%`)
  const misses = answers.filter(u => u.cachedInputTokens === 0).map(u => u.turnId)
  const summarized = new Set(stable.filter(u => u.stage === '기억 요약').map(u => u.turnId + 1))
  const partial = answers.filter(u => summarized.has(u.turnId)).map(u => u.turnId)
  console.log(`캐시를 전혀 못 쓴 턴: ${misses.join(', ')}`)
  console.log(`요약 직후라 시스템 프롬프트와 캐릭터 설정만 캐시에서 읽은 턴: ${partial.join(', ')}`)

  // 비용이 큰 턴. 요약이 붙은 턴이 튀어요
  const perTurn = new Map<number, number>()
  for (const u of stable) perTurn.set(u.turnId, (perTurn.get(u.turnId) ?? 0) + priceOf(u))
  const values = [...perTurn.values()].sort((a, b) => a - b)
  console.log(`\n턴당 비용 p50 ${usd(values[Math.floor(values.length * 0.5)])}, 최대 ${usd(values.at(-1)!)}`)
  console.log(`사용자 한 명이 하루 60턴씩 30일 쓰면: 약 $${(sum(stable) * 30).toFixed(2)}`)
}

// ---------- 2. 요청 한도 나눠 쓰기 ----------

// 가짜 제공자. 1분 동안 받은 요청 수(RPM)와 토큰 수(TPM)가 한도를 넘으면 429로 거절해요
const LIMIT = { rpm: 30, tpm: 60_000 }
const WINDOW_MS = 60_000

interface Sent { at: number, tokens: number }
const providerLog: Sent[] = []

function providerUsage(at: number) {
  const inWindow = providerLog.filter(s => at - s.at < WINDOW_MS)
  return { requests: inWindow.length, tokens: inWindow.reduce((a, s) => a + s.tokens, 0), inWindow }
}

// 요청을 받거나, 한도가 언제 풀리는지(Retry-After)와 함께 거절해요
function providerAccept(tokens: number): { ok: true } | { ok: false, retryAfterMs: number } {
  const { requests, tokens: used, inWindow } = providerUsage(now)
  if (requests + 1 <= LIMIT.rpm && used + tokens <= LIMIT.tpm) {
    providerLog.push({ at: now, tokens })
    return { ok: true }
  }
  // 가장 오래된 요청부터 창 밖으로 빠지며 자리가 나요. 자리가 날 때까지의 시간을 초 단위로 알려줘요
  let freed = 0
  for (const s of inWindow) {
    freed += s.tokens
    if (used - freed + tokens <= LIMIT.tpm && requests - 1 < LIMIT.rpm)
      return { ok: false, retryAfterMs: Math.ceil((s.at + WINDOW_MS - now) / 1000) * 1000 }
  }
  return { ok: false, retryAfterMs: WINDOW_MS }
}

type Kind = 'chat' | 'background'
interface Job { kind: Kind, id: number, tokens: number, createdAt: number }
interface Result { job: Job, waitedMs: number, rejected: number, failed: boolean, doneAt: number }

// 앱이 직접 한도를 세는 장부. 보낸 요청을 기록해 남은 한도를 계산해요
// 실제 앱에서는 응답 헤더(x-ratelimit-remaining-tokens 같은 값)로 이 장부의 남은 한도를 바꿔요
const ledger: Sent[] = []
function ledgerRemaining() {
  const inWindow = ledger.filter(s => now - s.at < WINDOW_MS)
  return { requests: LIMIT.rpm - inWindow.length, tokens: LIMIT.tpm - inWindow.reduce((a, s) => a + s.tokens, 0) }
}
// 대화 요청을 위해 남겨 두는 몫. 백그라운드 작업은 이 몫을 건드리지 못해요
const CHAT_RESERVE = { requests: 6, tokens: 20_000 }
const BACKGROUND_CONCURRENCY = 2

let backgroundRunning = 0

async function send(job: Job, strategy: 'naive' | 'shared'): Promise<Result> {
  const maxAttempts = job.kind === 'chat' ? 3 : 6
  let rejected = 0

  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    if (strategy === 'shared') {
      // 보내기 전에 장부를 보고, 한도가 모자라면 앱 안에서 기다려요
      while (true) {
        const left = ledgerRemaining()
        const reserve = job.kind === 'background' ? CHAT_RESERVE : { requests: 0, tokens: 0 }
        const slot = job.kind === 'chat' || backgroundRunning < BACKGROUND_CONCURRENCY
        if (slot && left.requests - 1 >= reserve.requests && left.tokens - job.tokens >= reserve.tokens)
          break
        await sleep(job.kind === 'chat' ? 250 : 1_000)
      }
      ledger.push({ at: now, tokens: job.tokens })
    }

    if (job.kind === 'background')
      backgroundRunning++
    const answer = providerAccept(job.tokens)
    if (answer.ok) {
      await sleep(job.kind === 'chat' ? 1_500 : 6_000) // 답을 다 받을 때까지
      if (job.kind === 'background')
        backgroundRunning--
      return { job, waitedMs: 0, rejected, failed: false, doneAt: now }
    }
    if (job.kind === 'background')
      backgroundRunning--

    rejected++
    if (strategy === 'shared') {
      ledger.pop() // 거절된 요청은 한도를 쓰지 않았어요
      // Retry-After에 무작위 시간(jitter)을 더해, 기다린 요청들이 한꺼번에 깨지 않게 해요
      await sleep(answer.retryAfterMs + between(0, 1_000))
    }
    else {
      // 모두가 같은 Retry-After를 따라 같은 순간에 다시 보내요
      await sleep(answer.retryAfterMs)
    }
  }
  return { job, waitedMs: 0, rejected, failed: true, doneAt: now }
}

async function runLimitScenario(strategy: 'naive' | 'shared') {
  seed = 11
  now = 0
  providerLog.length = 0
  ledger.length = 0
  backgroundRunning = 0
  const tasks: Promise<Result>[] = []

  // 대화: 10분 동안 20초쯤마다 턴이 와요. 요청 하나가 입력과 출력 상한을 합쳐 약 7천 토큰이에요
  const chat = (async () => {
    for (let id = 1; id <= 30; id++) {
      const job: Job = { kind: 'chat', id, tokens: between(6_500, 7_500), createdAt: now }
      tasks.push(send(job, strategy).then(r => ({ ...r, waitedMs: r.doneAt - job.createdAt - 1_500 })))
      await sleep(between(15_000, 25_000))
    }
  })()

  // 백그라운드: 1분이 지났을 때 지난 대화 12개를 한꺼번에 요약해요. 요청 하나가 약 9천 토큰이에요
  const background = (async () => {
    await sleep(60_000)
    for (let id = 1; id <= 12; id++) {
      const job: Job = { kind: 'background', id, tokens: between(8_500, 9_500), createdAt: now }
      tasks.push(send(job, strategy).then(r => ({ ...r, waitedMs: r.doneAt - job.createdAt - 6_000 })))
    }
  })()

  await Promise.all([chat, background])
  return Promise.all(tasks)
}

function p(values: number[], q: number) {
  const sorted = [...values].sort((a, b) => a - b)
  return sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * q))] ?? 0
}

async function printLimit() {
  console.log(`가짜 제공자 한도: 1분에 요청 ${LIMIT.rpm}개, 토큰 ${LIMIT.tpm.toLocaleString()}개`)
  console.log('| 방식 | 429를 받은 대화 턴 | 실패한 대화 턴 | 한도 대기로 늦어진 시간 p50 | p95 | 백그라운드 429 | 백그라운드 모두 끝난 시각 |')
  console.log('| --- | --- | --- | --- | --- | --- | --- |')
  for (const strategy of ['naive', 'shared'] as const) {
    const results = await runClock(runLimitScenario(strategy)) as Result[]
    const chat = results.filter(r => r.job.kind === 'chat')
    const bg = results.filter(r => r.job.kind === 'background')
    const waits = chat.filter(r => !r.failed).map(r => r.waitedMs)
    const label = strategy === 'naive' ? '키 하나로 모든 요청 보내기' : '앱이 한도 나눠 쓰기'
    console.log(`| ${label} | ${chat.filter(r => r.rejected > 0).length}/${chat.length} | ${chat.filter(r => r.failed).length} | ${(p(waits, 0.5) / 1000).toFixed(1)}초 | ${(p(waits, 0.95) / 1000).toFixed(1)}초 | ${bg.reduce((a, r) => a + r.rejected, 0)}회 | ${(Math.max(...bg.map(r => r.doneAt)) / 1000).toFixed(0)}초 |`)
  }
}

if (MODE === 'limit')
  await printLimit()
else
  printCost()
