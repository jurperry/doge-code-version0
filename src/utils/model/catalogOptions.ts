import type { ReasoningPolicy } from './modelCatalog.js'
import { effortLevels, isEffortLevel } from './modelPresets.js'

export const INPUTS = ['text', 'image', 'audio', 'video'] as const
export type InputModality = typeof INPUTS[number]

export interface ModelOptions {
  inputModalities?: InputModality[]
}

export function normalizeModelOptions(raw: { inputModalities?: unknown; inputModality?: unknown }): ModelOptions {
  const inputs = raw.inputModalities
  const inputModalities = INPUTS.filter(input => input === 'text' || (Array.isArray(inputs)
    ? inputs.includes(input)
    : input === 'image' && raw.inputModality !== 'text'))
  return { inputModalities }
}

/** Keep user choices separate from obsolete preset levels and translation maps. */
export function normalizePolicy(policy: ReasoningPolicy, selected = policy.allowedEfforts): ReasoningPolicy {
  const { allowedEfforts: _old, ...result } = policy
  const allowedEfforts = effortLevels().filter(level => Array.isArray(selected) && selected.includes(level))
  const rule = policy.effort
  if (rule?.mode === 'named') {
    const level = rule.defaultLevel
    result.effort = {
      mode: 'named', field: rule.field,
      ...(isEffortLevel(level) && (!allowedEfforts.length || allowedEfforts.includes(level)) ? { defaultLevel: level } : {})
    }
  } else if (rule?.mode === 'budget') {
    // Old token-to-level conversions are obsolete. Independent thinking budgets remain intact.
    result.effort = { mode: 'none' }
  }
  return { ...result, ...(allowedEfforts.length ? { allowedEfforts } : {}) }
}

export function acceptsImages(model?: ModelOptions): boolean {
  return model?.inputModalities?.includes('image') ?? true
}
