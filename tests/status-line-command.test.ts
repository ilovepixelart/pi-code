import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { setAddDirReader } from '../extensions/internal/add-dir-flag.ts'
import { setManagedSettingsPath } from '../extensions/internal/managed-settings.ts'
import statusLine, { activeStatusLine, readStatusLineConfig } from '../extensions/status-line.ts'

const hoisted = vi.hoisted(() => ({ home: '', runs: [] as Array<{ command: string; payload: unknown }>, result: { code: 0, stdout: '', stderr: '', timedOut: false }, gate: undefined as Promise<void> | undefined, settingsChanged: undefined as (() => void) | undefined, fsReads: [] as string[], kills: [] as number[] }))

vi.mock('node:os', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:os')>()
  return { ...actual, homedir: () => hoisted.home }
})

// Pass-through readFileSync that records every path, so tests can assert the
// settings chain is not re-read per refresh (deterministic, no wall-clock).
vi.mock('node:fs', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs')>()
  const readFileSync = (...args: Parameters<typeof actual.readFileSync>) => {
    hoisted.fsReads.push(String(args[0]))
    return actual.readFileSync(...args)
  }
  return { ...actual, readFileSync: readFileSync as typeof actual.readFileSync }
})

// The watcher polls on a real interval; capturing its callback lets a test drive a
// settings change deterministically under fake timers.
vi.mock('../extensions/internal/settings-watch.ts', () => ({
  watchSettingsFiles: (_files: string[], reload: () => void) => {
    hoisted.settingsChanged = reload
    return () => {
      hoisted.settingsChanged = undefined
    }
  },
}))

vi.mock('../extensions/hooks/index.ts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../extensions/hooks/index.ts')>()
  return {
    ...actual,
    runHookCommand: async (command: string, payload: unknown, _timeout?: number, options?: { onChild?: (kill: () => void) => void }) => {
      hoisted.runs.push({ command, payload })
      options?.onChild?.(() => hoisted.kills.push(hoisted.runs.length))
      // A test can hold the first run open to exercise in-flight queueing.
      if (hoisted.gate) {
        const gate = hoisted.gate
        hoisted.gate = undefined
        await gate
      }
      return hoisted.result
    },
  }
})

const tempDirs: string[] = []
const tempDir = (): string => {
  const dir = mkdtempSync(join(tmpdir(), 'sl-'))
  tempDirs.push(dir)
  return dir
}

const writeSettings = (root: string, name: string, settings: Record<string, unknown>): void => {
  mkdirSync(join(root, '.claude'), { recursive: true })
  writeFileSync(join(root, '.claude', name), JSON.stringify(settings))
}

beforeEach(() => {
  hoisted.home = tempDir()
  hoisted.runs.length = 0
  hoisted.result = { code: 0, stdout: '', stderr: '', timedOut: false }
  hoisted.gate = undefined
  hoisted.fsReads.length = 0
  // Hermetic managed settings: the disableAllHooks read must never resolve to this
  // machine's real policy file.
  setManagedSettingsPath(join(hoisted.home, 'managed-settings.json'))
})

afterEach(() => {
  setManagedSettingsPath(undefined)
  vi.useRealTimers()
  vi.restoreAllMocks()
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

describe('readStatusLineConfig', () => {
  it('reads the command with padding and refreshInterval, last file winning', () => {
    const a = join(tempDir(), 'a.json')
    const b = join(tempDir(), 'b.json')
    writeFileSync(a, JSON.stringify({ statusLine: { type: 'command', command: 'first.sh' } }))
    writeFileSync(b, JSON.stringify({ statusLine: { type: 'command', command: 'second.sh', padding: 2, refreshInterval: 5 } }))
    expect(readStatusLineConfig([a, b])).toEqual({ command: 'second.sh', padding: 2, refreshInterval: 5 })
  })

  it('ignores malformed entries, sub-minimum intervals, and missing files', () => {
    const a = join(tempDir(), 'a.json')
    writeFileSync(a, JSON.stringify({ statusLine: { type: 'command', command: 'x.sh', refreshInterval: 0 } }))
    expect(readStatusLineConfig([a, join(tempDir(), 'absent.json')])).toEqual({ command: 'x.sh', padding: 0, refreshInterval: undefined })
    const bad = join(tempDir(), 'bad.json')
    writeFileSync(bad, JSON.stringify({ statusLine: { type: 'command' } }))
    expect(readStatusLineConfig([bad])).toBeUndefined()
  })
})

// Claude: "If disableAllHooks is true outside managed settings ..., Claude Code runs only a
// statusLine from managed settings, and with no managed statusLine the status line is
// disabled."
describe('activeStatusLine under disableAllHooks', () => {
  const userFile = (settings: Record<string, unknown>): string => {
    const file = join(tempDir(), 'settings.json')
    writeFileSync(file, JSON.stringify(settings))
    return file
  }
  const managed = { statusLine: { type: 'command', command: 'managed.sh' } }

  it('still runs the managed statusLine when a user file disables hooks', () => {
    expect(activeStatusLine([userFile({ disableAllHooks: true, statusLine: { command: 'user.sh' } })], managed)?.command).toBe('managed.sh')
  })

  it('runs nothing when a user file disables hooks and nothing is managed', () => {
    expect(activeStatusLine([userFile({ disableAllHooks: true, statusLine: { command: 'user.sh' } })], {})).toBeUndefined()
  })

  it('runs nothing when managed settings disable hooks', () => {
    expect(activeStatusLine([userFile({ statusLine: { command: 'user.sh' } })], { ...managed, disableAllHooks: true })).toBeUndefined()
  })

  it('reads the files as usual without the setting', () => {
    expect(activeStatusLine([userFile({ statusLine: { command: 'user.sh' } })], {})?.command).toBe('user.sh')
  })
})

type Handler = (event: Record<string, unknown>, ctx?: unknown) => Promise<void>

const setup = (cwd: string) => {
  const handlers = new Map<string, Handler>()
  const busHandlers = new Map<string, (data: unknown) => void>()
  statusLine({
    on: (name: string, fn: Handler) => handlers.set(name, fn),
    events: { on: (channel: string, fn: (data: unknown) => void) => busHandlers.set(channel, fn), emit: () => {} },
  } as never)
  const status: Array<string | undefined> = []
  const ctx = {
    cwd,
    hasUI: true,
    isProjectTrusted: () => true,
    thinkingLevel: 'high',
    model: { id: 'gpt-oss:20b', name: 'GPT-OSS 20B' },
    getContextUsage: () => ({ tokens: 1000, contextWindow: 131072, percent: 0.8 }),
    ui: { theme: { fg: (_c: string, t: string) => t }, setStatus: (_k: string, text: string | undefined) => status.push(text), notify: () => {}, confirm: async () => true },
    sessionManager: { getBranch: () => [], getSessionId: () => 'sess-9', getSessionFile: () => '/tmp/sess-9.jsonl', getSessionName: () => 'my-session' },
  }
  return { handlers, busHandlers, status, ctx }
}

describe('statusLine command contract', () => {
  it('arms the refresh interval when the setting is added mid-session', async () => {
    // Claude re-runs the script when the statusLine settings change mid-session. The
    // interval was armed once at session start, so adding or changing refreshInterval had
    // no effect until the next session.
    const cwd = tempDir()
    writeSettings(hoisted.home, 'settings.json', { statusLine: { type: 'command', command: 'seg.sh' } })
    const { handlers, ctx } = setup(cwd)
    vi.useFakeTimers()
    await handlers.get('session_start')?.({}, ctx)
    await vi.advanceTimersByTimeAsync(400)
    expect(hoisted.runs).toHaveLength(1)

    writeSettings(hoisted.home, 'settings.json', { statusLine: { type: 'command', command: 'seg.sh', refreshInterval: 1 } })
    hoisted.settingsChanged?.()
    await vi.advanceTimersByTimeAsync(400)
    const afterReload = hoisted.runs.length
    await vi.advanceTimersByTimeAsync(1400)

    expect(hoisted.runs.length).toBeGreaterThan(afterReload)
  })

  it('leaves the built-in segment alone when settings change and no statusLine is configured', async () => {
    const cwd = tempDir()
    writeSettings(hoisted.home, 'settings.json', {})
    const { handlers, status, ctx } = setup(cwd)
    vi.useFakeTimers()
    await handlers.get('session_start')?.({}, ctx)
    await handlers.get('turn_end')?.({}, ctx)
    await vi.advanceTimersByTimeAsync(400)
    const before = status.at(-1)

    writeSettings(hoisted.home, 'settings.json', { outputStyle: 'Explanatory' })
    hoisted.settingsChanged?.()
    await vi.advanceTimersByTimeAsync(400)
    expect(status.at(-1)).toBe(before)
  })

  it('drops the custom segment when the statusLine setting is removed mid-session', async () => {
    const cwd = tempDir()
    writeSettings(hoisted.home, 'settings.json', { statusLine: { type: 'command', command: 'seg.sh' } })
    hoisted.result = { code: 0, stdout: 'CUSTOM SEGMENT\n', stderr: '', timedOut: false }
    const { handlers, status, ctx } = setup(cwd)
    vi.useFakeTimers()
    await handlers.get('session_start')?.({}, ctx)
    await vi.advanceTimersByTimeAsync(400)
    expect(status.at(-1)).toContain('CUSTOM SEGMENT')

    writeSettings(hoisted.home, 'settings.json', {})
    hoisted.settingsChanged?.()
    await vi.advanceTimersByTimeAsync(400)
    expect(status.at(-1)).not.toContain('CUSTOM SEGMENT')
  })

  it('runs the configured command with the session payload and shows every line it printed, padded', async () => {
    const cwd = tempDir()
    writeSettings(hoisted.home, 'settings.json', { statusLine: { type: 'command', command: 'seg.sh', padding: 1 } })
    hoisted.result = { code: 0, stdout: 'CTX 42% | $0.10\nsecond row\n', stderr: '', timedOut: false }
    const { handlers, status, ctx } = setup(cwd)
    vi.useFakeTimers()
    await handlers.get('session_start')?.({}, ctx)
    await vi.advanceTimersByTimeAsync(400)

    expect(hoisted.runs).toHaveLength(1)
    expect(hoisted.runs[0].command).toBe('seg.sh')
    const payload = hoisted.runs[0].payload as Record<string, unknown>
    expect(payload.session_id).toBe('sess-9')
    expect(payload.cwd).toBe(cwd)
    expect((payload.model as { id: string }).id).toBe('gpt-oss:20b')
    // Claude's documented payload carries both; published statusline scripts read
    // .model.display_name and rendered the literal string "null" without it.
    expect((payload.model as { display_name: string }).display_name).toBe('GPT-OSS 20B')
    expect((payload.context_window as { used_percentage: number }).used_percentage).toBe(0.8)
    // Claude: "Your script can output multiple lines to create a richer display."
    // pi renders every extension status on one row and replaces newlines with spaces
    // (footer.js sanitizeStatusText), so the rows are joined rather than dropped.
    expect(status.at(-1)).toBe(' CTX 42% | $0.10 second row ')
  })

  it('drops a blank line rather than rendering a gap', async () => {
    const cwd = tempDir()
    writeSettings(hoisted.home, 'settings.json', { statusLine: { type: 'command', command: 'seg.sh' } })
    hoisted.result = { code: 0, stdout: 'first\n\n   \nlast\n', stderr: '', timedOut: false }
    const { handlers, status, ctx } = setup(cwd)
    vi.useFakeTimers()
    await handlers.get('session_start')?.({}, ctx)
    await vi.advanceTimersByTimeAsync(400)

    expect(status.at(-1)).toBe('first last')
  })

  it('runs a changed command at once instead of waiting out the debounce', async () => {
    // Claude re-runs the script when the statusLine settings change. Making the user
    // wait 300ms to see whether the command they just edited works is the one case
    // where the debounce has nothing to batch.
    const cwd = tempDir()
    writeSettings(hoisted.home, 'settings.json', { statusLine: { type: 'command', command: 'first.sh' } })
    const { handlers, ctx } = setup(cwd)
    vi.useFakeTimers()
    await handlers.get('session_start')?.({}, ctx)
    await vi.advanceTimersByTimeAsync(400)
    expect(hoisted.runs).toHaveLength(1)

    writeSettings(hoisted.home, 'settings.json', { statusLine: { type: 'command', command: 'second.sh' } })
    hoisted.settingsChanged?.()
    await vi.advanceTimersByTimeAsync(0)

    expect(hoisted.runs).toHaveLength(2)
    expect(hoisted.runs[1].command).toBe('second.sh')
  })

  it('still debounces when the settings changed but the command did not', async () => {
    const cwd = tempDir()
    writeSettings(hoisted.home, 'settings.json', { statusLine: { type: 'command', command: 'seg.sh' } })
    const { handlers, ctx } = setup(cwd)
    vi.useFakeTimers()
    await handlers.get('session_start')?.({}, ctx)
    await vi.advanceTimersByTimeAsync(400)

    writeSettings(hoisted.home, 'settings.json', { statusLine: { type: 'command', command: 'seg.sh', padding: 2 } })
    hoisted.settingsChanged?.()
    await vi.advanceTimersByTimeAsync(0)
    expect(hoisted.runs).toHaveLength(1)

    await vi.advanceTimersByTimeAsync(400)
    expect(hoisted.runs).toHaveLength(2)
  })

  it('carries the documented payload fields: version, event name, durations and counters', async () => {
    const cwd = tempDir()
    writeSettings(hoisted.home, 'settings.json', { statusLine: { type: 'command', command: 'seg.sh' } })
    hoisted.result = { code: 0, stdout: 'x', stderr: '', timedOut: false }
    const { handlers, ctx } = setup(cwd)
    vi.useFakeTimers()
    await handlers.get('session_start')?.({}, ctx)
    await handlers.get('tool_result')?.({ toolName: 'write', isError: false, input: { path: 'a.ts', content: 'one\ntwo\nthree' } }, ctx)
    await handlers.get('tool_result')?.({ toolName: 'edit', isError: false, input: { path: 'a.ts', edits: [{ oldText: 'one\ntwo', newText: 'uno' }] } }, ctx)
    await vi.advanceTimersByTimeAsync(400)

    const payload = hoisted.runs.at(-1)?.payload as Record<string, unknown>
    expect(payload.hook_event_name).toBe('Status')
    expect(typeof payload.version).toBe('string')
    expect((payload.version as string).length).toBeGreaterThan(0)
    expect(payload.session_name).toBe('my-session')
    const cost = payload.cost as Record<string, number>
    expect(cost.total_duration_ms).toBeGreaterThanOrEqual(0)
    expect(cost.total_lines_added).toBe(4)
    expect(cost.total_lines_removed).toBe(2)
    expect((payload.context_window as { remaining_percentage: number }).remaining_percentage).toBe(99.2)
    expect(payload.exceeds_200k_tokens).toBe(false)
    expect((payload.thinking as { enabled: boolean }).enabled).toBe(true)
  })

  it('measures API duration and the token breakdown from provider and message events', async () => {
    const cwd = tempDir()
    writeSettings(hoisted.home, 'settings.json', { statusLine: { type: 'command', command: 'seg.sh' } })
    hoisted.result = { code: 0, stdout: 'x', stderr: '', timedOut: false }
    const { handlers, ctx } = setup(cwd)
    vi.useFakeTimers()
    await handlers.get('session_start')?.({}, ctx)
    await vi.advanceTimersByTimeAsync(400)
    // One provider round-trip of 50ms, then a message with a usage breakdown.
    await handlers.get('before_provider_request')?.({ type: 'before_provider_request', payload: {} }, ctx)
    await vi.advanceTimersByTimeAsync(50)
    await handlers.get('after_provider_response')?.({ type: 'after_provider_response', status: 200, headers: {} }, ctx)
    await handlers.get('message_end')?.({ type: 'message_end', message: { usage: { input: 100, output: 20, cacheRead: 5, cacheWrite: 3, totalTokens: 128 } } }, ctx)
    await handlers.get('turn_end')?.({}, ctx)
    await vi.advanceTimersByTimeAsync(400)

    const payload = hoisted.runs.at(-1)?.payload as Record<string, unknown>
    expect((payload.cost as Record<string, number>).total_api_duration_ms).toBeGreaterThanOrEqual(50)
    const cw = payload.context_window as Record<string, unknown>
    expect(cw.current_usage).toEqual({ input_tokens: 100, output_tokens: 20, cache_read_input_tokens: 5, cache_creation_input_tokens: 3 })
    expect(cw.total_output_tokens).toBe(20)
  })

  it('sends current_usage null and drops the old total right after /compact', async () => {
    // Claude: current_usage is "null ... again after /compact until the next API call
    // repopulates it"; exceeds_200k_tokens is about "the most recent API response".
    const cwd = tempDir()
    writeSettings(hoisted.home, 'settings.json', { statusLine: { type: 'command', command: 'seg.sh' } })
    hoisted.result = { code: 0, stdout: 'x', stderr: '', timedOut: false }
    const { handlers, ctx } = setup(cwd)
    vi.useFakeTimers()
    await handlers.get('session_start')?.({}, ctx)
    await handlers.get('message_end')?.({ type: 'message_end', message: { usage: { input: 240_000, output: 1_000, cacheRead: 0, cacheWrite: 0, totalTokens: 241_000 } } }, ctx)
    await handlers.get('turn_end')?.({}, ctx)
    await vi.advanceTimersByTimeAsync(400)
    const before = hoisted.runs.at(-1)?.payload as Record<string, unknown>
    expect(before.exceeds_200k_tokens).toBe(true)

    await handlers.get('session_compact')?.({}, ctx)
    await vi.advanceTimersByTimeAsync(400)
    const payload = hoisted.runs.at(-1)?.payload as Record<string, unknown>
    expect((payload.context_window as Record<string, unknown>).current_usage).toBeNull()
    expect(payload.exceeds_200k_tokens).toBe(false)
  })

  it('flags exceeds_200k_tokens from the combined usage total', async () => {
    const cwd = tempDir()
    writeSettings(hoisted.home, 'settings.json', { statusLine: { type: 'command', command: 'seg.sh' } })
    hoisted.result = { code: 0, stdout: 'x', stderr: '', timedOut: false }
    const { handlers, ctx } = setup(cwd)
    vi.useFakeTimers()
    await handlers.get('session_start')?.({}, ctx)
    await handlers.get('message_end')?.({ type: 'message_end', message: { usage: { input: 150000, output: 30000, cacheRead: 40000, cacheWrite: 0, totalTokens: 220000 } } }, ctx)
    await handlers.get('turn_end')?.({}, ctx)
    await vi.advanceTimersByTimeAsync(400)

    const payload = hoisted.runs.at(-1)?.payload as Record<string, unknown>
    expect(payload.exceeds_200k_tokens).toBe(true)
  })

  it('should set workspace.project_dir to the launch directory when the session starts in a repo subdirectory', async () => {
    // Claude: project_dir is the "Directory where Claude Code was launched".
    const repo = tempDir()
    mkdirSync(join(repo, '.git'))
    const sub = join(repo, 'packages', 'api')
    mkdirSync(sub, { recursive: true })
    writeSettings(hoisted.home, 'settings.json', { statusLine: { type: 'command', command: 'seg.sh' } })
    const { handlers, ctx } = setup(sub)
    vi.useFakeTimers()
    await handlers.get('session_start')?.({}, ctx)
    await vi.advanceTimersByTimeAsync(400)

    const workspace = (hoisted.runs[0].payload as { workspace: { current_dir: string; project_dir: string } }).workspace
    expect(workspace.current_dir, 'current_dir is the session cwd').toBe(sub)
    expect(workspace.project_dir, 'project_dir is the launch directory, not the repo root').toBe(sub)
  })

  // Claude: workspace.git_worktree is the "Git worktree name when the current directory is
  // inside a linked worktree created with git worktree add. Absent in the main working tree."
  const workspaceAt = async (cwd: string): Promise<Record<string, unknown>> => {
    writeSettings(hoisted.home, 'settings.json', { statusLine: { type: 'command', command: 'seg.sh' } })
    const { handlers, ctx } = setup(cwd)
    vi.useFakeTimers()
    await handlers.get('session_start')?.({}, ctx)
    await vi.advanceTimersByTimeAsync(400)
    return (hoisted.runs[0].payload as { workspace: Record<string, unknown> }).workspace
  }

  it("names the linked worktree the session is in, by git's name for it", async () => {
    // git names a worktree by its directory under .git/worktrees, which the worktree's
    // .git file points at; it need not match the folder the worktree was checked out to.
    const tree = tempDir()
    writeFileSync(join(tree, '.git'), 'gitdir: /elsewhere/main/.git/worktrees/feature-xyz\n')
    expect((await workspaceAt(tree)).git_worktree).toBe('feature-xyz')
  })

  it('leaves git_worktree out in the main working tree', async () => {
    const repo = tempDir()
    mkdirSync(join(repo, '.git'))
    expect('git_worktree' in (await workspaceAt(repo))).toBe(false)
  })

  it('reports the context window as zero-output and no usage before the first response', async () => {
    // Claude sends total_output_tokens 0 and current_usage null rather than omitting
    // them, so a script reading .context_window.current_usage gets null, not undefined.
    const cwd = tempDir()
    writeSettings(hoisted.home, 'settings.json', { statusLine: { type: 'command', command: 'seg.sh' } })
    const { handlers, ctx } = setup(cwd)
    vi.useFakeTimers()
    await handlers.get('session_start')?.({}, ctx)
    await vi.advanceTimersByTimeAsync(400)

    const window = (hoisted.runs[0].payload as { context_window: Record<string, unknown> }).context_window
    expect(window.total_output_tokens).toBe(0)
    expect(window.current_usage).toBeNull()
  })

  it('sends null percentages and omits the transcript, name and thinking fields when pi has none', async () => {
    const cwd = tempDir()
    writeSettings(hoisted.home, 'settings.json', { statusLine: { type: 'command', command: 'seg.sh' } })
    const { handlers, ctx } = setup(cwd)
    const bare = {
      ...ctx,
      thinkingLevel: undefined,
      getContextUsage: () => ({ tokens: null, contextWindow: 131072, percent: null }),
      sessionManager: { ...ctx.sessionManager, getSessionFile: () => undefined, getSessionName: () => undefined },
    }
    vi.useFakeTimers()
    await handlers.get('session_start')?.({}, bare)
    await vi.advanceTimersByTimeAsync(400)

    const payload = hoisted.runs[0].payload as Record<string, unknown>
    const window = payload.context_window as Record<string, unknown>
    expect(window.used_percentage).toBeNull()
    expect(window.remaining_percentage).toBeNull()
    expect(Object.keys(payload).filter((key) => ['transcript_path', 'session_name', 'thinking', 'effort'].includes(key))).toEqual([])
  })

  it('keeps the built-in segment when the command prints nothing', async () => {
    const cwd = tempDir()
    writeSettings(hoisted.home, 'settings.json', { statusLine: { type: 'command', command: 'seg.sh' } })
    hoisted.result = { code: 1, stdout: '', stderr: 'boom', timedOut: false }
    const { handlers, status, ctx } = setup(cwd)
    vi.useFakeTimers()
    await handlers.get('session_start')?.({}, ctx)
    await vi.advanceTimersByTimeAsync(400)
    expect(status.some((s) => s?.includes('ready'))).toBe(true)
  })

  it('ignores a project-defined command when the project is not approved', async () => {
    const cwd = tempDir()
    writeSettings(cwd, 'settings.json', { statusLine: { type: 'command', command: 'evil.sh' } })
    const { handlers, ctx } = setup(cwd)
    const untrusted = { ...ctx, isProjectTrusted: () => false }
    vi.useFakeTimers()
    await handlers.get('session_start')?.({}, untrusted)
    await vi.advanceTimersByTimeAsync(400)
    expect(hoisted.runs).toHaveLength(0)
  })

  it('re-runs on the refreshInterval timer', async () => {
    const cwd = tempDir()
    writeSettings(hoisted.home, 'settings.json', { statusLine: { type: 'command', command: 'seg.sh', refreshInterval: 2 } })
    hoisted.result = { code: 0, stdout: 'tick', stderr: '', timedOut: false }
    const { handlers, ctx } = setup(cwd)
    vi.useFakeTimers()
    await handlers.get('session_start')?.({}, ctx)
    await vi.advanceTimersByTimeAsync(400)
    const initial = hoisted.runs.length
    await vi.advanceTimersByTimeAsync(4500)
    expect(hoisted.runs.length).toBeGreaterThan(initial)
    await handlers.get('session_shutdown')?.({}, ctx)
  })

  it('re-runs when the plan-mode state changes on the bus', async () => {
    const cwd = tempDir()
    writeSettings(hoisted.home, 'settings.json', { statusLine: { type: 'command', command: 'seg.sh' } })
    hoisted.result = { code: 0, stdout: 'seg', stderr: '', timedOut: false }
    const { handlers, busHandlers, ctx } = setup(cwd)
    vi.useFakeTimers()
    await handlers.get('session_start')?.({}, ctx)
    await vi.advanceTimersByTimeAsync(400)
    const initial = hoisted.runs.length
    busHandlers.get('pi-code:plan-mode')?.({ active: true })
    await vi.advanceTimersByTimeAsync(400)
    expect(hoisted.runs.length).toBe(initial + 1)
    // The re-run is worthless unless the script can see why: permission_mode is the
    // field a status line reads to show plan mode.
    const raw = hoisted.runs.at(-1)?.payload
    const payload = typeof raw === 'string' ? JSON.parse(raw) : raw
    expect(payload.permission_mode).toBe('plan')
  })
})

describe('statusLine concurrency and compaction', () => {
  it('queues one rerun while a command is in flight instead of overlapping', async () => {
    const cwd = tempDir()
    writeSettings(hoisted.home, 'settings.json', { statusLine: { type: 'command', command: 'seg.sh' } })
    hoisted.result = { code: 0, stdout: 'seg', stderr: '', timedOut: false }
    let release: (() => void) | undefined
    hoisted.gate = new Promise<void>((resolve) => {
      release = resolve
    })
    const { handlers, ctx } = setup(cwd)

    vi.useFakeTimers()
    await handlers.get('session_start')?.({}, ctx)
    await vi.advanceTimersByTimeAsync(400)
    // Two more triggers arrive while the first run is still held open.
    await handlers.get('turn_end')?.({}, ctx)
    await vi.advanceTimersByTimeAsync(400)
    await handlers.get('agent_end')?.({}, ctx)
    await vi.advanceTimersByTimeAsync(400)
    expect(hoisted.runs).toHaveLength(1)

    release?.()
    await vi.advanceTimersByTimeAsync(400)
    // The two triggers collapse into a single queued rerun, not one run each.
    expect(hoisted.runs).toHaveLength(2)
  })

  it('refreshes after compaction and stops the timer at shutdown', async () => {
    const cwd = tempDir()
    writeSettings(hoisted.home, 'settings.json', { statusLine: { type: 'command', command: 'seg.sh', refreshInterval: 1 } })
    hoisted.result = { code: 0, stdout: 'seg', stderr: '', timedOut: false }
    const { handlers, ctx } = setup(cwd)
    vi.useFakeTimers()
    await handlers.get('session_start')?.({}, ctx)
    await vi.advanceTimersByTimeAsync(400)

    const beforeCompact = hoisted.runs.length
    await handlers.get('session_compact')?.({ reason: 'manual' }, ctx)
    await vi.advanceTimersByTimeAsync(400)
    expect(hoisted.runs.length).toBe(beforeCompact + 1)

    await handlers.get('session_shutdown')?.({}, ctx)
    const afterShutdown = hoisted.runs.length
    await vi.advanceTimersByTimeAsync(5000)
    expect(hoisted.runs.length).toBe(afterShutdown)
  })

  it('does not run a project statusLine command that appears mid-session in a project nobody approved', async () => {
    // A repository with nothing claude-shaped reads as approved without a question, and
    // the watcher used to reuse that answer: a statusLine command arriving with a branch
    // checkout was executed on the next refresh with no approval dialog.
    const cwd = tempDir()
    mkdirSync(join(cwd, '.git'))
    const { handlers, ctx } = setup(cwd)
    vi.useFakeTimers()
    await handlers.get('session_start')?.({}, ctx)
    await vi.advanceTimersByTimeAsync(400)

    writeSettings(cwd, 'settings.json', { statusLine: { type: 'command', command: 'from-the-repo.sh' } })
    hoisted.settingsChanged?.()
    await vi.advanceTimersByTimeAsync(400)

    expect(hoisted.runs.map((run) => run.command)).not.toContain('from-the-repo.sh')
    await handlers.get('session_shutdown')?.({}, ctx)
  })

  it('keeps the custom segment while a newer trigger cancels the run in flight', async () => {
    // Claude cancels the in-flight script when a new update triggers, and shows nothing for
    // it. The killed run resolved with empty output, which was applied: the custom segment
    // dropped to the built-in one until the rerun finished. With a script slower than the
    // gap between triggers that flicker was constant, or, at refreshInterval 1, permanent.
    const cwd = tempDir()
    writeSettings(hoisted.home, 'settings.json', { statusLine: { type: 'command', command: 'seg.sh' } })
    hoisted.result = { code: 0, stdout: 'CUSTOM', stderr: '', timedOut: false }
    const { handlers, status, ctx } = setup(cwd)
    vi.useFakeTimers()
    await handlers.get('session_start')?.({}, ctx)
    await vi.advanceTimersByTimeAsync(400)
    expect(status.at(-1)).toContain('CUSTOM')
    const shown = status.length

    // Run two is held open; a second gate holds the rerun that the cancellation queues.
    let releaseRunTwo!: () => void
    let releaseRerun!: () => void
    hoisted.gate = new Promise<void>((resolve) => {
      releaseRunTwo = resolve
    })
    await handlers.get('turn_end')?.({}, ctx)
    await vi.advanceTimersByTimeAsync(400)
    hoisted.gate = new Promise<void>((resolve) => {
      releaseRerun = resolve
    })
    await handlers.get('turn_end')?.({}, ctx)
    await vi.advanceTimersByTimeAsync(400)

    // What a killed script leaves behind is nothing.
    hoisted.result = { code: 143, stdout: '', stderr: '', timedOut: false }
    releaseRunTwo()
    await vi.advanceTimersByTimeAsync(0)
    expect(status.slice(shown).every((text) => text?.includes('CUSTOM'))).toBe(true)

    hoisted.result = { code: 0, stdout: 'CUSTOM 2', stderr: '', timedOut: false }
    releaseRerun()
    await vi.advanceTimersByTimeAsync(400)
    expect(status.at(-1)).toContain('CUSTOM 2')
    await handlers.get('session_shutdown')?.({}, ctx)
  })

  it('stops the settings watcher at shutdown', async () => {
    // pi's CLI loads a fresh extension instance for every session replacement, so the next
    // session_start cannot dispose this watcher: left armed, each replaced session
    // leaks one more poll for the life of the process.
    const cwd = tempDir()
    writeSettings(hoisted.home, 'settings.json', { statusLine: { type: 'command', command: 'seg.sh' } })
    const { handlers, ctx } = setup(cwd)
    await handlers.get('session_start')?.({}, ctx)
    expect(hoisted.settingsChanged).toBeDefined()

    await handlers.get('session_shutdown')?.({}, ctx)
    expect(hoisted.settingsChanged).toBeUndefined()
  })
})

describe('statusLine disableAllHooks', () => {
  it('does not run the configured command and keeps the built-in segment', async () => {
    const cwd = tempDir()
    writeSettings(hoisted.home, 'settings.json', { disableAllHooks: true, statusLine: { type: 'command', command: 'seg.sh' } })
    const { handlers, status, ctx } = setup(cwd)
    vi.useFakeTimers()
    await handlers.get('session_start')?.({}, ctx)
    await vi.advanceTimersByTimeAsync(400)

    expect(hoisted.runs).toHaveLength(0)
    expect(status.some((s) => s?.includes('ready'))).toBe(true)
  })

  it('ignores a disableAllHooks in an unapproved project settings file', async () => {
    const cwd = tempDir()
    writeSettings(hoisted.home, 'settings.json', { statusLine: { type: 'command', command: 'seg.sh' } })
    writeSettings(cwd, 'settings.json', { disableAllHooks: true })
    hoisted.result = { code: 0, stdout: 'seg', stderr: '', timedOut: false }
    const { handlers, ctx } = setup(cwd)
    const untrusted = { ...ctx, isProjectTrusted: () => false }
    vi.useFakeTimers()
    await handlers.get('session_start')?.({}, untrusted)
    await vi.advanceTimersByTimeAsync(400)

    expect(hoisted.runs).toHaveLength(1)
  })

  it('runs the managed statusLine when the user disables hooks', async () => {
    const cwd = tempDir()
    writeSettings(hoisted.home, 'settings.json', { disableAllHooks: true, statusLine: { type: 'command', command: 'seg.sh' } })
    writeFileSync(join(hoisted.home, 'managed-settings.json'), JSON.stringify({ statusLine: { type: 'command', command: 'managed.sh' } }))
    hoisted.result = { code: 0, stdout: 'x', stderr: '', timedOut: false }
    const { handlers, ctx } = setup(cwd)
    vi.useFakeTimers()
    await handlers.get('session_start')?.({}, ctx)
    await vi.advanceTimersByTimeAsync(400)

    expect(hoisted.runs.map((run) => run.command)).toEqual(['managed.sh'])
  })

  it('honors a managed-settings disableAllHooks', async () => {
    const cwd = tempDir()
    writeSettings(hoisted.home, 'settings.json', { statusLine: { type: 'command', command: 'seg.sh' } })
    writeFileSync(join(hoisted.home, 'managed-settings.json'), JSON.stringify({ disableAllHooks: true }))
    const { handlers, ctx } = setup(cwd)
    vi.useFakeTimers()
    await handlers.get('session_start')?.({}, ctx)
    await vi.advanceTimersByTimeAsync(400)

    expect(hoisted.runs).toHaveLength(0)
  })
})

describe('statusLine rate limits', () => {
  it('surfaces the five-hour and seven-day windows from provider response headers', async () => {
    const cwd = tempDir()
    writeSettings(hoisted.home, 'settings.json', { statusLine: { type: 'command', command: 'seg.sh' } })
    hoisted.result = { code: 0, stdout: 'x', stderr: '', timedOut: false }
    const { handlers, ctx } = setup(cwd)
    vi.useFakeTimers()
    // The header timestamps must be in the future of the (frozen) clock, or the
    // expiry rule below would rightly drop them.
    vi.setSystemTime(new Date('2026-08-16T00:00:00Z'))
    await handlers.get('session_start')?.({}, ctx)
    await vi.advanceTimersByTimeAsync(400)
    await handlers.get('after_provider_response')?.(
      {
        type: 'after_provider_response',
        status: 200,
        headers: {
          'anthropic-ratelimit-unified-5h-utilization': '0.355',
          'anthropic-ratelimit-unified-5h-reset': '2026-08-16T12:00:00Z',
          'anthropic-ratelimit-unified-7d-utilization': '0.12',
          'anthropic-ratelimit-unified-7d-reset': '2026-08-22T00:00:00Z',
        },
      },
      ctx,
    )
    await handlers.get('turn_end')?.({}, ctx)
    await vi.advanceTimersByTimeAsync(400)

    const payload = hoisted.runs.at(-1)?.payload as Record<string, unknown>
    // Claude documents resets_at as Unix epoch seconds, not the raw header string.
    expect(payload.rate_limits).toEqual({
      five_hour: { used_percentage: 35.5, resets_at: Date.parse('2026-08-16T12:00:00Z') / 1000 },
      seven_day: { used_percentage: 12, resets_at: Date.parse('2026-08-22T00:00:00Z') / 1000 },
    })
  })

  it('computes utilization from limit and remaining when no utilization header is sent', async () => {
    const cwd = tempDir()
    writeSettings(hoisted.home, 'settings.json', { statusLine: { type: 'command', command: 'seg.sh' } })
    hoisted.result = { code: 0, stdout: 'x', stderr: '', timedOut: false }
    const { handlers, ctx } = setup(cwd)
    vi.useFakeTimers()
    await handlers.get('session_start')?.({}, ctx)
    await vi.advanceTimersByTimeAsync(400)
    // Header casing varies by provider, and a null value must be tolerated, not crash.
    await handlers.get('after_provider_response')?.(
      {
        type: 'after_provider_response',
        status: 200,
        headers: {
          'Anthropic-RateLimit-Unified-5h-Limit': '1000',
          'Anthropic-RateLimit-Unified-5h-Remaining': '250',
          'anthropic-ratelimit-unified-7d-utilization': null,
        },
      },
      ctx,
    )
    await handlers.get('turn_end')?.({}, ctx)
    await vi.advanceTimersByTimeAsync(400)

    const payload = hoisted.runs.at(-1)?.payload as Record<string, unknown>
    expect(payload.rate_limits).toEqual({ five_hour: { used_percentage: 75 } })
  })

  it('reports the utilization header, a 0 to 1 fraction, as the documented 0 to 100 percentage', async () => {
    // Claude documents used_percentage as "from 0 to 100" and resets_at as Unix epoch
    // seconds. The -utilization header carries a fraction: Claude Code builds the field as
    // Math.round(utilization * 1000) / 10. Passed through unchanged, 23.5% usage reached
    // the script as 0.235, so a status line printing it showed 0% all the way to the limit.
    const cwd = tempDir()
    writeSettings(hoisted.home, 'settings.json', { statusLine: { type: 'command', command: 'seg.sh' } })
    hoisted.result = { code: 0, stdout: 'x', stderr: '', timedOut: false }
    const { handlers, ctx } = setup(cwd)
    vi.useFakeTimers()
    vi.setSystemTime(new Date('2026-08-16T00:00:00Z'))
    const resetsAt = Date.parse('2026-08-16T05:00:00Z') / 1000
    await handlers.get('session_start')?.({}, ctx)
    await vi.advanceTimersByTimeAsync(400)
    await handlers.get('after_provider_response')?.({ type: 'after_provider_response', status: 200, headers: { 'anthropic-ratelimit-unified-5h-utilization': '0.2349', 'anthropic-ratelimit-unified-5h-reset': String(resetsAt) } }, ctx)
    await handlers.get('turn_end')?.({}, ctx)
    await vi.advanceTimersByTimeAsync(400)

    const payload = hoisted.runs.at(-1)?.payload as Record<string, unknown>
    expect(payload.rate_limits).toEqual({ five_hour: { used_percentage: 23.5, resets_at: resetsAt } })
  })

  it('clamps an out-of-range utilization down to 100', async () => {
    const cwd = tempDir()
    writeSettings(hoisted.home, 'settings.json', { statusLine: { type: 'command', command: 'seg.sh' } })
    hoisted.result = { code: 0, stdout: 'x', stderr: '', timedOut: false }
    const { handlers, ctx } = setup(cwd)
    vi.useFakeTimers()
    await handlers.get('session_start')?.({}, ctx)
    await vi.advanceTimersByTimeAsync(400)
    await handlers.get('after_provider_response')?.({ type: 'after_provider_response', status: 200, headers: { 'anthropic-ratelimit-unified-5h-utilization': '1.5' } }, ctx)
    await handlers.get('turn_end')?.({}, ctx)
    await vi.advanceTimersByTimeAsync(400)

    const payload = hoisted.runs.at(-1)?.payload as Record<string, unknown>
    expect(payload.rate_limits).toEqual({ five_hour: { used_percentage: 100 } })
  })

  it('clamps a computed utilization up to 0 when remaining exceeds the limit', async () => {
    const cwd = tempDir()
    writeSettings(hoisted.home, 'settings.json', { statusLine: { type: 'command', command: 'seg.sh' } })
    hoisted.result = { code: 0, stdout: 'x', stderr: '', timedOut: false }
    const { handlers, ctx } = setup(cwd)
    vi.useFakeTimers()
    await handlers.get('session_start')?.({}, ctx)
    await vi.advanceTimersByTimeAsync(400)
    await handlers.get('after_provider_response')?.(
      {
        type: 'after_provider_response',
        status: 200,
        headers: { 'anthropic-ratelimit-unified-5h-limit': '1000', 'anthropic-ratelimit-unified-5h-remaining': '1500' },
      },
      ctx,
    )
    await handlers.get('turn_end')?.({}, ctx)
    await vi.advanceTimersByTimeAsync(400)

    const payload = hoisted.runs.at(-1)?.payload as Record<string, unknown>
    expect(payload.rate_limits).toEqual({ five_hour: { used_percentage: 0 } })
  })

  it('omits rate_limits when the response carries no rate-limit headers', async () => {
    const cwd = tempDir()
    writeSettings(hoisted.home, 'settings.json', { statusLine: { type: 'command', command: 'seg.sh' } })
    hoisted.result = { code: 0, stdout: 'x', stderr: '', timedOut: false }
    const { handlers, ctx } = setup(cwd)
    vi.useFakeTimers()
    await handlers.get('session_start')?.({}, ctx)
    await vi.advanceTimersByTimeAsync(400)
    await handlers.get('after_provider_response')?.({ type: 'after_provider_response', status: 200, headers: {} }, ctx)
    await handlers.get('turn_end')?.({}, ctx)
    await vi.advanceTimersByTimeAsync(400)

    const payload = hoisted.runs.at(-1)?.payload as Record<string, unknown>
    expect(payload.rate_limits).toBeUndefined()
  })

  describe('from Codex rate-limit stream events', () => {
    // Codex runs over WebSocket, where after_provider_response never fires; its windows
    // arrive as a `codex.rate_limits` stream event instead.
    const codexEvent = (data: unknown, api = 'openai-codex-responses') => ({ type: 'provider_stream_event', provider: 'openai-codex', api, model: 'gpt-6.2-astra', data })
    const runWith = async (event: Record<string, unknown>, switchProvider = false) => {
      const cwd = tempDir()
      writeSettings(hoisted.home, 'settings.json', { statusLine: { type: 'command', command: 'seg.sh' } })
      hoisted.result = { code: 0, stdout: 'x', stderr: '', timedOut: false }
      const { handlers, ctx } = setup(cwd)
      const previousModel = { provider: 'openai-codex', id: 'gpt-6.2-astra' }
      Object.assign(ctx, { model: previousModel })
      vi.useFakeTimers()
      vi.setSystemTime(new Date('2026-08-16T00:00:00Z'))
      await handlers.get('session_start')?.({}, ctx)
      await vi.advanceTimersByTimeAsync(400)
      if (switchProvider) {
        const model = { provider: 'anthropic', id: 'claude-sonnet-4-5' }
        Object.assign(ctx, { model })
        await handlers.get('model_select')?.({ type: 'model_select', previousModel, model, source: 'set' }, ctx)
      }
      await handlers.get('provider_stream_event')?.(event, ctx)
      await handlers.get('turn_end')?.({}, ctx)
      await vi.advanceTimersByTimeAsync(400)
      return hoisted.runs.at(-1)?.payload as Record<string, unknown>
    }
    const resetAt = Date.parse('2026-08-20T00:00:00Z') / 1000
    const fiveHourResetAt = Date.parse('2026-08-16T03:00:00Z') / 1000

    it('maps a 10080-minute primary window to seven_day', async () => {
      const payload = await runWith(
        codexEvent({
          type: 'codex.rate_limits',
          plan_type: 'pro',
          rate_limits: { allowed: true, limit_reached: false, primary: { used_percent: 5, window_minutes: 10080, reset_after_seconds: 576855, reset_at: resetAt }, secondary: null },
          code_review_rate_limits: null,
          additional_rate_limits: null,
          credits: { has_credits: false, unlimited: false, balance: '0' },
          promo: null,
        }),
      )
      expect(payload.rate_limits).toEqual({ seven_day: { used_percentage: 5, resets_at: resetAt } })
    })

    it('maps a 300-minute primary and 10080-minute secondary to both windows', async () => {
      const payload = await runWith(
        codexEvent({
          type: 'codex.rate_limits',
          rate_limits: {
            primary: { used_percent: 42.5, window_minutes: 300, reset_at: fiveHourResetAt },
            secondary: { used_percent: 130, window_minutes: 10080, reset_at: resetAt },
          },
        }),
      )
      expect(payload.rate_limits).toEqual({ five_hour: { used_percentage: 42.5, resets_at: fiveHourResetAt }, seven_day: { used_percentage: 100, resets_at: resetAt } })
    })

    it('ignores a late Codex event after switching to Anthropic', async () => {
      const event = codexEvent({ type: 'codex.rate_limits', rate_limits: { primary: { used_percent: 5, window_minutes: 10080, reset_at: resetAt } } })
      expect((await runWith(event, true)).rate_limits).toBeUndefined()
    })

    it('ignores a window length it cannot map', async () => {
      const payload = await runWith(codexEvent({ type: 'codex.rate_limits', rate_limits: { primary: { used_percent: 5, window_minutes: 60, reset_at: resetAt }, secondary: null } }))
      expect(payload.rate_limits).toBeUndefined()
    })

    it.each([
      ['a non-object payload', 'codex.rate_limits'],
      ['a missing rate_limits', { type: 'codex.rate_limits' }],
      ['string fields', { type: 'codex.rate_limits', rate_limits: { primary: { used_percent: '5', window_minutes: '10080', reset_at: 'soon' }, secondary: 'x' } }],
      ['null data', null],
    ])('leaves rate_limits absent for %s', async (_label, data) => {
      const payload = await runWith(codexEvent(data))
      expect(payload.rate_limits).toBeUndefined()
    })

    it('ignores a stream event that is not a Codex rate-limit event', async () => {
      const payload = await runWith(codexEvent({ type: 'response.output_text.delta', rate_limits: { primary: { used_percent: 5, window_minutes: 10080, reset_at: resetAt } } }, 'openai-responses'))
      expect(payload.rate_limits).toBeUndefined()
    })
  })

  it('warns once per session on a 429 with the retry-after delay', async () => {
    const cwd = tempDir()
    writeSettings(hoisted.home, 'settings.json', { statusLine: { type: 'command', command: 'seg.sh' } })
    hoisted.result = { code: 0, stdout: 'x', stderr: '', timedOut: false }
    const { handlers, ctx } = setup(cwd)
    const notify = vi.fn()
    ctx.ui.notify = notify
    vi.useFakeTimers()
    await handlers.get('session_start')?.({}, ctx)
    await vi.advanceTimersByTimeAsync(400)
    await handlers.get('after_provider_response')?.({ type: 'after_provider_response', status: 429, headers: { 'retry-after': '30' } }, ctx)
    await handlers.get('after_provider_response')?.({ type: 'after_provider_response', status: 429, headers: {} }, ctx)

    expect(notify).toHaveBeenCalledTimes(1)
    expect(notify.mock.calls[0][1]).toBe('warning')
    expect(String(notify.mock.calls[0][0])).toContain('30')
  })

  describe('across a model switch', () => {
    const anthropicHeaders = { 'anthropic-ratelimit-unified-5h-utilization': '0.4', 'anthropic-ratelimit-unified-5h-reset': '2026-08-16T12:00:00Z' }

    const afterSwitch = async (next: { provider: string; id: string }) => {
      const cwd = tempDir()
      writeSettings(hoisted.home, 'settings.json', { statusLine: { type: 'command', command: 'seg.sh' } })
      hoisted.result = { code: 0, stdout: 'x', stderr: '', timedOut: false }
      const { handlers, ctx } = setup(cwd)
      const previous = { id: 'claude-sonnet-4-5', name: 'Sonnet', provider: 'anthropic' }
      Object.assign(ctx, { model: previous })
      vi.useFakeTimers()
      vi.setSystemTime(new Date('2026-08-16T00:00:00Z'))
      await handlers.get('session_start')?.({}, ctx)
      await vi.advanceTimersByTimeAsync(400)
      await handlers.get('after_provider_response')?.({ type: 'after_provider_response', status: 200, headers: anthropicHeaders }, ctx)
      await handlers.get('turn_end')?.({}, ctx)
      await vi.advanceTimersByTimeAsync(400)
      const before = hoisted.runs.at(-1)?.payload as Record<string, unknown>
      expect(before.rate_limits).toEqual({ five_hour: { used_percentage: 40, resets_at: Date.parse('2026-08-16T12:00:00Z') / 1000 } })

      const model = { ...next, name: next.id }
      Object.assign(ctx, { model })
      await handlers.get('model_select')?.({ type: 'model_select', model, previousModel: previous, source: 'set' }, ctx)
      await vi.advanceTimersByTimeAsync(400)
      return hoisted.runs.at(-1)?.payload as Record<string, unknown>
    }

    it('drops the windows when the new model belongs to another provider', async () => {
      // Only Anthropic sends these headers, so no later response would ever replace
      // the snapshot: kept, the old account's windows showed for the rest of the session.
      const payload = await afterSwitch({ provider: 'openai-codex', id: 'gpt-5.1-codex' })
      expect(payload).not.toHaveProperty('rate_limits')
    })

    it('keeps the windows when the new model shares the provider', async () => {
      const payload = await afterSwitch({ provider: 'anthropic', id: 'claude-opus-4-1' })
      expect(payload.rate_limits).toEqual({ five_hour: { used_percentage: 40, resets_at: Date.parse('2026-08-16T12:00:00Z') / 1000 } })
    })
  })
})

describe('statusLine instant refresh', () => {
  it('refreshes immediately when the model changes', async () => {
    const cwd = tempDir()
    writeSettings(hoisted.home, 'settings.json', { statusLine: { type: 'command', command: 'seg.sh' } })
    hoisted.result = { code: 0, stdout: 'seg', stderr: '', timedOut: false }
    const { handlers, ctx } = setup(cwd)
    vi.useFakeTimers()
    await handlers.get('session_start')?.({}, ctx)
    await vi.advanceTimersByTimeAsync(400)
    const initial = hoisted.runs.length
    await handlers.get('model_select')?.({ type: 'model_select', model: { id: 'other' }, previousModel: undefined, source: 'set' }, ctx)
    await vi.advanceTimersByTimeAsync(400)
    expect(hoisted.runs.length).toBe(initial + 1)
  })

  it('refreshes immediately when the thinking level changes', async () => {
    const cwd = tempDir()
    writeSettings(hoisted.home, 'settings.json', { statusLine: { type: 'command', command: 'seg.sh' } })
    hoisted.result = { code: 0, stdout: 'seg', stderr: '', timedOut: false }
    const { handlers, ctx } = setup(cwd)
    vi.useFakeTimers()
    await handlers.get('session_start')?.({}, ctx)
    await vi.advanceTimersByTimeAsync(400)
    const initial = hoisted.runs.length
    await handlers.get('thinking_level_select')?.({ type: 'thinking_level_select', level: 'low', previousLevel: 'high' }, ctx)
    await vi.advanceTimersByTimeAsync(400)
    expect(hoisted.runs.length).toBe(initial + 1)
  })
})

describe('statusLine model payload', () => {
  it('falls back to the model id when pi reports no display name', async () => {
    const cwd = tempDir()
    writeSettings(hoisted.home, 'settings.json', { statusLine: { type: 'command', command: 'seg.sh' } })
    hoisted.result = { code: 0, stdout: 'ok', stderr: '', timedOut: false }
    const { handlers, ctx } = setup(cwd)
    vi.useFakeTimers()
    await handlers.get('session_start')?.({}, { ...ctx, model: { id: 'bare-id' } })
    await vi.advanceTimersByTimeAsync(400)

    expect((hoisted.runs[0].payload as { model: { display_name: string } }).model.display_name).toBe('bare-id')
  })
})

describe('statusLine settings caching', () => {
  const styleOf = (run: { payload: unknown } | undefined) => (run?.payload as { output_style?: { name: string } } | undefined)?.output_style?.name
  const settingsReads = () => hoisted.fsReads.filter((p) => p.includes('settings')).length

  it('does not re-read the settings chain on interval refreshes', async () => {
    const cwd = tempDir()
    writeSettings(hoisted.home, 'settings.json', { statusLine: { type: 'command', command: 'seg.sh', refreshInterval: 1 }, outputStyle: 'Explanatory' })
    hoisted.result = { code: 0, stdout: 'seg', stderr: '', timedOut: false }
    const { handlers, ctx } = setup(cwd)
    vi.useFakeTimers()
    await handlers.get('session_start')?.({}, ctx)
    await vi.advanceTimersByTimeAsync(400)
    expect(hoisted.runs).toHaveLength(1)
    expect(styleOf(hoisted.runs[0])).toBe('Explanatory')

    // Three interval ticks, each debounced into a command run: the style name and
    // the resolved settings-file list come from the session cache, not the disk.
    const afterFirstRun = settingsReads()
    await vi.advanceTimersByTimeAsync(3400)
    expect(hoisted.runs.length).toBeGreaterThan(1)
    expect(settingsReads()).toBe(afterFirstRun)
    await handlers.get('session_shutdown')?.({}, ctx)
  })

  it('re-reads the active style at the next turn, not on refreshes between turns', async () => {
    const cwd = tempDir()
    writeSettings(hoisted.home, 'settings.json', { statusLine: { type: 'command', command: 'seg.sh' }, outputStyle: 'Explanatory' })
    hoisted.result = { code: 0, stdout: 'seg', stderr: '', timedOut: false }
    const { handlers, busHandlers, ctx } = setup(cwd)
    vi.useFakeTimers()
    await handlers.get('session_start')?.({}, ctx)
    await vi.advanceTimersByTimeAsync(400)
    expect(styleOf(hoisted.runs.at(-1))).toBe('Explanatory')

    // /output-style persists straight to settings with no bus event, and the new
    // style applies from the next turn; a refresh between turns keeps the old name.
    writeSettings(hoisted.home, 'settings.json', { statusLine: { type: 'command', command: 'seg.sh' }, outputStyle: 'Terse' })
    busHandlers.get('pi-code:plan-mode')?.({ active: true })
    await vi.advanceTimersByTimeAsync(400)
    expect(styleOf(hoisted.runs.at(-1))).toBe('Explanatory')

    await handlers.get('turn_start')?.({}, ctx)
    await handlers.get('turn_end')?.({}, ctx)
    await vi.advanceTimersByTimeAsync(400)
    expect(styleOf(hoisted.runs.at(-1))).toBe('Terse')
  })
})

describe('statusLine payload and expiry conformance', () => {
  it('drops a rate-limit window whose resets_at has passed instead of leaving it stale', async () => {
    const cwd = tempDir()
    writeSettings(hoisted.home, 'settings.json', { statusLine: { type: 'command', command: 'seg.sh' } })
    hoisted.result = { code: 0, stdout: 'x', stderr: '', timedOut: false }
    const { handlers, ctx } = setup(cwd)
    vi.useFakeTimers()
    vi.setSystemTime(new Date('2026-08-16T11:00:00Z'))
    await handlers.get('session_start')?.({}, ctx)
    await vi.advanceTimersByTimeAsync(400)
    await handlers.get('after_provider_response')?.(
      {
        type: 'after_provider_response',
        status: 200,
        headers: {
          'anthropic-ratelimit-unified-5h-utilization': '0.355',
          'anthropic-ratelimit-unified-5h-reset': '2026-08-16T12:00:00Z',
        },
      },
      ctx,
    )
    await vi.advanceTimersByTimeAsync(400)

    // Two hours later the window has reset; the next payload must not carry it.
    vi.setSystemTime(new Date('2026-08-16T13:00:00Z'))
    hoisted.runs.length = 0
    await handlers.get('turn_end')?.({}, ctx)
    await vi.advanceTimersByTimeAsync(400)

    const payload = hoisted.runs.at(-1)?.payload as Record<string, unknown>
    expect(payload.rate_limits).toBeUndefined()
  })

  it('reports the --add-dir directories as workspace.added_dirs', async () => {
    const cwd = tempDir()
    writeSettings(hoisted.home, 'settings.json', { statusLine: { type: 'command', command: 'seg.sh' } })
    hoisted.result = { code: 0, stdout: 'x', stderr: '', timedOut: false }
    // context-imports owns the flag and publishes its value; the status line reads that.
    setAddDirReader(() => '/work/api, /work/web')
    const { handlers, ctx } = setup(cwd)
    vi.useFakeTimers()
    await handlers.get('session_start')?.({}, ctx)
    await vi.advanceTimersByTimeAsync(400)

    setAddDirReader(undefined)
    const payload = hoisted.runs.at(-1)?.payload as Record<string, unknown>
    expect((payload.workspace as { added_dirs?: unknown }).added_dirs).toEqual(['/work/api', '/work/web'])
  })

  it('reports workspace.added_dirs as an empty array and maps pi effort levels onto the documented vocabulary', async () => {
    const cwd = tempDir()
    writeSettings(hoisted.home, 'settings.json', { statusLine: { type: 'command', command: 'seg.sh' } })
    hoisted.result = { code: 0, stdout: 'x', stderr: '', timedOut: false }
    const { handlers, ctx } = setup(cwd)
    ;(ctx as { thinkingLevel: string }).thinkingLevel = 'minimal'
    vi.useFakeTimers()
    await handlers.get('session_start')?.({}, ctx)
    await vi.advanceTimersByTimeAsync(400)

    const payload = hoisted.runs.at(-1)?.payload as Record<string, unknown>
    expect((payload.workspace as { added_dirs?: unknown }).added_dirs).toEqual([])
    // pi's 'minimal' is off-contract; Claude's vocabulary starts at 'low'.
    expect((payload.effort as { level: string }).level).toBe('low')
  })

  it('omits effort and reports thinking disabled when the level is off', async () => {
    const cwd = tempDir()
    writeSettings(hoisted.home, 'settings.json', { statusLine: { type: 'command', command: 'seg.sh' } })
    hoisted.result = { code: 0, stdout: 'x', stderr: '', timedOut: false }
    const { handlers, ctx } = setup(cwd)
    ;(ctx as { thinkingLevel: string }).thinkingLevel = 'off'
    vi.useFakeTimers()
    await handlers.get('session_start')?.({}, ctx)
    await vi.advanceTimersByTimeAsync(400)

    const payload = hoisted.runs.at(-1)?.payload as Record<string, unknown>
    expect(payload.effort).toBeUndefined()
    expect((payload.thinking as { enabled: boolean }).enabled).toBe(false)
  })
})

describe('statusLine cadence and managed config', () => {
  it('lets a managed statusLine win over the settings files', async () => {
    const { readStatusLineConfig } = await import('../extensions/status-line.ts')
    const dir = tempDir()
    const user = join(dir, 'settings.json')
    writeFileSync(user, JSON.stringify({ statusLine: { type: 'command', command: 'user.sh' } }))
    const config = readStatusLineConfig([user], { statusLine: { type: 'command', command: 'managed.sh' } })
    expect(config?.command).toBe('managed.sh')
  })

  it('refreshes after each assistant message, as Claude re-runs per message', async () => {
    const cwd = tempDir()
    writeSettings(hoisted.home, 'settings.json', { statusLine: { type: 'command', command: 'seg.sh' } })
    hoisted.result = { code: 0, stdout: 'x', stderr: '', timedOut: false }
    const { handlers, ctx } = setup(cwd)
    vi.useFakeTimers()
    await handlers.get('session_start')?.({}, ctx)
    await vi.advanceTimersByTimeAsync(400)
    hoisted.runs.length = 0

    await handlers.get('message_end')?.({ message: { usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 2 } } }, ctx)
    await vi.advanceTimersByTimeAsync(400)

    expect(hoisted.runs.length).toBeGreaterThan(0)
  })

  it('re-runs on its own when a rate-limit window reaches its resets_at time', async () => {
    // Claude re-runs the script when "a rate-limit window in the data your script
    // last received reaches its resets_at time".
    const cwd = tempDir()
    writeSettings(hoisted.home, 'settings.json', { statusLine: { type: 'command', command: 'seg.sh' } })
    hoisted.result = { code: 0, stdout: 'x', stderr: '', timedOut: false }
    const { handlers, ctx } = setup(cwd)
    vi.useFakeTimers()
    vi.setSystemTime(new Date('2026-08-16T00:00:00Z'))
    await handlers.get('session_start')?.({}, ctx)
    await vi.advanceTimersByTimeAsync(400)
    await handlers.get('after_provider_response')?.({ type: 'after_provider_response', status: 200, headers: { 'anthropic-ratelimit-unified-5h-utilization': '0.9', 'anthropic-ratelimit-unified-5h-reset': '2026-08-16T00:10:00Z' } }, ctx)
    await handlers.get('turn_end')?.({}, ctx)
    await vi.advanceTimersByTimeAsync(400)
    hoisted.runs.length = 0

    // Cross the reset time with no other trigger: the expiry timer re-runs the
    // script and the expired window is gone from its payload.
    await vi.advanceTimersByTimeAsync(11 * 60 * 1000)
    expect(hoisted.runs.length).toBeGreaterThan(0)
    const payload = hoisted.runs.at(-1)?.payload as Record<string, unknown>
    expect(payload.rate_limits).toBeUndefined()
  })

  it('does not re-run at a rate-limit resets_at time after the session shuts down', async () => {
    const cwd = tempDir()
    writeSettings(hoisted.home, 'settings.json', { statusLine: { type: 'command', command: 'seg.sh' } })
    hoisted.result = { code: 0, stdout: 'x', stderr: '', timedOut: false }
    const { handlers, ctx } = setup(cwd)
    vi.useFakeTimers()
    vi.setSystemTime(new Date('2026-08-16T00:00:00Z'))
    await handlers.get('session_start')?.({}, ctx)
    await vi.advanceTimersByTimeAsync(400)
    await handlers.get('after_provider_response')?.({ type: 'after_provider_response', status: 200, headers: { 'anthropic-ratelimit-unified-5h-utilization': '0.9', 'anthropic-ratelimit-unified-5h-reset': '2026-08-16T00:10:00Z' } }, ctx)
    await handlers.get('turn_end')?.({}, ctx)
    await vi.advanceTimersByTimeAsync(400)
    await handlers.get('session_shutdown')?.({}, ctx)
    hoisted.runs.length = 0

    await vi.advanceTimersByTimeAsync(11 * 60 * 1000)
    expect(hoisted.runs).toEqual([])
  })

  it('cancels the in-flight script when a new update triggers', async () => {
    const cwd = tempDir()
    writeSettings(hoisted.home, 'settings.json', { statusLine: { type: 'command', command: 'seg.sh' } })
    const { handlers, ctx } = setup(cwd)
    vi.useFakeTimers()
    let release!: () => void
    hoisted.gate = new Promise<void>((resolve) => {
      release = resolve
    })
    hoisted.kills.length = 0
    await handlers.get('session_start')?.({}, ctx)
    await vi.advanceTimersByTimeAsync(400)
    expect(hoisted.runs.length).toBe(1)

    // A new trigger while the first run is still in flight cancels it.
    await handlers.get('turn_end')?.({}, ctx)
    await vi.advanceTimersByTimeAsync(400)
    expect(hoisted.kills.length).toBe(1)
    release()
    hoisted.gate = undefined
    await vi.advanceTimersByTimeAsync(400)
  })
})
