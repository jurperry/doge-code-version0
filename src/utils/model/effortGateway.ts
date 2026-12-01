import { builtinWireEffort, isEffortLevel } from './modelPresets.js'
import type { EffortLevel } from './effortCapabilities.js'
import { getModelEnvironment } from './runtimeModelContext.js'
import { getHostReasoningPolicy, planHostReasoning } from './reasoningPolicy.js'
import { suppressEffort } from '../effortContext.js'

/**
 * Gateway-aware effort wire mapping.
 *
 * Internal code works with one five-level ladder (low/medium/high/xhigh/max),
 * but providers accept different subsets and express thinking differently
 * (`reasoning_effort`, `output_config.effort`, `reasoning.effort`, Qwen's
 * enable_thinking/thinking_budget). Mapping here prevents:
 *  - sending a value the gateway rejects (400), and
 *  - silently claiming a level that was never sent (the user-facing `applied`).
 *
 * Sources: docs/validation research (2026-10-18) under
 * E:\ClaudeCode\research\llm-thinking-apis.md. Gateways whose Anthropic
 * endpoint does not document effort (GLM) deliberately send nothing.
 */
export type EffortWireProtocol = 'anthropic' | 'openai' | 'responses'
export type EffortGatewayKind =
  | 'anthropic'
  | 'openai'
  | 'deepseek'
  | 'glm'
  | 'kimi'
  | 'qwen'
  | 'openrouter'
  | 'xai'
  | 'gemini'
  | 'catalog'
  | 'generic'

export interface EffortWirePlan {
  gateway: EffortGatewayKind
  /** Value for output_config.effort / reasoning_effort / reasoning.effort. */
  wireEffort?: string
  /** Extra top-level request body fields (e.g. Qwen enable_thinking). */
  extraBody?: Record<string, unknown>
  /** Level the user should see as applied (undefined = nothing sent). */
  applied?: EffortLevel
  downgraded: boolean
  reason?: 'gateway-unsupported' | 'gateway-clamped' | 'gateway-unverified'
  /** Human-readable detail for warnings/logs. */
  detail?: string
}

function resolveProtocol(protocol?: EffortWireProtocol): EffortWireProtocol {
  if (protocol) return protocol
  const raw = getModelEnvironment().CLAUDE_CODE_COMPATIBLE_API_PROVIDER
  return raw === 'openai' || raw === 'responses' ? raw : 'anthropic'
}

function resolveBaseURL(baseURL?: string): string {
  return (baseURL ?? getModelEnvironment().ANTHROPIC_BASE_URL ?? '').toLowerCase()
}

function detectGateway(baseURL: string, model: string): EffortGatewayKind {
  if (baseURL.includes('openrouter.ai')) return 'openrouter'
  if (baseURL.includes('deepseek')) return 'deepseek'
  if (/bigmodel|zhipu|z\.ai/.test(baseURL)) return 'glm'
  if (/moonshot|kimi/.test(baseURL)) return 'kimi'
  if (/dashscope|aliyuncs|qwen|model-studio/.test(baseURL)) return 'qwen'
  if (baseURL.includes('api.openai.com')) return 'openai'
  if (baseURL.includes('x.ai')) return 'xai'
  if (/googleapis|gemini/.test(baseURL)) return 'gemini'
  if (baseURL.includes('api.anthropic.com')) return 'anthropic'
  // Custom gateways that proxy multiple vendors: infer from the model id.
  if (model.includes('deepseek')) return 'deepseek'
  if (model.startsWith('glm-') || model.includes('glm-')) return 'glm'
  if (model.includes('kimi') || model.includes('moonshot')) return 'kimi'
  if (model.includes('qwen')) return 'qwen'
  if (baseURL) return 'generic'
  return 'generic'
}

export function planEffortWire(input: {
  model: string
  requested: EffortLevel | undefined
  protocol?: EffortWireProtocol
  baseURL?: string
  /** Provider-level thinking toggle; only Qwen's budget mode consumes it. */
  thinkingEnabled?: boolean
  /** Output-token ceiling, used to cap Qwen thinking_budget. */
  maxOutputTokens?: number
}): EffortWirePlan {
  const suppressed = suppressEffort()
  // Catalog policy 优先：CLI 不再按模型名/网关猜测。
  const catalogPolicy = getHostReasoningPolicy(input.model)
  if (catalogPolicy) {
    const catalogPlan = planHostReasoning({
      policy: catalogPolicy,
      requested: input.requested,
      suppressEffort: suppressed,
      thinkingEnabled: input.thinkingEnabled,
      maxOutputTokens: input.maxOutputTokens,
    })
    return {
      gateway: 'catalog',
      ...(catalogPlan.wireEffort ? { wireEffort: catalogPlan.wireEffort } : {}),
      ...(catalogPlan.extraBody ? { extraBody: catalogPlan.extraBody } : {}),
      ...(catalogPlan.applied ? { applied: catalogPlan.applied } : {}),
      downgraded: catalogPlan.downgraded,
      ...(catalogPlan.warnings.length
        ? { reason: 'gateway-clamped' as const, detail: catalogPlan.warnings.join('; ') }
        : {}),
    }
  }
  const protocol = resolveProtocol(input.protocol)
  const baseURL = resolveBaseURL(input.baseURL)
  const model = input.model.toLowerCase()
  const gateway = baseURL
    ? detectGateway(baseURL, model)
    : protocol === 'anthropic'
      ? 'anthropic'
      : 'openai'
  if (suppressed || !isEffortLevel(input.requested)) {
    return { gateway, downgraded: false }
  }
  if (gateway === 'generic' || gateway === 'openrouter' || gateway === 'gemini') {
    return { gateway, applied: input.requested, wireEffort: input.requested, downgraded: false }
  }
  const mapped = builtinWireEffort(protocol, model, input.requested, input.maxOutputTokens, input.thinkingEnabled)
  return mapped ? { gateway, ...mapped } : { gateway, downgraded: true, reason: 'gateway-unsupported' }
}
