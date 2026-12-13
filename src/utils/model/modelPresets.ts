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

function named(field: string): EffortPolicy {
  return { mode: 'named', field, levels: [...LEVELS] }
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


export function effortField(protocol: ModelProtocol): string {
  return protocol === 'anthropic' ? 'output_config.effort' : protocol === 'responses' ? 'reasoning.effort' : 'reasoning_effort'
}

export function genericPolicy(protocol: ModelProtocol): ReasoningPolicy {
  return policy('generic', noThinking(), named(effortField(protocol)), protocol === 'responses'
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
  function namedPolicy(preset: ReasoningPresetId): ReasoningPolicy {
    return policy(preset, { mode: 'always' }, named(field))
  }
  if (/^glm-5\.3(?:$|-)/.test(id)) return namedPolicy('glm')
  if (/^kimi-k3(?:[.-]|$)/.test(id)) return namedPolicy('kimi')
  if (/^deepseek-(?:v4\.1|flash)(?:$|-)/.test(id)) return namedPolicy('deepseek')
  if (/^grok-4\.[67](?:$|-)/.test(id)) return namedPolicy('xai')
  if (/^qwen4-max(?:$|-)/.test(id) && protocol !== 'anthropic') return namedPolicy('qwen')
  if (/^qwen3[.-]8(?:$|-)/.test(id)) {
    if (protocol === 'openai') return policy('qwen', { mode: 'toggle', field: 'enable_thinking', on: true, off: false }, named(field))
    if (protocol === 'anthropic') return namedPolicy('qwen')
  }
  if (/^gpt-5\.[6-9](?:$|-)/.test(id) && protocol !== 'anthropic') {
    if (protocol === 'openai') return namedPolicy('openai')
    const thinking: ThinkingPolicy = supportsAutomaticResponsesSummary(baseURL)
      ? { mode: 'value', field: 'reasoning.summary', value: 'auto' }
      : noThinking()
    return policy('openai', thinking, named(field), {
      openaiFields: ['reasoning_summary_text', 'reasoning_text'],
      display: 'summary'
    })
  }
  if (/^claude-(?:opus|sonnet|fable|mythos)-5(?:$|-)/.test(id) && protocol === 'anthropic') return namedPolicy('anthropic')
  return genericPolicy(protocol)
}
