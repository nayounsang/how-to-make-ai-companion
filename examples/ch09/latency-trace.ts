// 음성 대화 턴 하나가 지나가는 단계마다 시각을 남기고,
// 그 시각으로 TTFT, TTS TTFB, 응답 지연 같은 지표를 계산하는 예제예요.
// 실제 음성 인식, 모델, 음성 합성 대신 시간이 걸리는 가짜 함수를 써요.
// 결과가 매번 같도록 시간은 가상 clock로 흐르고, 흔들림은 고정된 난수로 만들어요.
//
// node examples/ch09/latency-trace.ts
//   개선 전이에요. 컨텍스트를 차례로 모으고, 프롬프트 캐시가 맞지 않고, 첫 문장을 통째로 합성해요.
// node examples/ch09/latency-trace.ts --improved
//   컨텍스트를 동시에 모으고, 프롬프트 앞부분을 고정해 캐시를 맞히고, 첫 조각을 짧게 잘라 스트리밍 합성해요.
// node examples/ch09/latency-trace.ts --svg waterfall.svg
//   턴 하나의 단계별 시간을 waterfall 그래프로 그려 SVG 파일로 저장해요. 다른 옵션과 함께 써요.

import { writeFileSync } from 'node:fs'

const IMPROVED = process.argv.includes('--improved')
const SVG_PATH = process.argv.includes('--svg') ? process.argv[process.argv.indexOf('--svg') + 1] : undefined
const TURNS = 40

// ---------- 가상 clock ----------

// sleep은 실제로 기다리지 않고, 가상 clock에 깨어날 시각을 걸어 둬요
let now = 0
const timers: { at: number, resolve: () => void }[] = []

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

// 고정된 씨앗으로 만든 난수라 실행할 때마다 같은 흔들림이 나와요
let seed = 7
function random() {
  seed = (seed + 0x6D2B79F5) | 0
  let t = Math.imul(seed ^ (seed >>> 15), 1 | seed)
  t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
  return ((t ^ (t >>> 14)) >>> 0) / 4294967296
}
const jitter = (ms: number, spread = 0.2) => ms * (1 - spread + random() * spread * 2)

// ---------- 시각 남기기 ----------

// 턴마다 시각을 모아요. 모든 시각은 monotonic clock 하나로 재요
interface TurnTrace {
  id: number
  marks: Partial<Record<MarkName, number>>
  tokens: number
  warmup: boolean // 앱을 켠 뒤 첫 요청이에요. 연결을 새로 맺어서 분포에서 빼요
}

type MarkName =
  | 'speech_end' // 사용자가 말을 멈춘 시각
  | 'endpoint' // 말이 끝났다고 판단한 시각
  | 'transcript' // 받아 적기가 확정된 시각
  | 'context_ready' // 기억, 캐릭터, 화면 정보를 모두 모은 시각
  | 'llm_request' // 모델에 요청을 보낸 시각
  | 'first_token' // 첫 토큰을 받은 시각
  | 'first_chunk' // 음성 합성에 보낼 첫 조각이 완성된 시각
  | 'tts_first_byte' // 첫 오디오 바이트를 받은 시각
  | 'first_audio' // 스피커에서 첫 소리가 난 시각
  | 'last_token' // 마지막 토큰을 받은 시각

// 같은 이름은 한 번만 남겨요. 첫 토큰, 첫 소리는 가장 먼저 온 시각만 필요해요
function mark(turn: TurnTrace, name: MarkName) {
  turn.marks[name] ??= now
}

// ---------- 가짜 단계 ----------

const CONTEXT_TOKENS = 9000 // 시스템 프롬프트, 캐릭터 설정, 기억, 대화 기록을 합친 길이
const CACHED_TOKENS = IMPROVED ? 8000 : 0 // 앞부분을 고정하면 매번 같은 앞부분이 캐시에 맞아요
const FIRST_CHUNK_TOKENS = IMPROVED ? 9 : 26 // 쉼표에서 자른 첫 조각과 첫 문장 전체
const ANSWER_TOKENS = 90

// 컨텍스트를 모으는 일 세 가지. 서로 기다릴 이유가 없어요
const memorySearch = () => sleep(jitter(260))
const loadCharacter = () => sleep(jitter(60))
const captureScreen = () => sleep(jitter(190))

async function prepareContext() {
  if (IMPROVED)
    await Promise.all([memorySearch(), loadCharacter(), captureScreen()])
  else {
    await memorySearch()
    await loadCharacter()
    await captureScreen()
  }
}

// 요청을 보내고 첫 토큰이 오기까지. 연결, 제공자 쪽 대기, 캐시에 없는 입력을 읽는 시간이 쌓여요
async function waitFirstToken(turn: TurnTrace) {
  if (turn.warmup)
    await sleep(jitter(380)) // 첫 요청은 연결을 새로 맺어요
  const queued = random() < 0.08 ? 1400 : 0 // 가끔 제공자 쪽에서 오래 기다려요
  const prefill = (CONTEXT_TOKENS - CACHED_TOKENS) * 0.06
  await sleep(jitter(300) + queued + prefill)
}

// 조각을 음성으로 바꿔 첫 바이트를 받기까지
async function synthesizeFirstByte(tokens: number) {
  if (IMPROVED)
    await sleep(jitter(160)) // 스트리밍 합성은 앞부분 오디오부터 보내요
  else
    await sleep(jitter(180 + tokens * 12)) // 조각 전체를 다 만든 뒤에 보내요
}

// ---------- 턴 하나 ----------

async function runTurn(turn: TurnTrace) {
  mark(turn, 'speech_end')
  await sleep(jitter(600, 0.05)) // 조용한 시간이 이만큼 이어져야 말이 끝났다고 봐요
  mark(turn, 'endpoint')
  await sleep(jitter(130)) // 스트리밍 인식이라 마지막 조각만 처리해요
  mark(turn, 'transcript')
  await prepareContext()
  mark(turn, 'context_ready')

  mark(turn, 'llm_request')
  await waitFirstToken(turn)
  mark(turn, 'first_token')

  // 토큰을 받는 동안 첫 조각이 차면 바로 합성을 시작해요. 생성은 멈추지 않아요
  let speaking: Promise<void> | undefined
  for (let i = 1; i <= ANSWER_TOKENS; i++) {
    if (i > 1)
      await sleep(jitter(24, 0.3)) // 토큰 사이 간격
    turn.tokens = i
    if (i === FIRST_CHUNK_TOKENS) {
      mark(turn, 'first_chunk')
      speaking = (async () => {
        await synthesizeFirstByte(FIRST_CHUNK_TOKENS)
        mark(turn, 'tts_first_byte')
        await sleep(jitter(35)) // 디코딩하고 재생 장치에 넘겨요
        mark(turn, 'first_audio')
      })()
    }
  }
  mark(turn, 'last_token')
  await speaking
}

// ---------- 지표 ----------

// 지표 하나는 두 시각의 차이예요. 어디서 어디까지인지 이름과 함께 정해 둬요
const stages: { name: string, from: MarkName, to: MarkName }[] = [
  { name: '발화 종료 판단', from: 'speech_end', to: 'endpoint' },
  { name: '받아 적기 확정', from: 'endpoint', to: 'transcript' },
  { name: '컨텍스트 모으기', from: 'transcript', to: 'context_ready' },
  { name: 'TTFT', from: 'llm_request', to: 'first_token' },
  { name: 'TTS 첫 조각 대기', from: 'first_token', to: 'first_chunk' },
  { name: 'TTS TTFB', from: 'first_chunk', to: 'tts_first_byte' },
  { name: '재생 시작', from: 'tts_first_byte', to: 'first_audio' },
]
const responseLatency = { name: '응답 지연', from: 'speech_end', to: 'first_audio' } as const

const span = (turn: TurnTrace, from: MarkName, to: MarkName) => turn.marks[to]! - turn.marks[from]!
const tpot = (turn: TurnTrace) => span(turn, 'first_token', 'last_token') / (turn.tokens - 1)

// 정렬한 값에서 p번째 백분위를 골라요(nearest-rank)
function percentile(values: number[], p: number) {
  const sorted = [...values].sort((a, b) => a - b)
  return sorted[Math.max(0, Math.ceil(sorted.length * p / 100) - 1)]
}
const mean = (values: number[]) => values.reduce((sum, value) => sum + value, 0) / values.length
// 한글은 터미널에서 두 칸을 차지해서, 칸 수를 세어 오른쪽을 채워요
const pad = (text: string, width: number) => text + ' '.repeat(Math.max(0, width - [...text].reduce((sum, char) => sum + (/[\u3131-\uD79D]/.test(char) ? 2 : 1), 0)))
const ms = (value: number) => `${Math.round(value)}ms`.padStart(7)

// 턴 하나의 단계별 시간을 글로 적어요. 그래프는 SVG로 따로 그려요
function printStages(turn: TurnTrace) {
  const origin = turn.marks.speech_end!
  console.log(`--- 턴${turn.id}의 단계별 시간`)
  console.log(`${pad('단계', 18)}  시작   걸린 시간`)
  for (const stage of stages)
    console.log(`${pad(stage.name, 18)}${ms(turn.marks[stage.from]! - origin)} ${ms(span(turn, stage.from, stage.to))}`)
  console.log(`${pad(responseLatency.name, 18)}${ms(0)} ${ms(span(turn, responseLatency.from, responseLatency.to))}`)
}

// ---------- 그래프 ----------

// 단계가 어느 쪽 시간인지에 따라 색을 나눠요
const stageColors: Record<string, string> = {
  '발화 종료 판단': '#64748b',
  '받아 적기 확정': '#64748b',
  '컨텍스트 모으기': '#3b82f6',
  'TTFT': '#f59e0b',
  'TTS 첫 조각 대기': '#f59e0b',
  'TTS TTFB': '#10b981',
  '재생 시작': '#10b981',
}
const legend = [
  { color: '#64748b', label: '음성 입력' },
  { color: '#3b82f6', label: '앱 안의 준비' },
  { color: '#f59e0b', label: '언어 모델' },
  { color: '#10b981', label: '음성 합성, 재생' },
]

const escapeXml = (text: string) => text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')

// 단계마다 시작 시각부터 끝 시각까지 가로 막대를 그려요. 막대가 오른쪽으로 밀려날수록 앞 단계를 기다린 거예요
function renderWaterfall(turn: TurnTrace, title: string) {
  const AXIS_MS = 4000 // 개선 전후를 같은 눈금으로 비교하려고 축 길이를 고정해요
  const left = 150
  const plotWidth = 560
  const rowHeight = 34
  const top = 70
  const x = (time: number) => left + time / AXIS_MS * plotWidth
  const origin = turn.marks.speech_end!
  const rows = [...stages, responseLatency]
  const plotBottom = top + rows.length * rowHeight
  const height = plotBottom + 50
  const width = left + plotWidth + 90

  const parts: string[] = []
  parts.push(`<rect width="${width}" height="${height}" fill="#ffffff"/>`)
  parts.push(`<text x="24" y="32" font-size="17" font-weight="700" fill="#0f172a">${escapeXml(title)}</text>`)
  legend.forEach((item, i) => {
    const lx = 24 + i * 140
    parts.push(`<rect x="${lx}" y="44" width="12" height="12" rx="2" fill="${item.color}"/>`)
    parts.push(`<text x="${lx + 18}" y="54" font-size="12" fill="#334155">${item.label}</text>`)
  })

  // 500ms마다 세로 눈금을 그려요
  for (let time = 0; time <= AXIS_MS; time += 500) {
    parts.push(`<line x1="${x(time)}" y1="${top - 6}" x2="${x(time)}" y2="${plotBottom}" stroke="#e2e8f0"/>`)
    parts.push(`<text x="${x(time)}" y="${plotBottom + 18}" font-size="11" fill="#64748b" text-anchor="middle">${time === 0 ? '0' : `${(time / 1000).toFixed(1)}초`}</text>`)
  }
  parts.push(`<text x="${left + plotWidth / 2}" y="${plotBottom + 38}" font-size="12" fill="#475569" text-anchor="middle">시간</text>`)

  rows.forEach((stage, i) => {
    const y = top + i * rowHeight
    const start = turn.marks[stage.from]! - origin
    const length = span(turn, stage.from, stage.to)
    const isTotal = stage === responseLatency
    const color = isTotal ? '#0f172a' : stageColors[stage.name]
    parts.push(`<text x="${left - 12}" y="${y + 20}" font-size="13" fill="#0f172a" text-anchor="end" font-weight="${isTotal ? 700 : 400}">${escapeXml(stage.name)}</text>`)
    parts.push(`<rect x="${x(start)}" y="${y + 7}" width="${Math.max(2, x(start + length) - x(start))}" height="${rowHeight - 14}" rx="3" fill="${color}"/>`)
    parts.push(`<text x="${x(start + length) + 6}" y="${y + 21}" font-size="12" fill="#334155" font-weight="${isTotal ? 700 : 400}">${Math.round(length)}ms</text>`)
  })

  return `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}" viewBox="0 0 ${width} ${height}" font-family="'Pretendard', 'Apple SD Gothic Neo', 'Noto Sans KR', 'Malgun Gothic', sans-serif">\n${parts.join('\n')}\n</svg>\n`
}

function printSummary(traces: TurnTrace[]) {
  const measured = traces.filter(turn => !turn.warmup) // 콜드 스타트는 분포에서 빼고 따로 봐요
  console.log(`\n--- ${measured.length}턴의 분포 (콜드 스타트 ${traces.length - measured.length}턴은 뺐어요)`)
  console.log(`${pad('지표', 18)}     p50     p95    평균`)
  for (const stage of [...stages, responseLatency]) {
    const values = measured.map(turn => span(turn, stage.from, stage.to))
    console.log(`${pad(stage.name, 18)} ${ms(percentile(values, 50))} ${ms(percentile(values, 95))} ${ms(mean(values))}`)
  }
  const tpots = measured.map(tpot)
  console.log(`${pad('TPOT', 18)} ${ms(percentile(tpots, 50))} ${ms(percentile(tpots, 95))} ${ms(mean(tpots))}`)

  const warm = traces.filter(turn => turn.warmup)
  for (const turn of warm)
    console.log(`콜드 스타트 턴${turn.id}: TTFT ${Math.round(span(turn, 'llm_request', 'first_token'))}ms, 응답 지연 ${Math.round(span(turn, 'speech_end', 'first_audio'))}ms`)
}

// ---------- 실행 ----------

async function main() {
  console.log(IMPROVED ? '개선 후\n' : '개선 전\n')
  const traces: TurnTrace[] = []
  for (let id = 1; id <= TURNS; id++) {
    const turn: TurnTrace = { id, marks: {}, tokens: 0, warmup: id === 1 }
    await runTurn(turn)
    traces.push(turn)
    await sleep(5000) // 사용자가 다음 말을 하기까지
  }
  printStages(traces[1])
  printSummary(traces)
  if (SVG_PATH) {
    writeFileSync(SVG_PATH, renderWaterfall(traces[1], IMPROVED ? '개선 후' : '개선 전'))
    console.log(`\n그래프를 ${SVG_PATH}에 저장했어요`)
  }
}

await runClock(main())
