// Frozen readers for the two policy shapes that App 0.2.293 and CLI 2.1.361
// persisted without recording whether the user had edited them. Migration only.
import { isDeepStrictEqual } from 'node:util'
import type { EffortLevel, EffortPolicy, ModelProtocol, ReasoningPolicy, ReasoningPresetId, ResponsePolicy, ThinkingPolicy } from './modelCatalog.js'

const LEVELS: EffortLevel[] = ['low', 'medium', 'high', 'xhigh', 'max']
const BASE_LEVELS: EffortLevel[] = ['low', 'medium', 'high']
const NO_LEVELS: EffortLevel[] = []

/** 去掉本地上下文/日期后缀，仅用于能力判断；真正发送走 upstreamModel。 */
function normalizeReasoningModelId(model: string): string {
  return model
    .toLowerCase()
    .trim()
    .replace(/\[(?:1|2)m\]$/i, '')
    .replace(/@\d+$/, '')
}

function hostOf(baseURL?: string): string {
  if (!baseURL?.trim()) return ''
  try {
    return new URL(baseURL.trim()).host.toLowerCase()
  } catch {
    return ''
  }
}

function isOfficialAnthropic(baseURL?: string): boolean {
  if (!baseURL?.trim()) return true
  const host = hostOf(baseURL)
  return host === 'api.anthropic.com' || host.endsWith('.anthropic.com')
}

function isOfficialOpenAI(baseURL?: string): boolean {
  if (!baseURL?.trim()) return true
  const host = hostOf(baseURL)
  return host === 'api.openai.com' || host.endsWith('.openai.com')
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

function isClaude(id: string): boolean {
  return /^claude-/.test(id)
}

function isClaude45(id: string): boolean {
  return /^claude-(?:opus|sonnet|haiku)-4-5(?:$|[-.])/.test(id)
}

function isClaudeModern(id: string): boolean {
  return (
    /^claude-(?:fable|mythos)-(?:5|5-1)(?:$|[-.])/.test(id) ||
    /^claude-opus-(?:5|5-5|4-[678])(?:$|[-.])/.test(id) ||
    /^claude-sonnet-(?:5|4-6)(?:$|[-.])/.test(id)
  )
}

function claudeLevels(id: string): EffortLevel[] {
  if (/^claude-opus-4-8(?:$|[-.])/.test(id)) return [...LEVELS]
  if (
    isClaudeModern(id) ||
    /^claude-opus-4-5(?:$|[-.])/.test(id) ||
    /^claude-sonnet-4-5(?:$|[-.])/.test(id)
  ) {
    return [...BASE_LEVELS]
  }
  return NO_LEVELS
}

function anthopicThinking(id: string): ThinkingPolicy {
  if (isClaudeModern(id)) {
    return { mode: 'value', field: 'thinking', value: { type: 'adaptive', display: 'summarized' } }
  }
  if (isClaude45(id)) {
    return { mode: 'budget', field: 'thinking', budgetTokens: 4096 }
  }
  return noThinking()
}

function anthropicPolicy(id: string, official: boolean): ReasoningPolicy {
  if (!official) {
    // 自定义 Anthropic 兼容端点：不主动发 Claude 专有 thinking 字段；
    // effort 仅在模型看起来像 Claude 时给 base 档，用户可在面板覆盖。
    return policy(
      'anthropic',
      noThinking(),
      isClaude(id) ? named('output_config.effort', BASE_LEVELS) : noEffort()
    )
  }
  const levels = claudeLevels(id)
  return policy(
    'anthropic',
    anthopicThinking(id),
    levels.length ? named('output_config.effort', levels) : noEffort()
  )
}

function openaiPolicy(id: string, official: boolean): ReasoningPolicy {
  if (!official) {
    // 自定义 OpenAI 兼容端点：只有看起来像官方推理模型时才给档位，
    // 其他一律保守不发（需要时在面板显式开启）。
    if (/^gpt-(?:5\.[6-9]|6)(?:$|[-.])/.test(id)) {
      return policy('openai', { mode: 'always' }, named('reasoning_effort', LEVELS))
    }
    if (/^(?:o[1-9](?:$|[-.])|gpt-5(?:$|[-.]))/.test(id)) {
      return policy('openai', { mode: 'always' }, named('reasoning_effort', BASE_LEVELS))
    }
    return policy('openai', noThinking(), noEffort())
  }
  if (/^gpt-(?:3|4o|4\.1|4\.5)(?:$|[-.])/.test(id) || /^gpt-4(?:-turbo(?:-preview)?|-\d{4})?$/.test(id)) {
    return policy('openai', noThinking(), noEffort(), { openaiFields: [], display: 'none' })
  }
  if (/^gpt-(?:5\.[6-9]|6)(?:$|[-.])/.test(id)) {
    return policy('openai', { mode: 'always' }, named('reasoning_effort', LEVELS))
  }
  if (/^(?:o[1-9](?:$|[-.])|gpt-5(?:$|[-.]))/.test(id)) {
    return policy('openai', { mode: 'always' }, named('reasoning_effort', BASE_LEVELS))
  }
  return policy('openai', noThinking(), noEffort())
}

function responsesPolicy(id: string, official: boolean): ReasoningPolicy {
  if (!official) {
    if (/^gpt-(?:5\.[6-9]|6)(?:$|[-.])/.test(id)) {
      return policy('openai', { mode: 'always' }, named('reasoning.effort', LEVELS))
    }
    if (/^(?:o[1-9](?:$|[-.])|gpt-5(?:$|[-.]))/.test(id)) {
      return policy('openai', { mode: 'always' }, named('reasoning.effort', BASE_LEVELS))
    }
    return policy('openai', noThinking(), noEffort(), {
      openaiFields: ['reasoning_summary_text', 'reasoning_text'],
      display: 'summary'
    })
  }
  if (/^gpt-(?:3|4o|4\.1|4\.5)(?:$|[-.])/.test(id)) {
    return policy('openai', noThinking(), noEffort(), { openaiFields: [], display: 'none' })
  }
  if (/^gpt-(?:5\.[6-9]|6)(?:$|[-.])/.test(id)) {
    return policy(
      'openai',
      { mode: 'value', field: 'reasoning.summary', value: 'auto' },
      named('reasoning.effort', LEVELS),
      { openaiFields: ['reasoning_summary_text', 'reasoning_text'], display: 'summary' }
    )
  }
  if (/^(?:o[1-9](?:$|[-.])|gpt-5(?:$|[-.]))/.test(id)) {
    return policy(
      'openai',
      { mode: 'value', field: 'reasoning.summary', value: 'auto' },
      named('reasoning.effort', BASE_LEVELS),
      { openaiFields: ['reasoning_summary_text', 'reasoning_text'], display: 'summary' }
    )
  }
  return policy('openai', noThinking(), noEffort(), {
    openaiFields: ['reasoning_summary_text', 'reasoning_text'],
    display: 'summary'
  })
}

function effortFieldFor(protocol: ModelProtocol): string {
  if (protocol === 'anthropic') return 'output_config.effort'
  if (protocol === 'responses') return 'reasoning.effort'
  return 'reasoning_effort'
}

function deepseekPolicy(id: string, protocol: ModelProtocol): ReasoningPolicy {
  // 保留六档 UI（历史行为）：medium/xhigh 在网关上收敛到 high。
  return policy(
    'deepseek',
    { mode: 'always' },
    named(effortFieldFor(protocol), LEVELS, {
      wireMap: { medium: 'high', xhigh: 'high' },
      appliedMap: { medium: 'high', xhigh: 'high' }
    })
  )
}

function glmPolicy(id: string, protocol: ModelProtocol): ReasoningPolicy {
  const field = effortFieldFor(protocol)
  if (/glm-5\.3|flashx/.test(id)) {
    return policy('glm', { mode: 'always' }, named(field, LEVELS, {
      wireMap: { medium: 'high', xhigh: 'max' },
      appliedMap: { medium: 'high', xhigh: 'max' }
    }))
  }
  if (/glm-5\.2/.test(id)) {
    return policy(
      'glm',
      { mode: 'always' },
      named(field, LEVELS, {
        wireMap: { low: 'low', medium: 'medium', high: 'high', xhigh: 'xhigh', max: 'max' },
        appliedMap: { low: 'high', medium: 'high', xhigh: 'max' }
      })
    )
  }
  return policy('glm', { mode: 'always' }, named(field, LEVELS))
}

function kimiPolicy(id: string, protocol: ModelProtocol): ReasoningPolicy {
  if (/k2\.6|k2\.7/.test(id)) {
    return policy('kimi', { mode: 'always' }, noEffort())
  }
  return policy('kimi', { mode: 'always' }, named(effortFieldFor(protocol), LEVELS, {
    wireMap: { medium: 'high', xhigh: 'high' },
    appliedMap: { medium: 'high', xhigh: 'high' }
  }))
}

function qwenPolicy(id: string, protocol: ModelProtocol): ReasoningPolicy {
  if (protocol === 'openai') {
    return policy(
      'qwen',
      { mode: 'toggle', field: 'enable_thinking', on: true, off: false },
      {
        mode: 'budget',
        field: 'thinking_budget',
        levels: LEVELS,
        budgets: { low: 1024, medium: 4096, high: 16384, xhigh: 24576, max: 32768 },
        maxBudget: 32768,
        reserveOutputTokens: 1024
      }
    )
  }
  if (protocol === 'responses') {
    return policy('qwen', { mode: 'always' }, noEffort(), {
      openaiFields: ['reasoning_summary_text', 'reasoning_text'],
      display: 'summary'
    })
  }
  if (/qwen3\.8|qwen3-8/.test(id)) {
    return policy(
      'qwen',
      { mode: 'always' },
      named('output_config.effort', LEVELS, {
        wireMap: { high: 'xhigh', xhigh: 'xhigh', max: 'xhigh' },
        appliedMap: { high: 'xhigh', max: 'xhigh' }
      })
    )
  }
  if (/glm-5\.3|flashx/.test(id)) {
    return policy('qwen', { mode: 'always' }, named('output_config.effort', ['low', 'high', 'max']))
  }
  if (/glm-5\.2/.test(id)) {
    return policy(
      'qwen',
      { mode: 'always' },
      named('output_config.effort', LEVELS, {
        wireMap: { low: 'low', medium: 'medium', high: 'high', xhigh: 'xhigh', max: 'max' },
        appliedMap: { low: 'high', medium: 'high', xhigh: 'max' }
      })
    )
  }
  return policy(
    'qwen',
    { mode: 'always' },
    named('output_config.effort', LEVELS, {
      wireMap: { low: 'high', medium: 'high', high: 'high', xhigh: 'max', max: 'max' },
      appliedMap: { low: 'high', medium: 'high', xhigh: 'max' }
    })
  )
}

function xaiPolicy(id: string, protocol: ModelProtocol): ReasoningPolicy {
  if (/grok-(?:4\.6|5)/.test(id)) {
    return policy('xai', { mode: 'always' }, named(effortFieldFor(protocol), LEVELS, {
      appliedMap: { max: 'xhigh' }
    }))
  }
  return policy('xai', { mode: 'always' }, named(effortFieldFor(protocol), LEVELS, {
    appliedMap: { xhigh: 'high', max: 'high' }
  }))
}

function genericPolicy(protocol: ModelProtocol): ReasoningPolicy {
  return policy(
    'generic',
    noThinking(),
    noEffort(),
    protocol === 'responses'
      ? { openaiFields: ['reasoning_summary_text', 'reasoning_text'], display: 'summary' }
      : DEFAULT_RESPONSE
  )
}

/**
 * 根据协议、官方/自定义端点、模型名推断默认策略。
 * 未知模型默认“不发 thinking/effort，但宽容解析常见响应字段”。
 */
function inferReasoningPolicy(protocol: ModelProtocol, baseURL: string | undefined, model: string): ReasoningPolicy {
  const id = normalizeReasoningModelId(model)
  const officialAnthropic = protocol === 'anthropic' && isOfficialAnthropic(baseURL)
  const officialOpenAI = (protocol === 'openai' || protocol === 'responses') && isOfficialOpenAI(baseURL)

  if (isClaude(id)) return anthropicPolicy(id, officialAnthropic)
  if (protocol === 'anthropic') {
    if (/deepseek/.test(id)) return deepseekPolicy(id, protocol)
    if (/glm-|flashx/.test(id)) return glmPolicy(id, protocol)
    if (/kimi|moonshot/.test(id)) return kimiPolicy(id, protocol)
    if (/qwen/.test(id)) return qwenPolicy(id, protocol)
    if (/grok/.test(id)) return xaiPolicy(id, protocol)
    return genericPolicy(protocol)
  }
  if (protocol === 'responses') {
    if (/deepseek/.test(id)) return deepseekPolicy(id, protocol)
    if (/glm-|flashx/.test(id)) return glmPolicy(id, protocol)
    if (/kimi|moonshot/.test(id)) return kimiPolicy(id, protocol)
    if (/qwen/.test(id)) return qwenPolicy(id, protocol)
    if (/grok/.test(id)) return xaiPolicy(id, protocol)
    return responsesPolicy(id, officialOpenAI)
  }
  if (/deepseek/.test(id)) return deepseekPolicy(id, protocol)
  if (/glm-|flashx/.test(id)) return glmPolicy(id, protocol)
  if (/kimi|moonshot/.test(id)) return kimiPolicy(id, protocol)
  if (/qwen/.test(id)) return qwenPolicy(id, protocol)
  if (/grok/.test(id)) return xaiPolicy(id, protocol)
  return openaiPolicy(id, officialOpenAI)
}

function inferNamed(
  field: string,
  levels: EffortLevel[],
  wireMap?: Partial<Record<EffortLevel, string>>,
  appliedMap?: Partial<Record<EffortLevel, EffortLevel>>,
): EffortPolicy {
  return {
    mode: 'named',
    field,
    levels: [...levels],
    ...(wireMap ? { wireMap } : {}),
    ...(appliedMap ? { appliedMap } : {}),
  }
}

function inferPolicy(
  preset: ReasoningPresetId,
  thinking: ThinkingPolicy,
  effort: EffortPolicy,
): ReasoningPolicy {
  return {
    preset,
    thinking,
    effort,
    response: { openaiFields: ['reasoning_content', 'reasoning'], display: 'full' },
  }
}

function inferCatalogReasoningPolicy(
  protocol: ModelProtocol,
  baseURL: string | undefined,
  model: string,
): ReasoningPolicy {
  const id = normalizeReasoningModelId(model)
  const field = effortFieldFor(protocol)
  if (/^claude-/.test(id)) return anthropicPolicy(id, isOfficialAnthropic(baseURL))
  if (/deepseek/.test(id)) {
    return inferPolicy('deepseek', { mode: 'always' }, inferNamed(field, LEVELS, { medium: 'high', xhigh: 'high' }, { medium: 'high', xhigh: 'high' }))
  }
  if (/glm-|flashx/.test(id)) {
    if (/glm-5\.3|flashx/.test(id)) {
      return inferPolicy('glm', { mode: 'always' }, inferNamed(field, LEVELS, { medium: 'high', xhigh: 'max' }, { medium: 'high', xhigh: 'max' }))
    }
    if (/glm-5\.2/.test(id)) {
      return inferPolicy('glm', { mode: 'always' }, inferNamed(field, LEVELS, undefined, { low: 'high', medium: 'high', xhigh: 'max' }))
    }
    return inferPolicy('glm', { mode: 'always' }, inferNamed(field, LEVELS))
  }
  if (/kimi|moonshot/.test(id)) {
    if (/k2\.6|k2\.7/.test(id)) return inferPolicy('kimi', { mode: 'always' }, { mode: 'none' })
    return inferPolicy('kimi', { mode: 'always' }, inferNamed(field, LEVELS, { medium: 'high', xhigh: 'high' }, { medium: 'high', xhigh: 'high' }))
  }
  if (/qwen/.test(id)) {
    if (protocol === 'openai') {
      return inferPolicy('qwen', { mode: 'toggle', field: 'enable_thinking', on: true, off: false }, {
        mode: 'budget',
        field: 'thinking_budget',
        levels: LEVELS,
        budgets: { low: 1024, medium: 4096, high: 16384, xhigh: 24576, max: 32768 },
        maxBudget: 32768,
        reserveOutputTokens: 1024,
      })
    }
    if (protocol === 'responses') {
      return inferPolicy('qwen', { mode: 'always' }, { mode: 'none' })
    }
    return inferPolicy('qwen', { mode: 'always' }, inferNamed('output_config.effort', LEVELS, { low: 'high', medium: 'high', xhigh: 'max', max: 'max' }, { low: 'high', medium: 'high', xhigh: 'max' }))
  }
  if (/grok/.test(id)) {
    return inferPolicy('xai', { mode: 'always' }, inferNamed(field, LEVELS, undefined, /grok-(?:4\.6|5)/.test(id) ? { max: 'xhigh' } : { xhigh: 'high', max: 'high' }))
  }
  if (/^(?:o[1-9](?:$|[-.])|gpt-5(?:$|[-.]))/.test(id)) {
    return protocol === 'responses'
      ? inferPolicy('openai', { mode: 'value', field: 'reasoning.summary', value: 'auto' }, inferNamed(field, BASE_LEVELS))
      : inferPolicy('openai', { mode: 'none' }, inferNamed(field, BASE_LEVELS))
  }
  return inferPolicy('generic', { mode: 'none' }, { mode: 'none' })
}

export function wasLegacyDefault(protocol: ModelProtocol, baseURL: string | undefined, model: string, stored: ReasoningPolicy): boolean {
  const id = normalizeReasoningModelId(model).split('/').at(-1) ?? ''
  if (protocol === 'responses' && /^gpt-5\.[6-9](?:$|-)/.test(id)) {
    // App 0.2.294 and CLI 2.1.362 inferred this preset for every endpoint.
    const previous = policy('openai', { mode: 'value', field: 'reasoning.summary', value: 'auto' },
      named('reasoning.effort', LEVELS), {
        openaiFields: ['reasoning_summary_text', 'reasoning_text'],
        display: 'summary'
      })
    if (isDeepStrictEqual(stored, previous)) return true
  }
  return [inferReasoningPolicy, inferCatalogReasoningPolicy].some(infer =>
    isDeepStrictEqual(stored, JSON.parse(JSON.stringify(infer(protocol, baseURL, model)))))
}
