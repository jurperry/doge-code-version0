import { getMainLoopModelOverride } from '../../bootstrap/state.js'
import { getSettings_DEPRECATED } from '../settings/settings.js'
import { AsyncLocalStorage } from 'node:async_hooks'
import { readMergedCustomApiStorage, modelProfileEnvPatch, type CustomApiStorageData } from '../customApiStorage.js'
import { isBareMode, isEnvTruthy } from '../envUtils.js'
import { matchModelProfile, resolveProfileReference } from './profileIdentity.js'

export type ModelEnvironment = {
  readonly env: Readonly<NodeJS.ProcessEnv>
  readonly stored: Readonly<CustomApiStorageData>
  readonly mainLoopModelOverride?: string | null
  readonly settingsModel?: string
}

let contexts = new AsyncLocalStorage<ModelEnvironment>()
export function getModelMainLoopOverride(): string | null | undefined {
  const context = contexts.getStore()
  return context ? context.mainLoopModelOverride : getMainLoopModelOverride()
}
export function getModelSettingsModel(): string | undefined {
  const context = contexts.getStore()
  return context ? context.settingsModel : getSettings_DEPRECATED()?.model
}

export function hasModelEnvironment(): boolean { return contexts.getStore() !== undefined }
export function getModelEnvironment(): NodeJS.ProcessEnv { return contexts.getStore()?.env ?? process.env }
export function readModelApiStorage(): CustomApiStorageData {
  return contexts.getStore()?.stored ?? (isBareMode() ? {} : readMergedCustomApiStorage())
}
export function canUpdateModelOAuthAccount(): boolean { return false }

/** Resolve protocol, endpoint and authentication together, including explicit anthropic. */
export function getModelConnection() {
  const env = getModelEnvironment()
  const stored: CustomApiStorageData = isEnvTruthy(env.CLAUDE_CODE_PROVIDER_MANAGED_BY_HOST) ? {} : readModelApiStorage()
  const profiles = stored.modelProfiles ?? []
  const profile = (env.DOGE_ACTIVE_MODEL_PROFILE ? resolveProfileReference(profiles, env.DOGE_ACTIVE_MODEL_PROFILE) : undefined)
    ?? (env.ANTHROPIC_MODEL ? matchModelProfile(profiles, env.ANTHROPIC_MODEL, env) : undefined)
  const fallback = profile ?? stored
  const rawProvider = env.CLAUDE_CODE_COMPATIBLE_API_PROVIDER ?? fallback.provider
  const provider = rawProvider === 'openai' || rawProvider === 'responses' ? rawProvider : 'anthropic'
  return {
    provider,
    baseURL: env.ANTHROPIC_BASE_URL || fallback.baseURL || '',
    apiKey: env.DOGE_API_KEY || env.ANTHROPIC_AUTH_TOKEN || fallback.apiKey || null,
    authTokenType: env.DOGE_API_KEY ? 'DOGE_API_KEY' : env.ANTHROPIC_AUTH_TOKEN ? 'ANTHROPIC_AUTH_TOKEN'
      : fallback.authTokenType ?? 'DOGE_API_KEY',
  }
}

/** Capture at worker creation, not at its first request/yield. Never serialize this object. */
export function captureModelEnvironment(env: NodeJS.ProcessEnv = getModelEnvironment()): ModelEnvironment {
  const parent = contexts.getStore()
  if (parent && env === parent.env) return parent
  const snapshot = Object.freeze({ ...env })
  const stored = Object.freeze(structuredClone(readModelApiStorage()))
  const context = Object.freeze({ env: snapshot, stored,
    mainLoopModelOverride: getModelMainLoopOverride(), settingsModel: getModelSettingsModel() })
  return context
}

export function runWithModelEnvironment<T>(snapshot: ModelEnvironment, callback: () => T): T {
  return contexts.run(snapshot, callback)
}

/** Each generator operation owns its async chain; callers never inherit worker secrets. */
export function iterateWithModelEnvironment<T, R = void, N = unknown>(
  factory: () => AsyncGenerator<T, R, N>, snapshot = captureModelEnvironment(),
): AsyncGenerator<T, R, N> {
  let iterator: AsyncGenerator<T, R, N> | undefined
  const getIterator = () => iterator ??= factory()
  return {
    next: (...args: [] | [N]) => runWithModelEnvironment(snapshot, () => getIterator().next(...args)),
    return: value => runWithModelEnvironment(snapshot, () => getIterator().return(value)),
    throw: error => runWithModelEnvironment(snapshot, () => getIterator().throw(error)),
    [Symbol.asyncIterator]() { return this },
  }
}


/** Kept only in process memory: sidecar metadata must never contain credentials. */
const agentEnvironments = new Map<string, ModelEnvironment>()
export type ModelConnectionIdentity = { profileId?: string; provider: string; baseURL: string }
export function rememberAgentModelEnvironment(agentId: string, snapshot: ModelEnvironment): void {
  agentEnvironments.set(agentId, snapshot)
}
export function getModelConnectionIdentity(): ModelConnectionIdentity {
  const { provider, baseURL } = getModelConnection()
  return { provider, baseURL, profileId: getModelEnvironment().DOGE_ACTIVE_MODEL_PROFILE || undefined }
}
export function restoreAgentModelEnvironment(
  agentId: string, identity: ModelConnectionIdentity | undefined, fallback: ModelEnvironment,
): ModelEnvironment {
  const existing = agentEnvironments.get(agentId)
  if (existing) return existing
  if (!identity) return fallback // Legacy transcripts have no connection identity.
  return runWithModelEnvironment(fallback, () => {
    if (!identity.profileId) {
      const current = getModelConnection()
      if (current.provider !== identity.provider || current.baseURL !== identity.baseURL) {
        throw new Error('无法恢复代理的原始模型连接，请选择原连接后重试或新建代理')
      }
      return fallback
    }
    const profile = resolveProfileReference(fallback.stored.modelProfiles ?? [], identity.profileId)
    if (!profile) throw new Error('代理原模型配置已不存在，请恢复配置后重试或新建代理')
    const normalizeURL = (url: string): string => new URL(url).href.replace(/\/+$/, '')
    if ((profile.provider ?? 'anthropic') !== identity.provider ||
      normalizeURL(profile.baseURL || 'https://api.anthropic.com') !== normalizeURL(identity.baseURL)) {
      throw new Error('代理原始模型连接已变更，请恢复原配置后重试或新建代理')
    }
    const env = { ...fallback.env, ...modelProfileEnvPatch(profile), CLAUDE_CODE_PROVIDER_MANAGED_BY_HOST: '1' }
    const captured = captureModelEnvironment(env)
    const restored = Object.freeze({ ...captured, mainLoopModelOverride: profile.model, settingsModel: profile.model })
    return restored
  })
}

/** Reset process-local model state between independent test scenarios. */
export function _resetModelRuntimeContextForTesting(): void {
  contexts = new AsyncLocalStorage<ModelEnvironment>()
  agentEnvironments.clear()
}
