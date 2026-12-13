import type { EffortLevel } from './effortCapabilities.js'
import type { ModelProtocol } from './modelCatalog.js'
import { getHostReasoningPolicy, planHostReasoning } from './reasoningPolicy.js'
import { suppressEffort } from '../effortContext.js'

/** Protocol adapters handle the standard field. A catalog may supply a custom
 * field or extra thinking controls, never a translation of a named level. */
export function planEffortWire(input: {
  model: string
  requested: EffortLevel | undefined
  protocol?: ModelProtocol
  thinkingEnabled?: boolean
  maxOutputTokens?: number
}): {
  gateway: 'catalog' | 'generic'
  wireEffort?: EffortLevel
  extraBody?: Record<string, unknown>
  applied?: EffortLevel
} {
  const requested = suppressEffort() ? undefined : input.requested
  const policy = getHostReasoningPolicy(input.model)
  if (!policy) return { gateway: 'generic', applied: requested, wireEffort: requested }
  const { wireEffort, extraBody, applied } = planHostReasoning({ ...input, policy, requested })
  return { gateway: 'catalog', wireEffort, extraBody, applied }
}
