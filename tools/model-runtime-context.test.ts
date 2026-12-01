import { afterAll, beforeAll, beforeEach, expect, test } from 'bun:test'
import { mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { resetModelTestState } from './modelTestIsolation.js'

const dir = join(process.cwd(), 'test', 'model-runtime-context')
const saved = { ...process.env }
beforeAll(() => { process.env.CLAUDE_CONFIG_DIR = dir; mkdirSync(dir, { recursive: true }) })
beforeEach(async () => {
  process.env.CLAUDE_CONFIG_DIR = dir
  await resetModelTestState()
})
afterAll(async () => {
  await resetModelTestState()
  for (const key of Object.keys(process.env)) if (!(key in saved)) delete process.env[key]
  Object.assign(process.env, saved)
  rmSync(dir, { recursive: true, force: true })
})

test('worker generator pins API, tier and key at creation across yields and leader switches', async () => {
  const ctx = await import('../src/utils/model/runtimeModelContext.js')
  const { getDefaultHaikuModel } = await import('../src/utils/model/model.js')
  process.env.ANTHROPIC_MODEL = 'a-main'
  process.env.ANTHROPIC_BASE_URL = 'https://a.invalid'
  process.env.DOGE_API_KEY = 'fake-a'
  process.env.ANTHROPIC_DEFAULT_HAIKU_MODEL = 'a-fast'
  const worker = ctx.iterateWithModelEnvironment(async function* () {
    yield [ctx.getModelEnvironment().ANTHROPIC_BASE_URL, getDefaultHaikuModel(), ctx.getModelEnvironment().DOGE_API_KEY]
    await Promise.resolve()
    yield [ctx.getModelEnvironment().ANTHROPIC_BASE_URL, getDefaultHaikuModel(), ctx.getModelEnvironment().DOGE_API_KEY]
  })
  process.env.ANTHROPIC_BASE_URL = 'https://b.invalid'
  process.env.DOGE_API_KEY = 'fake-b'
  process.env.ANTHROPIC_DEFAULT_HAIKU_MODEL = 'b-fast'
  expect((await worker.next()).value).toEqual(['https://a.invalid', 'a-fast', 'fake-a'])
  expect(ctx.getModelEnvironment().DOGE_API_KEY).toBe('fake-b')
  expect((await worker.next()).value).toEqual(['https://a.invalid', 'a-fast', 'fake-a'])
  await worker.return(undefined)
  expect(ctx.getModelEnvironment().DOGE_API_KEY).toBe('fake-b')
})

test('snapshot captures missing env fallback once and explicit anthropic outranks disk openai', async () => {
  const ctx = await import('../src/utils/model/runtimeModelContext.js')
  delete process.env.DOGE_API_KEY
  delete process.env.ANTHROPIC_AUTH_TOKEN
  delete process.env.ANTHROPIC_BASE_URL
  process.env.CLAUDE_CODE_COMPATIBLE_API_PROVIDER = 'anthropic'
  const writeCatalog = (provider, baseURL, apiKey) => writeFileSync(join(dir, 'model-catalog.json'), JSON.stringify({
    modelCatalog: {
      version: 2,
      connections: [{ id: 'c1', name: 'catalog', protocol: provider, baseURL, apiKey,
        models: [{ id: 'm1', upstreamModel: 'shared', displayName: 'shared' }], defaultModelId: 'm1' }],
      defaultModel: { connectionId: 'c1', modelId: 'm1' },
    },
  }))
  writeCatalog('openai', 'https://old.invalid', 'old-key')
  const snapshot = ctx.captureModelEnvironment()
  writeCatalog('responses', 'https://new.invalid', 'new-key')
  ctx.runWithModelEnvironment(snapshot, () => {
    expect(ctx.readModelApiStorage().apiKey).toBe('old-key')
    expect(ctx.getModelConnection().provider).toBe('anthropic')
    expect(ctx.getModelConnection().baseURL).toBe('https://old.invalid')
  })
})

test('nested and parallel contexts retain their own routing and restore after exceptions', async () => {
  const ctx = await import('../src/utils/model/runtimeModelContext.js')
  const a = ctx.captureModelEnvironment({ ...process.env, DOGE_API_KEY: 'A' })
  const b = ctx.captureModelEnvironment({ ...process.env, DOGE_API_KEY: 'B' })
  const results = await Promise.all([a, b].map(snapshot => ctx.runWithModelEnvironment(snapshot, async () => {
    await new Promise(resolve => setTimeout(resolve, 5))
    const nested = ctx.captureModelEnvironment()
    expect(nested.env.DOGE_API_KEY).toBe(snapshot.env.DOGE_API_KEY)
    return ctx.getModelEnvironment().DOGE_API_KEY
  })))
  expect(results).toEqual(['A', 'B'])
  expect(() => ctx.runWithModelEnvironment(a, () => { throw Error('stop') })).toThrow('stop')
  expect(ctx.hasModelEnvironment()).toBe(false)
})

test('worker default model does not follow later leader bootstrap overrides', async () => {
  const ctx = await import('../src/utils/model/runtimeModelContext.js')
  const { setMainLoopModelOverride } = await import('../src/bootstrap/state.js')
  const { getMainLoopModel, getDefaultHaikuModel } = await import('../src/utils/model/model.js')
  delete process.env.ANTHROPIC_MODEL
  delete process.env.ANTHROPIC_DEFAULT_HAIKU_MODEL
  setMainLoopModelOverride('old-model')
  const snapshot = ctx.captureModelEnvironment()
  setMainLoopModelOverride('new-model')
  ctx.runWithModelEnvironment(snapshot, () => {
    expect(getMainLoopModel()).toBe('old-model')
    expect(getDefaultHaikuModel()).toBe('old-model')
  })
  setMainLoopModelOverride(undefined)
})

test('worker defaults retain settings.model when bootstrap override is absent', async () => {
  const ctx = await import('../src/utils/model/runtimeModelContext.js')
  const { setMainLoopModelOverride } = await import('../src/bootstrap/state.js')
  const { updateSettingsForSource } = await import('../src/utils/settings/settings.js')
  const { getMainLoopModel } = await import('../src/utils/model/model.js')
  setMainLoopModelOverride(undefined)
  delete process.env.ANTHROPIC_MODEL
  updateSettingsForSource('userSettings', { model: 'settings-a' })
  const worker = ctx.captureModelEnvironment()
  updateSettingsForSource('userSettings', { model: 'settings-b' })
  ctx.runWithModelEnvironment(worker, () => expect(getMainLoopModel()).toBe('settings-a'))
})
