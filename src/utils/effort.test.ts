import { expect, test } from 'bun:test'
import { resolveAppliedEffort, toPersistableEffort } from './effort.js'
import { captureModelEnvironment, runWithModelEnvironment } from './model/runtimeModelContext.js'

test('the session selects the literal level, auto masks saved values', () => {
  for (const level of ['auto', 'unset', 'low', 'medium', 'high', 'xhigh', 'max'] as const) {
    runWithModelEnvironment(captureModelEnvironment({ CLAUDE_CODE_EFFORT_LEVEL: level }), () => {
      const expected = level === 'auto' || level === 'unset' ? undefined : level
      expect(resolveAppliedEffort('unknown', 'low')).toBe(expected)
      expect(toPersistableEffort(expected)).toBe(expected)
    })
  }
})
