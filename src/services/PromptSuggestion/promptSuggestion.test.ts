import { expect, test } from 'bun:test'
import { shouldFilterSuggestion } from './promptSuggestion.js'

test('short next prompts do not require spaces in Chinese or Japanese', () => {
  for (const input of ['继续', '跑一下相关测试', 'テストを実行', 'run the tests']) {
    expect(shouldFilterSuggestion(input, 'user_intent', 'sdk')).toBe(false)
  }
})

test('silence, acknowledgements and malformed predictions stay hidden', () => {
  for (const input of ['无建议。', '没问题', '好的！', '谢谢', 'silence', 'test', '改一下\n再检查', '中'.repeat(100)]) {
    expect(shouldFilterSuggestion(input, 'user_intent', 'sdk')).toBe(true)
  }
})
