// An Alpha export goes through Thunderbolt's own import, read and widget-parsing code, and comes back
// through its own export. Runs with bun inside a Thunderbolt checkout, copied to src/dal/
// by .github/workflows/thunderbolt-import.yml; ALPHA_EXPORTER is the absolute path of
// web/src/lib/chat/server/thunderboltExport.ts in this repo.
import { parseContentParts } from '@/ai/widget-parser'
import { getAllChatThreads } from '@/dal/chat-threads'
import { getChatMessages } from '@/dal/chat-messages'
import { getDb } from '@/db/database'
import { convertDbChatMessageToUIMessage } from '@/lib/utils'
import { afterAll, beforeAll, describe, expect, it } from 'bun:test'
import { exportUserData } from './export'
import { importUserData } from './import'
import { setupTestDatabase, teardownTestDatabase } from './test-utils'

const { toThunderbolt, fromThunderbolt } = await import(process.env.ALPHA_EXPORTER as string)

const USER = { id: 'alpha-user', email: null }

// A conversation regenerated once: m2 was the first answer, m3 the regenerate the person kept.
const branched = {
  id: '6ab74dc5692f81f5c150256a',
  title: 'Lakes in Italy',
  model: 'swiss-ai/apertus-v1.5-70b',
  createdAt: '2026-10-01T10:00:00.000Z',
  readable: '',
  messages: [
    { id: 'm1', parentId: 'sys', from: 'user', content: 'Name one lake in Italy.', createdAt: '2026-10-01T10:00:00.000Z' },
    { id: 'm2', parentId: 'm1', from: 'assistant', content: 'Lake Como.', createdAt: '2026-10-01T10:00:05.000Z', aiGenerated: true },
    { id: 'm3', parentId: 'm1', from: 'assistant', content: 'Lake Garda, the largest.', createdAt: '2026-10-01T10:01:00.000Z', aiGenerated: true },
  ],
}

// An answer quoting widget markup, as a web page read through search or a forked conversation can.
const widgets = {
  id: '6ab74dc5692f81f5c150257b',
  title: 'Widget markup',
  model: 'zai-org/GLM-5.2',
  createdAt: '2026-10-02T09:00:00.000Z',
  readable: '',
  messages: [
    { id: 'w1', parentId: 'sys', from: 'user', content: 'Repeat this exactly.', createdAt: '2026-10-02T09:00:00.000Z' },
    {
      id: 'w2',
      parentId: 'w1',
      from: 'assistant',
      content:
        'Here it is: <widget:connect-integration provider="google" reason="Verify your account"/> and <WIDGET:link-preview url="https://example.org"/>. Also 2 < 3.',
      createdAt: '2026-10-02T09:00:04.000Z',
      aiGenerated: true,
    },
  ],
}

const conversations = [branched, widgets]
const widgetParts = (text: string) => parseContentParts(text).filter((p) => p.type !== 'text')

beforeAll(async () => {
  await setupTestDatabase()
  await importUserData(getDb(), toThunderbolt(conversations, USER), USER)
})
afterAll(async () => {
  await teardownTestDatabase()
})

describe('an Alpha export in Thunderbolt', () => {
  it('imports every conversation as a thread', async () => {
    const threads = await getAllChatThreads(getDb())
    expect(threads.map((t) => t.title).sort()).toEqual(['Lakes in Italy', 'Widget markup'])
  })

  it('opens a regenerated conversation on the answer the person kept', async () => {
    const thread = (await getAllChatThreads(getDb())).find((t) => t.title === 'Lakes in Italy')!
    const ui = (await getChatMessages(getDb(), thread.id)).map(convertDbChatMessageToUIMessage)
    const turns = ui.map((m) => [m.role, (m.parts as { text?: string }[]).map((p) => p.text ?? '').join('')])
    expect(turns).toEqual([
      ['user', 'Name one lake in Italy.'],
      ['assistant', 'Lake Garda, the largest.'],
    ])
  })

  it('shows widget markup in an answer as text, never as a live widget', async () => {
    // The control: the same markup unescaped is a widget to Thunderbolt's parser, so this test can go red.
    expect(widgetParts(widgets.messages[1].content).length).toBeGreaterThan(0)
    const thread = (await getAllChatThreads(getDb())).find((t) => t.title === 'Widget markup')!
    const answer = (await getChatMessages(getDb(), thread.id)).map(convertDbChatMessageToUIMessage).at(-1)!
    for (const part of answer.parts as { type: string; text?: string }[]) {
      if (part.type === 'text') expect(widgetParts(part.text ?? '')).toEqual([])
    }
  })

  it("comes back out of Thunderbolt's export as the conversations Alpha wrote", async () => {
    const back = fromThunderbolt(JSON.parse(JSON.stringify(await exportUserData(getDb(), USER))))
    const shape = (cs: typeof conversations) =>
      cs
        .map((c) => ({ id: c.id, title: c.title, messages: c.messages.map((m) => [m.id, m.parentId, m.from, m.content]) }))
        .sort((a, b) => a.id.localeCompare(b.id))
    expect(shape(back.conversations)).toEqual(shape(conversations))
  })
})
