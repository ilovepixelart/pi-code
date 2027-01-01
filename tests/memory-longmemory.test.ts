import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { beforeEach, describe, expect, it, vi } from 'vitest'

import { createLongMemoryProvider } from '../extensions/internal/longmemory.ts'
import memoryExtension from '../extensions/memory.ts'

type Handler = (event: unknown, ctx: unknown) => Promise<unknown>
type Tool = { execute: (id: string, params: Record<string, unknown>) => Promise<{ content: Array<{ text: string }> }> }
type CommandSpec = { handler: (args: string, ctx: unknown) => Promise<void> }

let home: string

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'mem-longmemory-'))
  process.env.HOME = home
  process.env.USERPROFILE = home
})

const userSettings = (settings: Record<string, unknown>): void => {
  mkdirSync(join(home, '.claude'), { recursive: true })
  writeFileSync(join(home, '.claude', 'settings.json'), JSON.stringify(settings))
}

function wire() {
  const handlers = new Map<string, Handler>()
  const commands = new Map<string, CommandSpec>()
  let tool: Tool | undefined
  memoryExtension({
    on: (name: string, fn: Handler) => handlers.set(name, fn),
    registerTool: (registered: Tool) => {
      tool = registered
    },
    registerCommand: (name: string, spec: CommandSpec) => commands.set(name, spec),
  } as never)
  if (!tool) throw new Error('memory tool not registered')
  return { handlers, tool, commands }
}

const start = (handlers: Map<string, Handler>, cwd: string) => handlers.get('session_start')?.({}, { cwd, isProjectTrusted: () => false, hasUI: false, ui: { notify: () => {} } })

describe('LongMemory adapter', () => {
  it('ingests and recalls through the installed package without a service', async () => {
    const memory = await createLongMemoryProvider()
    try {
      await memory.ingest({ user_id: 'alice', text: 'I prefer TypeScript' })
      const result = await memory.recall({ text: 'What language?', mode: 'strict' })
      expect(JSON.stringify(result)).toContain('TypeScript')
    } finally {
      await memory.close()
    }
  })
})

describe('autoMemoryStorage: longmemory', () => {
  it('saves and reads through LongMemory', async () => {
    const cwd = mkdtempSync(join(tmpdir(), 'mem-longmemory-project-'))
    userSettings({ autoMemoryStorage: 'longmemory' })
    const { handlers, tool } = wire()
    await start(handlers, cwd)

    try {
      const saved = (await tool.execute('1', { action: 'save', name: 'typescript', description: 'language preference', content: 'I prefer TypeScript' })).content[0].text
      expect(saved).toBe('Saved memory typescript to LongMemory.')

      const read = (await tool.execute('2', { action: 'read', name: 'typescript' })).content[0].text
      expect(read).toContain('I prefer TypeScript')
    } finally {
      await handlers.get('session_shutdown')?.({}, {})
    }
  })

  it('explains the actions the verified SDK does not expose', async () => {
    const cwd = mkdtempSync(join(tmpdir(), 'mem-longmemory-project-'))
    userSettings({ autoMemoryStorage: 'longmemory' })
    const { handlers, tool } = wire()
    await start(handlers, cwd)

    try {
      expect((await tool.execute('1', { action: 'list' })).content[0].text).toContain('query-based')
      expect((await tool.execute('2', { action: 'delete', name: 'typescript' })).content[0].text).toContain('no delete operation')
    } finally {
      await handlers.get('session_shutdown')?.({}, {})
    }
  })

  it('lists LongMemory in /memory', async () => {
    const cwd = mkdtempSync(join(tmpdir(), 'mem-longmemory-project-'))
    userSettings({ autoMemoryStorage: 'longmemory' })
    const { commands } = wire()
    const notify = vi.fn()
    await commands.get('memory')?.handler('', { cwd, isProjectTrusted: () => false, hasUI: false, ui: { notify } })
    expect(String(notify.mock.calls[0][0])).toContain('LongMemory (in-memory)')
  })
})
