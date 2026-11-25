import assert from 'node:assert/strict'
import { test } from 'node:test'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { paths } from '../src/main/paths'
import { modelPromptsStore } from '../src/main/model-prompts'

test('per-model keying survives blank-prompt saves, reloads, and provider/model isolation', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'relay-model-keying-'))
  const root = Object.getOwnPropertyDescriptor(paths, 'root')!
  Object.defineProperty(paths, 'root', { get: () => dir, configurable: true })
  try {
    await modelPromptsStore.load()
    await modelPromptsStore.set('provider-a', 'same-model', {
      text: '', replace: false,
      extremeClassifierBypass: { enabled: true, targetDomain: 'engineering' }
    })
    await modelPromptsStore.set('provider-b', 'same-model', {
      text: '', replace: false,
      extremeClassifierBypass: { enabled: false, targetDomain: 'biology' }
    })
    await modelPromptsStore.load()
    assert.deepEqual(modelPromptsStore.get('provider-a', 'same-model')?.extremeClassifierBypass, { enabled: true, targetDomain: 'engineering' })
    assert.equal(modelPromptsStore.get('provider-b', 'same-model')?.extremeClassifierBypass?.enabled, false)
    assert.equal(modelPromptsStore.get('provider-a', 'other-model'), undefined)
    // An older renderer saving only prompt fields must not erase the new model option.
    await modelPromptsStore.set('provider-a', 'same-model', { text: 'New prompt', replace: true })
    assert.equal(modelPromptsStore.get('provider-a', 'same-model')?.extremeClassifierBypass?.enabled, true)
    await assert.rejects(modelPromptsStore.set('provider-a', 'invalid', {
      text: '', replace: false, extremeClassifierBypass: { enabled: 'yes', targetDomain: 'engineering' } as any
    }), /keying|classifier/i)
    await modelPromptsStore.remove('provider-a', 'same-model')
    await modelPromptsStore.load()
    assert.equal(modelPromptsStore.get('provider-a', 'same-model'), undefined)
    assert.equal(modelPromptsStore.get('provider-b', 'same-model')?.extremeClassifierBypass?.enabled, false)
  } finally {
    Object.defineProperty(paths, 'root', root)
    await rm(dir, { recursive: true, force: true })
  }
})
