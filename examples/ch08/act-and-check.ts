// 캐릭터가 외부 앱(게임)에서 행동을 실행하고, 결과를 확인해 다음 판단에 넘기는 예제예요.
// 실제 게임 대신 작은 가상 세계를 두고, 모델이 세운 계획 대신 정해 둔 행동 목록을 차례로 실행해요.
//
// node examples/ch08/act-and-check.ts --dry
//   행동을 실행하며 실행 전 확인, 결과 확인, 남은 행동 취소, 모델에 보낼 결과 보고를 출력해요.
// node examples/ch08/act-and-check.ts --ask
//   마지막 결과 보고를 모델에 보내고, 모델이 정한 다음 행동을 출력해요.

// ---------- 가상 세계 ----------

// 게임이 알려주는 지금 상태예요. 행동을 실행할 때마다 이 값을 다시 읽어요
interface World {
  bot: { x: number, inventory: Record<string, number> }
  player: { name: string, x: number, online: boolean, inventory: Record<string, number> }
  trees: number // 봇 근처에 남은 나무 수
}

const world: World = {
  bot: { x: 0, inventory: {} },
  player: { name: '플레이어', x: 2, online: true, inventory: {} },
  trees: 3, // 사용자는 5개를 원하지만 근처 나무는 3그루뿐이에요
}

// ---------- 행동 ----------

type Action =
  | { tool: 'collect', item: string, count: number }
  | { tool: 'goToPlayer' }
  | { tool: 'give', item: string, count: number }

// 행동 하나의 결과예요. 성공과 실패만이 아니라, 무엇을 바랐고 실제로 무엇이 바뀌었는지 담아요
type Outcome =
  | { status: 'done', detail: string }
  | { status: 'skipped', reason: string } // 실행 전 확인에서 걸려 실행하지 않았어요
  | { status: 'failed', reason: string } // 실행했지만 바란 결과가 아니에요

const GIVE_DISTANCE = 3 // 아이템을 건네려면 이 거리 안에 있어야 해요

function distance() {
  return Math.abs(world.bot.x - world.player.x)
}

// 1. 실행 직전에 조건을 다시 확인해요. 모델이 계획을 세운 뒤 세상이 바뀌었을 수 있어요
function checkBefore(action: Action): string | undefined {
  if (action.tool !== 'collect' && !world.player.online)
    return '플레이어가 접속해 있지 않아요'
  if (action.tool === 'give') {
    const have = world.bot.inventory[action.item] ?? 0
    if (have < action.count)
      return `${action.item}이 ${have}개뿐이라 ${action.count}개를 줄 수 없어요`
    if (distance() > GIVE_DISTANCE)
      return `플레이어가 ${distance()}칸 떨어져 있어요. ${GIVE_DISTANCE}칸 안에 있어야 해요`
  }
  return undefined
}

// 2. 게임에 명령을 보내요. 명령이 끝났다는 것만으로는 바란 결과인지 알 수 없어요
function perform(action: Action) {
  if (action.tool === 'collect') {
    const got = Math.min(action.count, world.trees)
    world.trees -= got
    world.bot.inventory[action.item] = (world.bot.inventory[action.item] ?? 0) + got
  }
  else if (action.tool === 'goToPlayer') {
    world.bot.x = world.player.x - 1
  }
  else {
    world.bot.inventory[action.item] -= action.count
    world.player.inventory[action.item] = (world.player.inventory[action.item] ?? 0) + action.count
  }
}

// 3. 실행 뒤 세계를 다시 읽어 바란 결과가 됐는지 확인해요
function checkAfter(action: Action, before: World): Outcome {
  if (action.tool === 'collect') {
    const got = (world.bot.inventory[action.item] ?? 0) - (before.bot.inventory[action.item] ?? 0)
    return got >= action.count
      ? { status: 'done', detail: `${action.item} ${got}개를 모았어요` }
      : { status: 'failed', reason: `${action.item} ${action.count}개 중 ${got}개만 모았어요. 근처에 남은 나무가 없어요` }
  }
  if (action.tool === 'goToPlayer') {
    return distance() <= GIVE_DISTANCE
      ? { status: 'done', detail: `플레이어에게서 ${distance()}칸 떨어진 곳에 왔어요` }
      : { status: 'failed', reason: `이동했지만 아직 ${distance()}칸 떨어져 있어요` }
  }
  const received = (world.player.inventory[action.item] ?? 0) - (before.player.inventory[action.item] ?? 0)
  return received === action.count
    ? { status: 'done', detail: `플레이어가 ${action.item} ${received}개를 받았어요` }
    : { status: 'failed', reason: `플레이어가 ${received}개만 받았어요` }
}

function describe(action: Action) {
  if (action.tool === 'goToPlayer')
    return 'goToPlayer()'
  return `${action.tool}(${action.item}, ${action.count})`
}

// 행동 결과를 모델이 읽을 한 줄로 바꿔요
function formatOutcome(outcome: Outcome) {
  if (outcome.status === 'done')
    return `완료. ${outcome.detail}`
  return `${outcome.status === 'skipped' ? '실행하지 않음' : '실패'}. ${outcome.reason}`
}

// 모델이 다음 계획을 세울 때 볼 지금 상태예요
function describeWorld() {
  return `내 인벤토리: ${JSON.stringify(world.bot.inventory)}, 플레이어까지 ${distance()}칸, 근처 나무 ${world.trees}그루`
}

// 행동 목록을 차례로 실행해요. 하나가 바란 결과를 내지 못하면 남은 행동은 실행하지 않아요
// 목록이 끝나거나 멈추면 결과 보고를 한 번만 만들어 모델에 넘겨요
function runPlan(plan: Action[]): string {
  const lines: string[] = []
  for (const [index, action] of plan.entries()) {
    const skipReason = checkBefore(action)
    const before = structuredClone(world)
    let outcome: Outcome
    if (skipReason) {
      outcome = { status: 'skipped', reason: skipReason }
    }
    else {
      perform(action)
      outcome = checkAfter(action, before)
    }

    console.log(`  ${describe(action)} → ${formatOutcome(outcome)}`)
    lines.push(`- ${describe(action)}: ${formatOutcome(outcome)}`)

    if (outcome.status !== 'done') {
      // 뒤의 행동은 이 행동이 성공했다고 가정하고 세운 계획이에요. 실행하지 않고 버려요
      const rest = plan.slice(index + 1)
      if (rest.length > 0) {
        console.log(`  남은 행동 ${rest.length}개를 취소해요: ${rest.map(describe).join(', ')}`)
        lines.push(`- 취소: ${rest.map(describe).join(', ')}`)
      }
      break
    }
  }
  // 결과와 함께 지금 상태를 붙여요. 모델은 이 글을 보고 다음 행동을 정해요
  lines.push(`[지금 상태] ${describeWorld()}`)
  return `[행동 결과]\n${lines.join('\n')}`
}

// ---------- 모델 요청 ----------

const INSTRUCTIONS = [
  '너는 사용자와 함께 게임을 하는 캐릭터야. 사용자는 "나무 5개 캐서 줘"라고 부탁했어.',
  '[행동 결과]는 게임이 알려준 실제 결과야. 결과에 적힌 수량과 상태만 믿어.',
  '부탁을 다 들어줄 수 없으면 할 수 있는 만큼 하고, 사용자에게 무엇이 모자란지 짧게 말해.',
  '다음 행동은 plan 도구로, 사용자에게 할 말은 글로 답해.',
].join('\n')

const TOOLS = [{
  type: 'function',
  name: 'plan',
  description: '다음에 실행할 행동 목록을 정해요. 행동은 순서대로 실행돼요.',
  parameters: {
    type: 'object',
    properties: {
      actions: {
        type: 'array',
        items: {
          type: 'object',
          properties: {
            tool: { type: 'string', enum: ['collect', 'goToPlayer', 'give'] },
            item: { type: ['string', 'null'] },
            count: { type: ['integer', 'null'] },
          },
          required: ['tool', 'item', 'count'],
          additionalProperties: false,
        },
      },
    },
    required: ['actions'],
    additionalProperties: false,
  },
  strict: true,
}]

const apiKey = process.env.OPENAI_API_KEY

async function ask(report: string): Promise<string> {
  const response = await fetch('https://api.openai.com/v1/responses', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'Authorization': `Bearer ${apiKey}`,
    },
    body: JSON.stringify({ model: 'gpt-6-luna', instructions: INSTRUCTIONS, input: report, tools: TOOLS }),
  })
  if (!response.ok)
    throw new Error(`요청에 실패했어요: ${response.status} ${await response.text()}`)

  const data = await response.json() as { output: { type: string, name?: string, arguments?: string, content?: { type: string, text?: string }[] }[] }
  const parts: string[] = []
  for (const item of data.output) {
    if (item.type === 'function_call' && item.name === 'plan')
      parts.push(`다음 행동: ${item.arguments}`)
    if (item.type === 'message')
      parts.push(`캐릭터: ${item.content?.find(part => part.type === 'output_text')?.text ?? ''}`)
  }
  return parts.join('\n')
}

// ---------- 예제 계획 ----------

// 모델이 차례로 세웠다고 가정한 계획이에요. 각 계획은 앞 계획의 결과 보고를 보고 세운 거예요
const TURNS: { title: string, plan: Action[], before?: () => void }[] = [
  {
    title: '나무 5개를 캐서 건네요',
    plan: [
      { tool: 'collect', item: 'oak_log', count: 5 },
      { tool: 'goToPlayer' },
      { tool: 'give', item: 'oak_log', count: 5 },
    ],
  },
  {
    // 결과 보고에서 플레이어가 2칸 거리에 있다고 봤으니, 이동 없이 바로 건네려 해요
    title: '모은 3개라도 바로 건네요. 그사이 플레이어가 멀리 걸어가요',
    plan: [
      { tool: 'give', item: 'oak_log', count: 3 },
    ],
    // 계획을 세운 뒤, 실행하기 전에 플레이어가 움직여요
    before: () => {
      world.player.x = 12
    },
  },
  {
    title: '플레이어에게 다시 가서 건네요',
    plan: [
      { tool: 'goToPlayer' },
      { tool: 'give', item: 'oak_log', count: 3 },
    ],
  },
]

// ---------- 실행 ----------

function run(): string[] {
  const reports: string[] = []
  for (const [index, turn] of TURNS.entries()) {
    console.log(`\n${index + 1}번째 계획: ${turn.title}`)
    turn.before?.()
    const report = runPlan(turn.plan)
    reports.push(report)
    console.log('  모델에 보낼 결과 보고')
    console.log(report.split('\n').map(line => `    ${line}`).join('\n'))
  }
  return reports
}

async function main() {
  const args = process.argv.slice(2)

  if (args.includes('--dry')) {
    run()
    return
  }

  if (args.includes('--ask')) {
    if (!apiKey) {
      console.error('OPENAI_API_KEY를 먼저 설정해 주세요.')
      process.exit(1)
    }
    const reports = run()
    console.log()
    console.log(await ask(reports[0]))
    return
  }

  console.error('사용법: node examples/ch08/act-and-check.ts --dry')
  console.error('        node examples/ch08/act-and-check.ts --ask')
  process.exit(1)
}

main().catch((error) => {
  console.error(error instanceof Error ? error.message : error)
  process.exit(1)
})
