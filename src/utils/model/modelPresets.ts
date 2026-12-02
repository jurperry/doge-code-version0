import { planReasoningRequest } from './reasoningRequest.js'
import type { EffortLevel, EffortPolicy, ModelProtocol, ReasoningPolicy, ReasoningPresetId, ResponsePolicy, ThinkingPolicy } from './modelCatalog.js'

const LEVELS: EffortLevel[] = ['low', 'medium', 'high', 'xhigh', 'max']

/** 去掉本地上下文/日期后缀，仅用于能力判断；真正发送走 upstreamModel。 */
export function normalizeReasoningModelId(model: string): string {
  return model
    .toLowerCase()
    .trim()
    .replace(/\[(?:1|2)m\]$/i, '')
    .replace(/@\d+$/, '')
}

export function isEffortLevel(value: unknown): value is EffortLevel {
  return typeof value === 'string' && (LEVELS as string[]).includes(value)
}

export function effortLevels(): EffortLevel[] {
  return [...LEVELS]
}

function named(
  field: string,
  levels: EffortLevel[],
  options?: {
    defaultLevel?: EffortLevel
    wireMap?: Partial<Record<EffortLevel, string>>
    appliedMap?: Partial<Record<EffortLevel, EffortLevel>>
  }
): EffortPolicy {
  return { mode: 'named', field, levels: [...levels], ...options }
}

function noEffort(): EffortPolicy {
  return { mode: 'none' }
}

function noThinking(): ThinkingPolicy {
  return { mode: 'none' }
}

const DEFAULT_RESPONSE: ResponsePolicy = {
  openaiFields: ['reasoning_content', 'reasoning'],
  display: 'full'
}

function policy(
  preset: ReasoningPresetId,
  thinking: ThinkingPolicy,
  effort: EffortPolicy,
  response: ResponsePolicy = DEFAULT_RESPONSE,
  extraBody?: Record<string, unknown>
): ReasoningPolicy {
  return { preset, thinking, effort, response, ...(extraBody ? { extraBody } : {}) }
}


function effortField(protocol: ModelProtocol): string {
  return protocol === 'anthropic' ? 'output_config.effort' : protocol === 'responses' ? 'reasoning.effort' : 'reasoning_effort'
}

export function genericPolicy(protocol: ModelProtocol): ReasoningPolicy {
  return policy('generic', noThinking(), noEffort(), protocol === 'responses'
    ? { openaiFields: ['reasoning_summary_text', 'reasoning_text'], display: 'summary' } : DEFAULT_RESPONSE)
}

const examples: Record<ReasoningPresetId, string> = {
  anthropic: 'claude-opus-5', openai: 'gpt-5.6', deepseek: 'deepseek-v4.1-flash',
  glm: 'glm-5.3', kimi: 'kimi-k3', qwen: 'qwen4-max', xai: 'grok-4.6', generic: ''
}

export function policyForPreset(preset: ReasoningPresetId, protocol: ModelProtocol, baseURL?: string): ReasoningPolicy {
  return inferReasoningPolicy(protocol, baseURL, examples[preset])
}

function supportsAutomaticResponsesSummary(baseURL?: string): boolean {
  try {
    return new URL(baseURL ?? '').origin === 'https://api.openai.com'
  } catch {
    return false
  }
}

// Built-in controls for current models. Other endpoints can declare an explicit policy.
export function inferReasoningPolicy(protocol: ModelProtocol, baseURL: string | undefined, model: string): ReasoningPolicy {
  const id = normalizeReasoningModelId(model).split('/').at(-1) ?? ''
  const field = effortField(protocol)
  function namedPolicy(preset: ReasoningPresetId, map?: Partial<Record<EffortLevel, EffortLevel>>): ReasoningPolicy {
    return policy(preset, { mode: 'always' }, named(field, LEVELS, map && { wireMap: map, appliedMap: map }))
  }
  if (/^glm-5\.3(?:$|-)/.test(id)) return namedPolicy('glm', { medium: 'high', xhigh: 'max' })
  if (/^kimi-k3\.1(?:$|-)/.test(id)) return namedPolicy('kimi', { xhigh: 'max' })
  if (/^kimi-k3(?:$|-)/.test(id) || /^deepseek-(?:v4\.1|flash)(?:$|-)/.test(id)) {
    return namedPolicy(id.startsWith('kimi') ? 'kimi' : 'deepseek', { medium: 'high', xhigh: 'high' })
  }
  if (/^grok-4\.[67](?:$|-)/.test(id)) return namedPolicy('xai', { max: 'xhigh' })
  if (/^qwen4-max(?:$|-)/.test(id) && protocol !== 'anthropic') return namedPolicy('qwen', { medium: 'high', max: 'xhigh' })
  if (/^qwen3[.-]8(?:$|-)/.test(id)) {
    if (protocol === 'openai') return policy('qwen', { mode: 'toggle', field: 'enable_thinking', on: true, off: false }, {
      mode: 'budget', field: 'thinking_budget', levels: [...LEVELS], budgets: { low: 1024, medium: 4096, high: 16384, xhigh: 24576, max: 32768 },
      maxBudget: 32768, reserveOutputTokens: 1024
    })
    if (protocol === 'anthropic') return namedPolicy('qwen', { high: 'xhigh', max: 'xhigh' })
  }
  if (/^gpt-5\.[6-9](?:$|-)/.test(id) && protocol !== 'anthropic') {
    if (protocol === 'openai') return namedPolicy('openai')
    const thinking: ThinkingPolicy = supportsAutomaticResponsesSummary(baseURL)
      ? { mode: 'value', field: 'reasoning.summary', value: 'auto' }
      : noThinking()
    return policy('openai', thinking, named(field, LEVELS), {
      openaiFields: ['reasoning_summary_text', 'reasoning_text'],
      display: 'summary'
    })
  }
  if (/^claude-(?:opus|sonnet|fable|mythos)-5(?:$|-)/.test(id) && protocol === 'anthropic') return namedPolicy('anthropic')
  return genericPolicy(protocol)
}

export function builtinWireEffort(protocol: ModelProtocol, model: string, level: EffortLevel, outputLimit?: number, thinkingEnabled?: boolean) {
  const policy = inferReasoningPolicy(protocol, undefined, model)
  const effort = policy.effort
  if (effort.mode === 'none' || thinkingEnabled === false) return undefined
  if (effort.mode === 'named') {
    const applied = effort.appliedMap?.[level] ?? level
    return { applied, wireEffort: effort.wireMap?.[level] ?? level, downgraded: applied !== level }
  }
  const plan = planReasoningRequest({ policy, requested: level, outputLimit, thinkingEnabled })
  return plan.applied === 'auto' ? undefined : { applied: plan.applied, extraBody: plan.request, downgraded: plan.downgraded }
}
