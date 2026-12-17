// 실제로 재생되는 소리의 크기를 읽어 캐릭터의 입 벌림 값을 만드는 예제예요.
// 스피커와 캐릭터 모델 대신, 가짜 음성 파형을 만들고 frame마다 입 벌림 값을 막대로 찍어요.
// 시간은 실제로 흐르지 않고 frame 하나(16ms)씩 계산해요.
//
// node examples/ch07/lip-sync.ts             부드럽게 움직이고, 재생이 멈추면 입을 닫아요
// node examples/ch07/lip-sync.ts --raw       소리 크기를 그대로 입 벌림 값으로 써요
// node examples/ch07/lip-sync.ts --no-close  재생이 멈춰도 입 벌림 값을 갱신하지 않아요

// ---------- 시나리오 ----------

const SAMPLE_RATE = 16000 // 1초에 담긴 소리 샘플 수
const FRAME_MS = 16 // frame 하나의 시간(약 60fps)
const PRINT_EVERY = 4 // 4 frame마다 한 줄씩 찍어요
const INTERRUPT_AT_MS = 1100 // 사용자가 끼어드는 시각
const FADE_MS = 100 // 끼어들면 이 시간 동안 소리를 줄이고 멈춰요
const END_AT_MS = 1600 // 이 시각까지 찍어요

// 음절마다 [소리 길이(ms), 크기]. 크기가 0이면 쉬는 구간이에요
// "안녕하세요, 오늘은…"을 읽는 소리를 흉내 내요
const SYLLABLES: [number, number][] = [
  [160, 0.5], [140, 0.35], [150, 0.45], [130, 0.3], [180, 0.4], // 안 녕 하 세 요
  [120, 0], // 쉼표에서 잠깐 쉬어요
  [150, 0.5], [140, 0.3], [160, 0.45], [200, 0.4], // 오 늘 은 …
]

// ---------- 가짜 음성 파형 ----------

// 음절마다 소리가 커졌다 작아지는 200Hz 파형을 만들어요. 작은 잡음도 섞어요
function createSpeech(): Float32Array {
  const totalMs = SYLLABLES.reduce((sum, [ms]) => sum + ms, 0)
  const samples = new Float32Array(Math.round(totalMs * SAMPLE_RATE / 1000))
  let offset = 0
  let seed = 7
  const noise = () => ((seed = (seed * 16807) % 2147483647) / 2147483647 - 0.5) * 0.02

  for (const [ms, level] of SYLLABLES) {
    const length = Math.round(ms * SAMPLE_RATE / 1000)
    for (let i = 0; i < length; i++) {
      const envelope = Math.sin(Math.PI * i / length) // 음절 가운데에서 가장 커요
      const wave = Math.sin(2 * Math.PI * 200 * (offset + i) / SAMPLE_RATE)
      samples[offset + i] = level * envelope * wave + noise()
    }
    offset += length
  }
  return samples
}

// ---------- 재생 ----------

// 재생 중인 소리에서 지금 frame 동안 나온 샘플을 돌려줘요. 멈춘 뒤에는 undefined예요
function createPlayback(samples: Float32Array) {
  const stopAt = INTERRUPT_AT_MS + FADE_MS
  return {
    // 1. 지금 시각에 스피커로 나가는 샘플을 읽어요. 끼어든 뒤에는 음량을 줄여요
    read(timeMs: number): Float32Array | undefined {
      if (timeMs >= stopAt)
        return undefined
      const from = Math.round(timeMs * SAMPLE_RATE / 1000)
      const frame = samples.slice(from, from + Math.round(FRAME_MS * SAMPLE_RATE / 1000))
      if (frame.length === 0)
        return undefined
      if (timeMs >= INTERRUPT_AT_MS) {
        const gain = 1 - (timeMs - INTERRUPT_AT_MS) / FADE_MS
        for (let i = 0; i < frame.length; i++)
          frame[i] *= gain
      }
      return frame
    },
  }
}

// ---------- 소리 크기를 입 벌림 값으로 바꾸기 ----------

const NOISE_FLOOR = 0.03 // 이보다 작은 소리는 입을 움직이지 않아요
const FULL_VOLUME = 0.3 // 이 크기부터 입을 가장 크게 벌려요
const MAX_OPEN = 0.8 // 입을 끝까지 벌리면 어색해서 상한을 둬요
const OPEN_SPEED = 30 // 입을 벌릴 때의 속도. 클수록 t가 커져요
const CLOSE_SPEED = 15 // 입을 닫을 때의 속도. 벌릴 때보다 작게 둬서 천천히 닫아요

// 2. 샘플의 크기(RMS)를 구해요
function rms(frame: Float32Array): number {
  let sum = 0
  for (const sample of frame)
    sum += sample * sample
  return Math.sqrt(sum / frame.length)
}

// 3. RMS를 0~MAX_OPEN 사이의 target으로 바꿔요
function targetOpen(volume: number): number {
  const level = Math.min(1, Math.max(0, (volume - NOISE_FLOOR) / (FULL_VOLUME - NOISE_FLOOR)))
  return level ** 0.7 * MAX_OPEN // 작은 소리에서도 입이 조금은 보이게 곡선을 둬요
}

const lerp = (a: number, b: number, t: number) => a + (b - a) * t

// 4. lerp로 입 벌림 값을 target 쪽으로 옮겨요. 벌릴 때는 t를 크게, 닫을 때는 작게 둬요
function follow(current: number, target: number, deltaTime: number): number {
  const speed = target > current ? OPEN_SPEED : CLOSE_SPEED
  const t = 1 - Math.exp(-speed * deltaTime) // frame 간격이 달라도 같은 빠르기가 되는 비율
  const next = lerp(current, target, t)
  return next < 0.01 ? 0 : next
}

// ---------- 실행 ----------

type Mode = 'smooth' | 'raw' | 'no-close'

function bar(value: number, width = 20): string {
  const filled = Math.round(value * width)
  return '█'.repeat(filled) + '·'.repeat(width - filled)
}

function main() {
  const args = process.argv.slice(2)
  const mode: Mode = args.includes('--raw') ? 'raw' : args.includes('--no-close') ? 'no-close' : 'smooth'
  const playback = createPlayback(createSpeech())
  let mouth = 0
  let frameIndex = 0

  console.log(`방식: ${mode}`)
  console.log('  시간   소리 크기              입 벌림')

  for (let timeMs = 0; timeMs < END_AT_MS; timeMs += FRAME_MS) {
    const frame = playback.read(timeMs)
    const playing = frame !== undefined

    if (playing) {
      const volume = rms(frame)
      mouth = mode === 'raw' ? targetOpen(volume) : follow(mouth, targetOpen(volume), FRAME_MS / 1000)
    }
    else if (mode !== 'no-close') {
      // 5. 재생이 멈추면 target을 0으로 두고 닫아요. 'no-close'는 갱신을 멈춰 마지막 값이 남아요
      mouth = mode === 'raw' ? 0 : follow(mouth, 0, FRAME_MS / 1000)
    }

    if (frameIndex % PRINT_EVERY === 0) {
      const volume = playing ? rms(frame) : 0
      const note = timeMs >= INTERRUPT_AT_MS && timeMs < INTERRUPT_AT_MS + FRAME_MS * PRINT_EVERY
        ? '  ← 끼어들기, 소리 줄이기'
        : !playing && timeMs < INTERRUPT_AT_MS + FADE_MS + FRAME_MS * PRINT_EVERY ? '  ← 재생 멈춤' : ''
      console.log(`${(timeMs / 1000).toFixed(2).padStart(5)}초  ${bar(Math.min(1, volume / FULL_VOLUME))}  ${bar(mouth)} ${mouth.toFixed(2)}${note}`)
    }
    frameIndex++
  }
}

main()
