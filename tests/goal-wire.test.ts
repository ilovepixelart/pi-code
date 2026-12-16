import { mkdirSync, mkdtempSync } from 'node:fs'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { type AgentSession, createAgentSession, DefaultResourceLoader, initTheme, ModelRuntime, SessionManager, SettingsManager } from '@earendil-works/pi-coding-agent'
import { expect, it, vi } from 'vitest'

import goalExtension from '../extensions/goal.ts'

const MODEL = 'shared-model'
const AGENT = '/agent/chat/completions'
const JUDGE = '/judge/chat/completions'
const CONDITION = 'The assistant must reply with VERIFIED'

interface WireRequest {
  path: string
  body: {
    model: string
    messages: { role: string; content: string | { type: 'text'; text: string }[] }[]
    reasoning_effort?: string
    max_tokens?: number
    tools?: unknown[]
  }
}

async function wireSession(reply: (req: WireRequest) => string | Promise<string>) {
  const cwd = mkdtempSync(join(tmpdir(), 'goal-wire-'))
  const agentDir = join(cwd, 'agent')
  mkdirSync(agentDir)
  process.env.PI_CODING_AGENT_DIR = agentDir
  process.env.CLAUDE_CONFIG_DIR = join(cwd, '.claude')
  process.env.PI_GOAL_JUDGE_PROVIDER = 'judge'
  process.env.PI_GOAL_JUDGE_MODEL = MODEL
  process.env.PI_GOAL_JUDGE_THINKING = 'high'
  process.env.CLAUDE_CODE_GOAL_CHECKIN_MINUTES = '0'
  process.env.PI_OFFLINE = '1'
  initTheme('dark', false)

  const requests: WireRequest[] = []
  const sessions: AgentSession[] = []
  const stderr = vi.spyOn(process.stderr, 'write').mockImplementation(() => true)
  const runtime = await ModelRuntime.create({ authPath: join(agentDir, 'auth.json'), modelsPath: null, refreshOnCreate: false })
  const server = createServer(async (req, res) => {
    try {
      req.setEncoding('utf8')
      let data = ''
      for await (const chunk of req) data += chunk
      const record = { path: req.url ?? '', body: JSON.parse(data) }
      requests.push(record)
      if (req.method !== 'POST' || (record.path !== AGENT && record.path !== JUDGE)) throw new Error('Unexpected route')
      const text = await reply(record)
      const chunk = { id: 'goal-wire', model: MODEL, choices: [{ index: 0, delta: { content: text }, finish_reason: 'stop' }] }
      res.writeHead(200, { 'Content-Type': 'text/event-stream' }).end(`data: ${JSON.stringify(chunk)}\n\ndata: [DONE]\n\n`)
    } catch {
      res.writeHead(400).end('Invalid fixture request')
    }
  })
  await new Promise<void>((resolve, reject) => server.once('error', reject).listen(0, '127.0.0.1', resolve))
  const address = server.address()
  if (!address || typeof address === 'string') throw new Error('Loopback address missing')
  for (const provider of ['agent', 'judge']) {
    runtime.registerProvider(provider, {
      api: 'openai-completions',
      apiKey: 'loopback-test-key',
      baseUrl: `http://127.0.0.1:${address.port}/${provider}`,
      models: [
        {
          id: MODEL,
          name: MODEL,
          reasoning: true,
          input: ['text'],
          cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
          contextWindow: provider === 'judge' ? 150_000 : 8192,
          maxTokens: provider === 'judge' ? 256 : 512,
          compat: { supportsReasoningEffort: true, supportsDeveloperRole: false, maxTokensField: 'max_tokens' },
        },
      ],
    })
  }
  return {
    requests,
    stderrLines: () => stderr.mock.calls.map(([line]) => String(line)),
    open: async ({ seed, fileBacked }: { seed?: (manager: SessionManager) => void; fileBacked?: boolean } = {}) => {
      const model = runtime.getModel('agent', MODEL)
      if (!model) throw new Error('Loopback agent model missing')
      const manager = fileBacked ? SessionManager.create(cwd, join(cwd, 'sessions')) : SessionManager.inMemory(cwd)
      seed?.(manager)
      const settingsManager = SettingsManager.inMemory({ cacheWarming: 'off', retry: { enabled: false }, compaction: { enabled: false } })
      const resourceLoader = new DefaultResourceLoader({ cwd, agentDir, settingsManager, noExtensions: true, noSkills: true, noPromptTemplates: true, noThemes: true, agentsFilesOverride: () => ({ agentsFiles: [] }), extensionFactories: [goalExtension] })
      await resourceLoader.reload()
      const { session, extensionsResult } = await createAgentSession({ cwd, agentDir, modelRuntime: runtime, model, thinkingLevel: 'low', tools: [], sessionManager: manager, settingsManager, resourceLoader })
      sessions.push(session)
      expect(extensionsResult.errors).toEqual([])
      const unsupported = async () => {
        throw new Error('The goal command must not replace the session')
      }
      await session.bindExtensions({
        mode: 'print',
        commandContextActions: {
          waitForIdle: () => session.waitForIdle(),
          newSession: unsupported,
          switchSession: unsupported,
          fork: unsupported,
          navigateTree: unsupported,
          reload: unsupported,
        },
        onError: (error) => {
          throw new Error(JSON.stringify(error))
        },
      })
      return session
    },
    close: async () => {
      try {
        await Promise.all(
          sessions.map(async (session) => {
            await session.abort()
            await session.extensionRunner.emit({ type: 'session_shutdown', reason: 'quit' })
            session.dispose()
          }),
        )
      } finally {
        stderr.mockRestore()
        await new Promise<void>((resolve) => {
          server.close(() => resolve())
          server.closeAllConnections()
        })
      }
    },
  }
}

const state = (manager: SessionManager) => manager.getBranch().flatMap((entry) => (entry.type === 'custom' && entry.customType === 'goal' ? [entry.data] : []))
const notes = (session: AgentSession) => session.sessionManager.getBranch().flatMap((entry) => (entry.type === 'custom_message' && entry.customType === 'goal' ? [entry.content] : []))
const userText = (req: WireRequest) =>
  req.body.messages
    .filter(({ role }) => role === 'user')
    .map(({ content }) => (typeof content === 'string' ? content : content.map(({ text }) => text).join('\n')))
    .join('\n\n')
const accept = JSON.stringify({ ok: true, reason: 'The assistant replied VERIFIED' })
const reject = JSON.stringify({ ok: false, reason: 'No VERIFIED reply from the assistant' })
const judgeReply = (req: WireRequest, answer = 'VERIFIED') => (userText(req).includes(`\nAssistant: ${answer}\n</transcript>`) ? accept : reject)

it('replays the golden judge request and rejects PENDING before accepting VERIFIED', async () => {
  const fixture = await wireSession((req) => {
    if (req.path === AGENT) return userText(req).includes('Goal not yet met') ? 'VERIFIED' : 'PENDING'
    return judgeReply(req)
  })
  try {
    const session = await fixture.open({ fileBacked: true })
    await session.prompt(`/goal ${CONDITION}`)
    expect(fixture.requests.map(({ path, body }) => [path, body.model, body.reasoning_effort])).toEqual([
      [AGENT, MODEL, 'low'],
      [JUDGE, MODEL, 'high'],
      [AGENT, MODEL, 'low'],
      [JUDGE, MODEL, 'high'],
    ])
    const request = fixture.requests[1].body
    expect(request.max_tokens).toBe(256)
    expect(request.tools).toBeUndefined()
    expect(request.messages.map(({ role }) => role)).toEqual(['system', 'user'])
    expect(request.messages[0].content).toMatch(/^You are evaluating a stop-condition hook/)
    expect(request.messages[1].content).toBe(
      [
        '<transcript>',
        'Note (goal): A session-scoped Stop hook is now active with condition: "The assistant must reply with VERIFIED". Briefly acknowledge the goal, then immediately start (or continue) working toward it: treat the condition itself as your directive and do not pause to ask the user what to do. The hook will block stopping until the condition holds. It auto-clears once the condition is met, so do not tell the user to run `/goal clear` after success; that is only for clearing a goal early.',
        '',
        'Assistant: PENDING',
        '</transcript>',
        '',
        'Based on the conversation transcript above, has the following stopping condition been satisfied? Answer based on transcript evidence only.',
        'Condition: The assistant must reply with VERIFIED',
      ].join('\n'),
    )
    expect(userText(fixture.requests[3])).toContain('\nAssistant: VERIFIED\n</transcript>')
    expect(notes(session)).toEqual([expect.stringContaining('A session-scoped Stop hook'), expect.stringMatching(/^Goal not yet met \(turn 1 .*\): No VERIFIED reply from the assistant/), expect.stringMatching(/^Goal achieved \(.* · 2 turns · .*\): .*\nEvaluator: The assistant replied VERIFIED$/)])
    if (!session.sessionFile) throw new Error('Golden replay did not write a session file')
    expect(state(SessionManager.open(session.sessionFile))).toEqual([
      { state: 'active', condition: CONDITION },
      { state: 'achieved', condition: CONDITION },
    ])
  } finally {
    await fixture.close()
  }
})

it('does not record achievement when only the goal text says VERIFIED', async () => {
  const fixture = await wireSession((req) => (req.path === AGENT ? 'PENDING' : judgeReply(req)))
  try {
    process.env.CLAUDE_CODE_STOP_HOOK_BLOCK_CAP = '1'
    process.env.PI_GOAL_JUDGE_THINKING = 'off'
    const session = await fixture.open()
    await session.prompt(`/goal ${CONDITION}`)
    expect(fixture.requests.map(({ path }) => path)).toEqual([AGENT, JUDGE])
    expect(fixture.requests[1].body).not.toHaveProperty('reasoning_effort')
    expect(userText(fixture.requests[1])).toContain('\nAssistant: PENDING\n</transcript>')
    expect(state(session.sessionManager)).toEqual([{ state: 'active', condition: CONDITION }])
    expect(fixture.stderrLines()).toContainEqual(expect.stringContaining('Goal paused after 1 turns in a row'))
  } finally {
    await fixture.close()
  }
})

it.each([
  ['PI_GOAL_JUDGE_PROVIDER', 'unknown-provider', 'PI_GOAL_JUDGE_MODEL'],
  ['PI_GOAL_JUDGE_THINKING', 'turbo', 'PI_GOAL_JUDGE_THINKING'],
])('warns and sends no judge request when %s is %s', async (key, value, warning) => {
  const fixture = await wireSession((req) => (req.path === AGENT ? 'VERIFIED' : accept))
  try {
    process.env[key] = value
    const session = await fixture.open()
    await session.prompt(`/goal ${CONDITION}`)
    expect(fixture.requests.map(({ path }) => path)).toEqual([AGENT])
    expect(state(session.sessionManager)).toEqual([{ state: 'active', condition: CONDITION }])
    expect(fixture.stderrLines()).toContainEqual(expect.stringMatching(`Goal evaluator error: ${warning}.*The goal stays set`))
  } finally {
    await fixture.close()
  }
})

it('keeps 16 overlapping evaluations isolated when each branch exceeds the 300,000-character judge budget', async () => {
  const count = 16
  let release: () => void = () => {}
  const held = new Promise<void>((resolve) => {
    release = resolve
  })
  let inFlight = 0
  let peak = 0
  const fixture = await wireSession(async (req) => {
    const tag = /CASE-\d+/.exec(userText(req))?.[0]
    if (!tag) throw new Error('Missing case identifier')
    const reply = `${tag} ${Number(tag.slice(5)) % 2 === 0 ? 'VERIFIED' : 'PENDING'}`
    if (req.path === AGENT) return reply
    inFlight += 1
    peak = Math.max(peak, inFlight)
    if (peak === count) release()
    await held
    inFlight -= 1
    return judgeReply(req, `${tag} VERIFIED`)
  })
  process.env.CLAUDE_CODE_STOP_HOOK_BLOCK_CAP = '1'
  const watchdog = setTimeout(release, 10_000)
  try {
    const historyPage = 'record '.repeat(856)
    const cases = await Promise.all(
      Array.from({ length: count }, async (_, i) => {
        const tag = `CASE-${i}`
        const condition = `${tag} needs a VERIFIED assistant reply`
        const session = await fixture.open({
          seed: (manager) => {
            manager.appendMessage({ role: 'user', content: 'OLDEST PAGE', timestamp: 0 })
            for (let page = 0; page < 64; page++) manager.appendMessage({ role: 'user', content: historyPage, timestamp: 0 })
            const kept = manager.appendMessage({ role: 'user', content: `Newest record for ${tag}`, timestamp: 0 })
            // Keep the agent request small without removing the judge's branch history.
            manager.appendCompaction('Archived the older records.', kept, 90_000)
          },
        })
        return { session, condition, tag }
      }),
    )
    await Promise.all(cases.map(({ session, condition }) => session.prompt(`/goal ${condition}`)))
    const judge = fixture.requests.filter(({ path }) => path === JUDGE)
    expect(peak).toBe(count)
    expect(judge).toHaveLength(count)
    expect(fixture.requests.filter(({ path }) => path === AGENT)).toHaveLength(count)
    expect(fixture.stderrLines().filter((line) => line.startsWith('Goal paused'))).toHaveLength(count / 2)
    for (const [i, { session, condition, tag }] of cases.entries()) {
      const matching = judge.filter((request) => userText(request).endsWith(`\nCondition: ${condition}`))
      expect(matching).toHaveLength(1)
      expect(matching[0].body).toMatchObject({ model: MODEL, reasoning_effort: 'high' })
      const prompt = userText(matching[0])
      const transcript = prompt.slice('<transcript>\n'.length, prompt.indexOf('\n</transcript>'))
      expect(new Set(prompt.match(/CASE-\d+/g))).toEqual(new Set([tag]))
      expect(transcript).toMatch(/^\[earlier transcript omitted\]/)
      expect(transcript).not.toContain('OLDEST PAGE')
      expect(transcript).toContain(`Newest record for ${tag}`)
      expect(transcript.length).toBeGreaterThan(290_000)
      expect(transcript.length).toBeLessThanOrEqual(300_030)
      const active = { state: 'active', condition }
      expect(state(session.sessionManager)).toEqual(i % 2 === 0 ? [active, { state: 'achieved', condition }] : [active])
    }
  } finally {
    clearTimeout(watchdog)
    release()
    await fixture.close()
  }
})
