import { inferReasoningPolicy } from './modelPresets.js'
import { getModelProfile, modelProfileEnvPatch } from '../customApiStorage.js'
import { isProfileSelection } from './profileIdentity.js'
import { getModelEnvironment } from './runtimeModelContext.js'
import { getAPIProvider, isFirstPartyAnthropicBaseUrl, type APIProvider } from './providers.js'
import { clearHostReasoningDisables, disableHostReasoningPolicy, getHostReasoningPolicy, hostReasoningLevels, hostReasoningThinking, wasEffortRejected } from './reasoningPolicy.js'
import { isEnvTruthy } from '../envUtils.js'
import type { EffortLevel } from 'src/entrypoints/sdk/runtimeTypes.js'

/**
 * Single source of truth for model thinking/effort capability.
 *
 * Model capability is independent of the wire protocol: protocol adapters decide
 * how an accepted level is expressed (output_config.effort / reasoning_effort /
 * reasoning.effort). Keeping the decision in one place stops CLI, App and SDK
 * from disagreeing about the same model.
 */
export const EFFORT_LEVELS = [
  'low',
  'medium',
  'high',
  'xhigh',
  'max',
] as const satisfies readonly EffortLevel[]

export type { EffortLevel }

export function recordEffortRejection(model: string): void {
  disableHostReasoningPolicy(model)
}

export function clearEffortRejections(): void {
  clearHostReasoningDisables()
}

/** Levels that need no `max_effort` declaration. */
export const BASE_EFFORT_LEVELS = ['low', 'medium', 'high'] as const

export type CapabilityProtocol = 'anthropic' | 'openai' | 'responses'
export type ThinkingMode = 'adaptive' | 'budget' | 'none'
export type CapabilitySource =
  | 'disabled-env'
  | 'always-env'
  | 'catalog'
  | 'builtin'
  | 'default'

export interface EffortCapability {
  model: string
  provider: APIProvider
  protocol: CapabilityProtocol
  /** Non-official ANTHROPIC_BASE_URL — gateways such as GLM/DeepSeek/Kimi. */
  customEndpoint: boolean
  supportsEffort: boolean
  /** `max`/`xhigh` gate. Public models: Claude Opus 4.8 only. */
  supportsMax: boolean
  /** Accepted levels for the UI, already trimmed by the gates above. */
  levels: EffortLevel[]
  defaultLevel?: EffortLevel
  thinking: ThinkingMode
  source: CapabilitySource
}

function resolveProtocol(env: NodeJS.ProcessEnv): CapabilityProtocol {
  const raw = env.CLAUDE_CODE_COMPATIBLE_API_PROVIDER
  return raw === 'openai' || raw === 'responses' ? raw : 'anthropic'
}

export function getEffortCapability(model: string, env = getModelEnvironment()): EffortCapability {
  const profile = isProfileSelection(model) ? getModelProfile(model) : undefined
  if (profile) return getEffortCapability(profile.model, { ...env, ...modelProfileEnvPatch(profile) })
  const provider = getAPIProvider()
  const protocol = resolveProtocol(env)
  const customEndpoint = Boolean(
    env.ANTHROPIC_BASE_URL && !isFirstPartyAnthropicBaseUrl(env),
  )
  const hostPolicy = getHostReasoningPolicy(model, env)
  const policy = hostPolicy ?? inferReasoningPolicy(protocol, env.ANTHROPIC_BASE_URL, model)
  const disabled = isEnvTruthy(env.CLAUDE_CODE_DISABLE_EFFORT)
  const rejected = wasEffortRejected(model, env)
  const forced = !hostPolicy && isEnvTruthy(env.CLAUDE_CODE_ALWAYS_ENABLE_EFFORT)
  const levels = disabled || rejected ? [] : forced ? [...BASE_EFFORT_LEVELS]
    : hostReasoningLevels(policy, !isEnvTruthy(env.CLAUDE_CODE_DISABLE_THINKING))
  const fallback = policy.effort.mode === 'none' ? undefined : policy.effort.defaultLevel
  return {
    model, provider, protocol, customEndpoint, levels,
    supportsEffort: levels.length > 0,
    supportsMax: levels.some(level => level === 'max'),
    defaultLevel: fallback && levels.some(level => level === fallback) ? fallback : undefined,
    thinking: hostReasoningThinking(policy),
    source: disabled ? 'disabled-env' : rejected ? 'default' : forced ? 'always-env' : hostPolicy ? 'catalog' : 'builtin',
  }
}
