import { isEffortError } from './effortError.js'
import type { EffortLevel } from './effortCapabilities.js'
import { catalogPolicyForModel, type ReasoningPolicy } from './modelCatalog.js'
import { availableEffortLevels, requestEffortField, planReasoningRequest, removeEffortFields } from './reasoningRequest.js'
import { getModelEnvironment } from './runtimeModelContext.js'
import { sshReasoningPolicy, usesSshModelTunnel } from './sshReasoningPolicy.js'

/**
 * Reasoning policy read directly from the unified Model Catalog.
 *
 * Local processes share `~/.doge/model-catalog.json`. An SSH worker receives
 * the active connection's reasoning controls from the client that owns it.
 */

export type HostReasoningPolicy = ReasoningPolicy
export { removeEffortFields }

export interface HostReasoningPlan {
  wireEffort?: EffortLevel
  extraBody?: Record<string, unknown>
  applied?: EffortLevel
  downgraded: boolean
  warnings: string[]
  levels: EffortLevel[]
  supportsEffort: boolean
  supportsMax: boolean
  thinking: 'adaptive' | 'budget' | 'none'
  responseFields: string[]
}

function isPolicy(value: unknown): value is HostReasoningPolicy {
  if (!value || typeof value !== 'object') return false
  const p = value as HostReasoningPolicy
  return !!p.thinking && typeof p.thinking === 'object' && !!p.effort && typeof p.effort === 'object' && !!p.response && typeof p.response === 'object'
}

/** Read the model's policy from the catalog (active connection first). */
export function getHostReasoningPolicy(model: string, env = getModelEnvironment()): HostReasoningPolicy | undefined {
  const policy = usesSshModelTunnel(env)
    ? sshReasoningPolicy(model, env)
    : catalogPolicyForModel(model, undefined, env)
  return isPolicy(policy) ? policy : undefined
}

// Normalize a provider's custom field name once, before any fallback or
// transport-specific error handling can discard the original parameter.
export function modelEffortError(error: unknown, model: string): Error | undefined {
  if (isEffortError(error)) return error instanceof Error ? error : new Error(String(error))
  const effort = getHostReasoningPolicy(model)?.effort
  if (effort?.mode !== 'named' || !isEffortError(error, effort.field)) return
  return new Error('思考强度参数被拒绝。' + (error instanceof Error ? error.message : String(error)), { cause: error })
}

export function hostReasoningLevels(policy: HostReasoningPolicy | undefined, thinkingEnabled?: boolean): EffortLevel[] {
  return policy ? availableEffortLevels(policy, thinkingEnabled) : []
}

export function hostReasoningThinking(policy: HostReasoningPolicy | undefined): 'adaptive' | 'budget' | 'none' {
  if (!policy) return 'none'
  if (policy.thinking.mode === 'budget' && policy.thinking.field === 'thinking') return 'budget'
  if (policy.thinking.mode === 'value' && policy.thinking.field === 'thinking') {
    const value = policy.thinking.value
    if (value && typeof value === 'object' && (value as { type?: unknown }).type === 'adaptive') return 'adaptive'
  }
  return 'none'
}

export function hostResponseFields(policy: HostReasoningPolicy | undefined): string[] {
  if (policy?.response.display === 'none') return []
  const fields = policy?.response.openaiFields?.filter((f) => typeof f === 'string' && f.trim())
  return fields?.length ? fields : ['reasoning_content', 'reasoning']
}

/** Adapt the catalog's wire plan to the CLI's Anthropic output_config path. */
export function planHostReasoning(input: {
  policy: HostReasoningPolicy
  protocol?: import('./modelCatalog.js').ModelProtocol
  requested: EffortLevel | undefined
  maxOutputTokens?: number
  suppressEffort?: boolean
  thinkingEnabled?: boolean
}): HostReasoningPlan {
  const { policy, maxOutputTokens } = input
  const { request, applied, levels, downgraded, warnings } = planReasoningRequest({
    ...input,
    outputLimit: maxOutputTokens,
  })
  let wireEffort: EffortLevel | undefined
  if (applied !== 'auto' && requestEffortField(policy, input.protocol) === 'output_config.effort') {
    const output = request.output_config as Record<string, unknown>
    wireEffort = applied
    delete output.effort
    if (Object.keys(output).length === 0) delete request.output_config
  }
  return {
    ...(wireEffort ? { wireEffort } : {}),
    ...(Object.keys(request).length ? { extraBody: request } : {}),
    ...(applied === 'auto' ? {} : { applied }),
    downgraded,
    warnings,
    levels,
    supportsEffort: levels.length > 0,
    supportsMax: levels.includes('max'),
    thinking: hostReasoningThinking(policy),
    responseFields: hostResponseFields(policy),
  }
}
