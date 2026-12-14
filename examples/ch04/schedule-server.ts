// 챕터 4 4장: 커스텀 MCP 구성하기 - 일정 MCP 서버
// 앱(custom-mcp.ts)이 이 파일을 stdio 서버로 실행해요. 직접 확인하려면:
// npx @modelcontextprotocol/inspector node examples/ch04/schedule-server.ts

import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js'
import { z } from 'zod'

interface ScheduleItem {
  date: string // YYYY-MM-DD
  time: string // HH:mm
  title: string
}

// 예제라서 메모리에 둬요. 실제 서비스라면 데이터베이스나 일정 API를 불러요.
const schedule: ScheduleItem[] = [
  { date: '2026-12-14', time: '10:00', title: '치과 예약' },
  { date: '2026-12-14', time: '19:30', title: '친구와 저녁' },
  { date: '2026-12-15', time: '09:00', title: '팀 회의' },
]

const dateSchema = z.string().regex(/^\d{4}-\d{2}-\d{2}$/).describe('날짜. YYYY-MM-DD 형식이에요. 예: 2026-12-14')

const server = new McpServer({ name: 'schedule', version: '1.0.0' })

server.registerTool(
  'list_schedule',
  {
    title: '일정 조회',
    description: '사용자의 하루 일정을 시간순으로 돌려줘요. 사용자가 일정이나 약속을 물을 때 써요. 사용자가 "내일", "이번 주 월요일"처럼 말하면 날짜로 바꿔 넣어요.',
    inputSchema: { date: dateSchema },
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  },
  async ({ date }) => {
    const items = schedule
      .filter(item => item.date === date)
      .sort((a, b) => a.time.localeCompare(b.time))

    if (items.length === 0)
      return { content: [{ type: 'text', text: `${date}에는 일정이 없어요.` }] }

    return { content: [{ type: 'text', text: items.map(item => `${item.time} ${item.title}`).join('\n') }] }
  },
)

server.registerTool(
  'add_schedule',
  {
    title: '일정 추가',
    description: '사용자의 일정에 새 항목을 추가해요. 같은 날짜와 시간에 이미 일정이 있으면 추가하지 않아요.',
    inputSchema: {
      date: dateSchema,
      time: z.string().regex(/^\d{2}:\d{2}$/).describe('시작 시각. HH:mm 24시간 형식이에요. 예: 14:00'),
      title: z.string().min(1).max(50).describe('일정 이름'),
    },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
  },
  async ({ date, time, title }) => {
    const conflict = schedule.find(item => item.date === date && item.time === time)
    if (conflict) {
      // 모델이 읽고 다른 시간을 제안할 수 있게 이유를 적어 돌려줘요.
      return {
        content: [{ type: 'text', text: `${date} ${time}에는 이미 '${conflict.title}' 일정이 있어요.` }],
        isError: true,
      }
    }

    schedule.push({ date, time, title })
    return { content: [{ type: 'text', text: `${date} ${time} '${title}' 일정을 추가했어요.` }] }
  },
)

// stdout은 앱과 메시지를 주고받는 통로예요. 로그는 stderr(console.error)로만 남겨요.
await server.connect(new StdioServerTransport())
console.error('일정 MCP 서버가 시작됐어요.')
