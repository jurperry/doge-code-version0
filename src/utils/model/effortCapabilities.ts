import { availableEffortLevels } from './reasoningRequest.js'
import { inferReasoningPolicy } from './modelPresets.js'
import { getModelProfile, modelProfileEnvPatch } from '../customApiStorage.js'
import { isProfileSelection } from './profileIdentity.js'
import { getModelEnvironment } from './runtimeModelContext.js'
import { getAPIProvider, isFirstPartyAnthropicBaseUrl, type APIProvider } from './providers.js'
import { getHostReasoningPolicy, hostReasoningThinking } from './reasoningPolicy.js'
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

export type CapabilityProtocol = 'anthropic' | 'openai' | 'responses'
export type ThinkingMode = 'adaptive' | 'budget' | 'none'
export type CapabilitySource = 'catalog' | 'builtin'

export interface EffortCapability {
  model: string
  provider: APIProvider
  protocol: CapabilityProtocol
  /** Non-official ANTHROPIC_BASE_URL — gateways such as GLM/DeepSeek/Kimi. */
  customEndpoint: boolean
  supportsEffort: boolean
  supportsMax: boolean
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
  const levels = availableEffortLevels(policy)
  return {
    model, provider, protocol, customEndpoint, levels,
    supportsEffort: true, supportsMax: levels.includes('max'),
    thinking: hostReasoningThinking(policy),
    source: hostPolicy ? 'catalog' : 'builtin',
  }
}
