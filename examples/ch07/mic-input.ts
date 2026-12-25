// 캐릭터가 말하는 동안 마이크에 들어오는 소리를 어떻게 거를지 확인하는 예제예요.
// 실제 마이크와 음성 활동 감지 모델 대신, 100ms 조각마다 마이크에 섞여 들어오는 소리를 숫자로 적어 흘려보내요.
//
// node examples/ch07/mic-input.ts                  브라우저 처리를 켜고, 에코 제거가 적용됐어요
// node examples/ch07/mic-input.ts --raw            브라우저 처리를 모두 꺼요
// node examples/ch07/mic-input.ts --half-duplex    처리를 끄고, 캐릭터가 말하는 동안 마이크를 무시해요
// node examples/ch07/mic-input.ts --aec-ignored    에코 제거를 요청했지만 기기가 적용하지 않았어요

const WINDOW_MS = 100 // 오디오를 나눠 판단하는 단위
const THRESHOLD = 0.6 // 음성 활동 점수가 이 값을 넘으면 목소리로 봐요

// ---------- 마이크 설정 ----------

const args = process.argv.slice(2)
const raw = args.includes('--raw') || args.includes('--half-duplex')
const halfDuplex = args.includes('--half-duplex')

// 브라우저에서는 getUserMedia에 요청하고, 실제로 적용됐는지는 track.getSettings()로 확인해요.
const requested = { echoCancellation: !raw, noiseSuppression: !raw, autoGainControl: !raw }
const applied = { ...requested, echoCancellation: requested.echoCancellation && !args.includes('--aec-ignored') }

// ---------- 장면 ----------

// 조각마다 마이크에 들어오는 소리예요. 값은 0~1의 크기예요.
// user: 사용자 목소리, character: 스피커로 나오는 캐릭터 목소리, keyboard: 키보드 소리
interface Window {
  user: number
  character: number
  keyboard: number
}

function scene(): Window[] {
  const windows: Window[] = []
  for (let t = 0; t < 4000; t += WINDOW_MS) {
    windows.push({
      character: t < 3000 ? 0.8 : 0, // 0~3초: 캐릭터가 말해요
      keyboard: t >= 400 && t < 700 ? 0.7 : 0, // 0.4~0.7초: 사용자가 키보드를 쳐요
      user: t >= 1500 && t < 2100 ? 0.3 : 0, // 1.5~2.1초: 사용자가 작은 목소리로 "잠깐만"이라고 해요
    })
  }
  return windows
}

// ---------- 브라우저 처리와 음성 활동 감지 흉내 ----------

// 마이크 신호를 처리한 뒤, 사람 목소리일 확률을 0~1 점수로 내요.
// 실제로는 Silero VAD 같은 모델이 오디오를 읽고 점수를 내요. 여기서는 소리 종류별로 정해 둔 값을 써요.
function voiceScore(window: Window): number {
  // 에코 제거: 스피커로 내보낸 소리를 알고 있으니, 마이크 신호에서 그만큼 빼요. 조금은 남아요
  const echo = applied.echoCancellation ? window.character * 0.1 : window.character
  // 노이즈 억제: 목소리가 아닌 일정한 소리와 짧은 잡음을 줄여요
  const noise = requested.noiseSuppression ? window.keyboard * 0.2 : window.keyboard
  // 자동 이득 조절: 작은 목소리를 일정한 크기로 키워요
  const user = requested.autoGainControl && window.user > 0 ? Math.max(window.user, 0.8) : window.user

  // 캐릭터 목소리도 사람 목소리라 점수가 높게 나와요. 키보드 소리는 점수가 덜 올라가요
  return Math.min(1, Math.max(user, echo, noise * 0.9))
}

// ---------- 말하는 중에 들린 목소리를 받을지 판단하기 ----------

// 캐릭터가 말하는 중이 아니면 받아요.
// 말하는 중이라면 에코 제거가 실제로 적용됐을 때만 받아요. 아니면 들린 목소리가 캐릭터 목소리일 수 있어요.
function acceptSpeech(speaking: boolean): boolean {
  if (!speaking)
    return true
  if (halfDuplex)
    return false
  return applied.echoCancellation || !requested.echoCancellation
}

// ---------- 실행 ----------

const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms))
const startedAt = performance.now()
const log = (message: string) => console.log(`${((performance.now() - startedAt) / 1000).toFixed(1).padStart(4)}초  ${message}`)

async function main() {
  log(`요청: 에코 제거 ${requested.echoCancellation ? '켬' : '끔'}, 노이즈 억제 ${requested.noiseSuppression ? '켬' : '끔'}, 자동 이득 ${requested.autoGainControl ? '켬' : '끔'}`)
  log(`적용: 에코 제거 ${applied.echoCancellation ? '켬' : '끔'}`)
  if (requested.echoCancellation && !applied.echoCancellation)
    log('에코 제거가 적용되지 않아, 캐릭터가 말하는 동안 들린 목소리는 받지 않아요')
  log('캐릭터가 말하기 시작')

  let speaking = true
  let listening = false
  let ignoring = false // 목소리를 듣고도 받지 않는 중

  for (const [index, window] of scene().entries()) {
    const t = index * WINDOW_MS
    if (speaking && window.character === 0) {
      speaking = false
      log('캐릭터가 말을 마침')
    }

    // 캐릭터가 말을 멈췄으면 스피커 소리도 없어요
    const heard = { ...window, character: speaking ? window.character : 0 }
    const score = voiceScore(heard)
    const voice = score >= THRESHOLD
    const source = heard.user > 0 ? '사용자' : heard.character > 0 ? '캐릭터 목소리(에코)' : '키보드'

    if (!listening && voice) {
      // 목소리를 들었지만 받을지 먼저 정해요
      if (!acceptSpeech(speaking)) {
        if (!ignoring)
          log(`무시 시작: 점수 ${score.toFixed(2)}, 실제로 들린 소리는 ${source}`)
        ignoring = true
      }
      else {
        listening = true
        log(`입력 시작: 점수 ${score.toFixed(2)}, 실제로 들린 소리는 ${source}`)
        if (speaking) {
          speaking = false
          log('끼어들기: 캐릭터가 말을 멈춤')
        }
      }
    }
    else if (listening && !voice) {
      listening = false
      log('입력 끝')
    }
    if (ignoring && !voice) {
      ignoring = false
      log('무시 끝')
    }

    await sleep(t + WINDOW_MS - (performance.now() - startedAt))
  }
}

main()
