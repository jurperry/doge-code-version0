/** Gateways sometimes wrap validation failures in a transient HTTP status.
 * Inspect the error, not any echoed request body. */
export function isEffortError(error: unknown, field?: string, depth = 0): boolean {
  if (depth > 5) return false
  if (typeof error === 'string') {
    const start = error.indexOf('{')
    if (start >= 0) {
      try {
        const parsed = JSON.parse(error.slice(start))
        if (parsed && typeof parsed === 'object') {
          return isEffortError(error.slice(0, start), field, depth + 1) || isEffortError(parsed, field, depth + 1)
        }
      } catch { /* A plain-text diagnostic can also contain braces. */ }
    }
    if (field && error.split(/[^\w.-]+/).some(part => part === field || part.endsWith('.' + field))) return true
    return /(?:^|[^a-z])(?<!best[ -])(?:reasoning[_. -]?)?effort(?:[^a-z]|$)|思考强度|推理强度/i.test(error)
  }
  if (!error || typeof error !== 'object') return false
  if (Array.isArray(error)) return error.some(entry => isEffortError(entry, field, depth + 1))
  const item = error as Record<string, unknown>
  if (Array.isArray(item.loc) && isEffortError(item.loc.join('.'), field, depth + 1)) return true
  return ['message', 'msg', 'detail', 'errors', 'param', 'code', 'field', 'type', 'error', 'originalError', 'cause'].some(key =>
    item[key] && item[key] !== error && isEffortError(item[key], field, depth + 1))
}
