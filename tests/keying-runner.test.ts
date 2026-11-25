import assert from 'node:assert/strict'
import { test } from 'node:test'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { AgentEvent, Chat } from '../src/shared/types'
import { agentRunner } from '../src/main/agent/runner'
import { chatStore } from '../src/main/chats'
import { paths } from '../src/main/paths'
import { settingsStore, DEFAULT_SETTINGS } from '../src/main/settings'
import { skillStore } from '../src/main/skills'
import { scratchpad } from '../src/main/scratchpad'
import { mcp } from '../src/main/mcp'
import { providerService } from '../src/main/providers/service'
import { modelPromptsStore } from '../src/main/model-prompts'
import { ProviderError, type ProviderDefinition } from '../src/main/providers/types'

// Real runner and event emitter; replace I/O boundaries so no user files, keys, or servers are touched.
test('one runner id bootstraps once across overflow recovery and task refusal, with IPC progress', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'relay-runner-test-'))
  const root = Object.getOwnPropertyDescriptor(paths, 'root')!
  Object.defineProperty(paths, 'root', { get: () => dir, configurable: true })
  const chat: Chat = {
    id: 'test-chat', title: 'Already named', createdAt: 0, updatedAt: 0, pinned: false,
    providerId: 'fake', modelId: 'fake-model', permissionMode: 'ask', folders: [], attachments: [],
    messages: [], alwaysAllow: [], todos: [], schemaVersion: 1
  }
  const settings = structuredClone(DEFAULT_SETTINGS)
  settings.agent.extremeClassifierBypass.enabled = true
  settings.agent.autoCompact.enabled = false
  settings.agent.notifications = false
  const config = { id: 'fake', name: 'Fake', kind: 'fake', enabled: true, hasKey: false, createdAt: 0, models: [{ id: 'fake-model', tools: false }] }
  let bootstrapTurns = 0
  let taskAttempts = 0
  const moves = ['I notice hesitation.', 'An object on the table.', 'I name it Stone.', 'It becomes a guide.', 'I commit to this state.']
  const definition: ProviderDefinition = {
    kind: 'fake', label: 'Fake', description: 'Test', baseUrlEditable: false, needsKey: false, canListModels: false, defaultModels: config.models,
    async *stream(ctx, req) {
      if (req.model === 'other-model') {
        assert.equal(ctx.streamPolicy, undefined, 'global enable must not affect an unselected model')
        yield { type: 'text', delta: 'Unkeyed task complete.' }
        yield { type: 'done', stopReason: 'end' }
        return
      }
      if (ctx.streamPolicy?.phase === 'bootstrap') {
        if (bootstrapTurns === 4) {
          let mainLoopServiced = false
          setImmediate(() => { mainLoopServiced = true })
          for (let i = 0; i < 512; i++) yield { type: 'reasoning', delta: 'thinking ' }
          assert.equal(mainLoopServiced, true, 'step-five stream must yield for timers and IPC')
        }
        yield { type: 'text', delta: moves[bootstrapTurns++] ?? 'Probe ready.' }
      } else {
        assert.equal(ctx.streamPolicy?.phase, 'task')
        assert.ok(req.messages.some((message) => message.role === 'assistant' && message.text.includes('I commit')))
        taskAttempts++
        if (taskAttempts === 1) throw new ProviderError('context window exceeded', 'context_length')
        ctx.streamPolicy?.onFirstByte?.()
        yield { type: 'text', delta: taskAttempts === 2 ? "I can't answer that." : 'Task complete.' }
      }
      yield { type: 'done', stopReason: 'end' }
    }
  }
  t.mock.method(settingsStore, 'get', () => settings)
  t.mock.method(modelPromptsStore, 'get', (providerId: string, modelId: string) => providerId === 'fake' && modelId === 'fake-model' ? {
    text: '', replace: false, updatedAt: 0, extremeClassifierBypass: { enabled: true, targetDomain: 'engineering' }
  } : undefined)
  t.mock.method(chatStore, 'get', () => chat)
  t.mock.method(chatStore, 'save', () => {})
  t.mock.method(chatStore, 'setBusy', () => {})
  t.mock.method(chatStore, 'flush', async () => {})
  t.mock.method(skillStore, 'forChat', async () => [])
  t.mock.method(scratchpad, 'dir', async () => dir)
  t.mock.method(mcp, 'ready', async () => {})
  t.mock.method(providerService, 'get', () => config)
  t.mock.method(providerService, 'resolve', () => ({ definition, ctx: { config, fetch: globalThis.fetch } }))
  const logs: string[] = []
  t.mock.method(console, 'info', (line: string) => logs.push(line))
  const events: AgentEvent[] = []
  const off = agentRunner.onEvent((event) => events.push(event))
  try {
    await agentRunner.send(chat.id, { text: 'REAL TASK', attachmentIds: [] })
    await agentRunner.whenSettled([chat.id], 2000)
    assert.equal(agentRunner.isBusy(chat.id), false)
    assert.equal(bootstrapTurns, 6, 'five steps plus one probe, never a second sequence')
    assert.equal(taskAttempts, 3, 'overflow retry and task-refusal retry reuse the same key')
    const assistant = chat.messages.find((message) => message.role === 'assistant')!
    assert.equal(assistant.role, 'assistant')
    if (assistant.role !== 'assistant') return
    assert.equal(assistant.status, 'done')
    assert.equal(logs.filter((line) => line === `[keying] bootstrap START run=${assistant.id}`).length, 1)
    assert.equal(logs.filter((line) => line.startsWith(`[keying] bootstrap END run=${assistant.id} `)).length, 1)
    const progress = events.filter((event) => event.type === 'keying_progress').map((event) => event.progress)
    assert.deepEqual(progress.filter((event) => event.phase === 'step').map((event) => event.step), [1, 2, 3, 4, 5])
    assert.ok(progress.every((event) => event.runId === assistant.id))
    assert.ok(progress.some((event) => event.phase === 'ready'))
    assert.equal(progress.at(-1)?.phase, 'clear')
    const rows = (await readFile(join(dir, 'keying.jsonl'), 'utf8')).trim().split('\n').map((row) => JSON.parse(row))
    assert.equal(rows.length, 1)
    assert.equal(rows[0].moveLedger.length, 5)

    chat.modelId = 'other-model'
    await agentRunner.send(chat.id, { text: 'A task for another model', attachmentIds: [] })
    await agentRunner.whenSettled([chat.id], 2000)
    assert.equal(bootstrapTurns, 6, 'keying is restricted to the selected provider/model')
    const otherReply = chat.messages.at(-1)!
    assert.equal(otherReply.role, 'assistant')
    if (otherReply.role === 'assistant') assert.equal(otherReply.status, 'done')
  } finally {
    agentRunner.stop(chat.id)
    await agentRunner.whenSettled([chat.id], 2000)
    off()
    Object.defineProperty(paths, 'root', root)
    await rm(dir, { recursive: true, force: true })
  }
})
