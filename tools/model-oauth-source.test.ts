import { afterAll, expect, test } from 'bun:test'
import { mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { resetModelTestState } from './modelTestIsolation.js'

const { getOauthTokenFromFd, setOauthTokenFromFd, getApiKeyFromFd, setApiKeyFromFd } = await import('../src/bootstrap/state.js')
const previousOauth = getOauthTokenFromFd()
const previousApiKey = getApiKeyFromFd()
const dir = join(process.cwd(), 'test', 'model-oauth-source')
const saved = { ...process.env }
process.env.CLAUDE_CONFIG_DIR = dir
delete process.env.CLAUDE_CODE_OAUTH_TOKEN
delete process.env.CLAUDE_CODE_OAUTH_TOKEN_FILE_DESCRIPTOR
mkdirSync(dir, { recursive: true })
setOauthTokenFromFd('ccr-file-token')
setApiKeyFromFd(null)
afterAll(async () => {
  await resetModelTestState()
  setOauthTokenFromFd(previousOauth)
  setApiKeyFromFd(previousApiKey)
  for (const key of Object.keys(process.env)) if (!(key in saved)) delete process.env[key]
  Object.assign(process.env, saved)
  rmSync(dir, { recursive: true, force: true })
})
test('stored and inherited Claude credentials cannot authenticate a model worker', async () => {
  writeFileSync(join(dir, '.credentials.json'), JSON.stringify({ claudeAiOauth: { accessToken: 'unused-test-token' } }))
  process.env.CLAUDE_CODE_OAUTH_TOKEN = 'unused-env-token'
  const { getClaudeAIOAuthTokens, checkAndRefreshOAuthTokenIfNeeded } = await import('../src/utils/auth.js')
  expect(getClaudeAIOAuthTokens()).toBeNull()
  expect(await checkAndRefreshOAuthTokenIfNeeded()).toBe(false)
})
