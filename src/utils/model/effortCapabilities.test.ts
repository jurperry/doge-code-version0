import { expect, test } from 'bun:test'
import { getEffortCapability, EFFORT_LEVELS } from './effortCapabilities.js'

test('legacy gates cannot hide named levels, including on unknown routes', () => {
  for (const model of ['glm-5.3', 'unknown', 'gpt-4o', 'claude-opus-4-8']) {
    for (const flag of ['CLAUDE_CODE_DISABLE_EFFORT', 'CLAUDE_CODE_DISABLE_THINKING', 'CLAUDE_CODE_ALWAYS_ENABLE_EFFORT']) {
      expect(getEffortCapability(model, { [flag]: '1' })).toMatchObject({
        levels: [...EFFORT_LEVELS], supportsMax: true, supportsEffort: true,
      })
    }
  }
})
