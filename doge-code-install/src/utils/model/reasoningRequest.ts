import type { EffortLevel, ModelProtocol, ReasoningPolicy, ThinkingPolicy } from './modelCatalog.js'

import { effortField, effortLevels, isEffortLevel } from './modelPresets.js'

export function isReasoningFieldPath(path: unknown): path is string {
  return typeof path === 'string' && path.split('.').every(part =>
    /^[a-zA-Z_][\w-]*$/.test(part) && !Object.hasOwn(Object.prototype, part) && part !== 'prototype')
}

export function reasoningPathsOverlap(a: unknown, b: string): boolean {
  return typeof a === 'string' && (a === b || a.startsWith(`${b}.`) || b.startsWith(`${a}.`))
}

function thinkingIsOff(thinking: ThinkingPolicy, enabled?: boolean): boolean {
  return enabled === false || (thinking.mode === 'toggle' && thinking.defaultEnabled === false)
}

// Only explicit selections restrict the menu. Never infer support from a model name.
export function availableEffortLevels(policy?: ReasoningPolicy, _thinkingEnabled?: boolean): EffortLevel[] {
  const selected = policy?.allowedEfforts
  const all = effortLevels()
  const levels = Array.isArray(selected) ? all.filter(level => selected.includes(level)) : []
  return levels.length ? levels : all
}

function setPath(target: Record<string, unknown>, path: string, value: unknown): void {
  if (!isReasoningFieldPath(path)) return
  const parts = path.split('.')
  let parent = target
  for (const key of parts.slice(0, -1)) {
    const child = parent[key]
    if (!child || typeof child !== 'object' || Array.isArray(child)) parent[key] = {}
    parent = parent[key] as Record<string, unknown>
  }
  parent[parts.at(-1)!] = structuredClone(value)
}

function deletePath(target: Record<string, unknown>, path: string): void {
  const [key, ...parts] = path.split('.')
  if (!key || !Object.hasOwn(target, key)) return
  if (!parts.length) {
    delete target[key]
    return
  }
  const value = target[key]
  if (!value || typeof value !== 'object' || Array.isArray(value)) return
  const next = { ...(value as Record<string, unknown>) }
  deletePath(next, parts.join('.'))
  if (Object.keys(next).length) target[key] = next
  else delete target[key]
}

export function removeEffortFields(target: Record<string, unknown>, policy?: ReasoningPolicy): void {
  for (const path of ['output_config.effort', 'reasoning.effort', 'reasoning_effort', 'anthropic_internal.effort_override']) {
    deletePath(target, path)
  }
  if (policy && 'field' in policy.effort && isReasoningFieldPath(policy.effort.field)) deletePath(target, policy.effort.field)
}

// Keep explicitly configured custom paths. Old none/budget presets and stale
// protocol fields use the current protocol's standard name.
export function requestEffortField(policy: ReasoningPolicy, protocol?: ModelProtocol): string {
  const { effort, thinking } = policy
  if (effort.mode === 'named' && isReasoningFieldPath(effort.field) &&
      !('field' in thinking && reasoningPathsOverlap(thinking.field, effort.field)) &&
      !(protocol && ['output_config.effort', 'reasoning.effort', 'reasoning_effort'].includes(effort.field))) {
    return effort.field
  }
  return effortField(protocol ?? 'anthropic')
}

export function planReasoningRequest(input: {
  policy: ReasoningPolicy
  protocol?: ModelProtocol
  requested?: EffortLevel | 'auto'
  outputLimit?: number
  suppressEffort?: boolean
  thinkingEnabled?: boolean
}): {
  request: Record<string, unknown>
  applied: EffortLevel | 'auto'
  downgraded: boolean
  warnings: string[]
  levels: EffortLevel[]
} {
  const { policy, outputLimit, thinkingEnabled, suppressEffort } = input
  const { thinking } = policy
  const off = thinkingIsOff(thinking, thinkingEnabled)
  const levels = availableEffortLevels(policy)
  const effective = !suppressEffort && isEffortLevel(input.requested) && levels.includes(input.requested) ? input.requested : undefined
  const request = structuredClone(policy.extraBody ?? {})
  if (off) {
    if ('field' in thinking && isReasoningFieldPath(thinking.field)) deletePath(request, thinking.field)
    if (thinking.mode === 'toggle') setPath(request, thinking.field, thinking.off)
  } else if (thinking.mode === 'value' && thinking.field !== 'output_config.effort') {
    setPath(request, thinking.field, thinking.value)
  } else if (thinking.mode === 'budget') {
    const budget = Math.min(Math.max(1, thinking.budgetTokens ?? 4096), outputLimit === undefined ? Infinity : Math.max(1, outputLimit - 1))
    if (thinking.field !== 'thinking' || budget >= 1024) {
      setPath(request, thinking.field, { type: 'enabled', budget_tokens: budget })
    }
  } else if (thinking.mode === 'toggle' && (thinking.defaultEnabled === true || effective)) {
    setPath(request, thinking.field, thinking.on)
  }

  // Sanitize last so neither extraBody nor a legacy toggle can reintroduce
  // a stale effort. Keep adjacent summary, format and thinking settings.
  removeEffortFields(request, policy)
  if (effective) setPath(request, requestEffortField(policy, input.protocol), effective)
  return { request, applied: effective ?? 'auto', downgraded: false, warnings: [], levels }
}
