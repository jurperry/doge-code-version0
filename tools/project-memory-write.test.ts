import { afterAll, afterEach, expect, test } from 'bun:test'
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { getProjectRoot, setProjectRoot } from '../src/bootstrap/state.js'
import { assertProjectMemoryWritePath, getAutoMemPath } from '../src/memdir/paths.js'

const testDir = join(import.meta.dir, '..', 'test')
mkdirSync(testDir, { recursive: true })
const root = mkdtempSync(join(testDir, 'project-memory-write-'))
const projects = join(root, 'projects')
const originalProject = getProjectRoot()
const savedEnv = {
  CLAUDE_CODE_REMOTE_MEMORY_DIR: process.env.CLAUDE_CODE_REMOTE_MEMORY_DIR,
  CLAUDE_COWORK_MEMORY_PATH_OVERRIDE: process.env.CLAUDE_COWORK_MEMORY_PATH_OVERRIDE,
}

afterEach(() => {
  setProjectRoot(originalProject)
  for (const [key, value] of Object.entries(savedEnv)) {
    if (value === undefined) delete process.env[key]
    else process.env[key] = value
  }
  getAutoMemPath.cache.clear()
})
afterAll(() => rmSync(root, { recursive: true, force: true }))

test('uses the resolved memory root and preserves normal writes across projects', async () => {
  process.env.CLAUDE_CODE_REMOTE_MEMORY_DIR = root
  delete process.env.CLAUDE_COWORK_MEMORY_PATH_OVERRIDE
  const workspace = join(root, '四季度病害')
  mkdirSync(join(workspace, '.git'), { recursive: true })
  setProjectRoot(workspace)

  const memoryDir = getAutoMemPath()
  const typoDir = memoryDir.replace('%e7%97%85', '%e7%95%b6')
  expect(typoDir).not.toBe(memoryDir)
  await expect(assertProjectMemoryWritePath(join(typoDir, 'topic.md'))).rejects.toThrow(memoryDir)
  await expect(assertProjectMemoryWritePath(join(memoryDir, 'logs', 'topic.md'))).resolves.toBeUndefined()

  mkdirSync(join(projects, 'existing'), { recursive: true })
  for (const file of [
    join(projects, 'existing', 'memory', 'topic.md'),
    join(projects, 'new', 'session.jsonl'),
    join(root, 'projects-other', 'new', 'memory', 'topic.md'),
    join(workspace, 'memory', 'topic.md'),
  ]) await expect(assertProjectMemoryWritePath(file)).resolves.toBeUndefined()
})

test('honors an explicit memory override even when it is under projects', async () => {
  process.env.CLAUDE_CODE_REMOTE_MEMORY_DIR = root
  process.env.CLAUDE_COWORK_MEMORY_PATH_OVERRIDE = join(projects, 'override', 'memory')
  await expect(assertProjectMemoryWritePath(join(getAutoMemPath(), 'topic.md'))).resolves.toBeUndefined()
})

test('recognizes normalized write paths under a decomposed memory base', async () => {
  const decomposed = join(root, 'Cafe\u0301')
  process.env.CLAUDE_CODE_REMOTE_MEMORY_DIR = decomposed
  delete process.env.CLAUDE_COWORK_MEMORY_PATH_OVERRIDE
  const file = join(decomposed.normalize('NFC'), 'projects', 'unknown', 'memory', 'topic.md')
  await expect(assertProjectMemoryWritePath(file)).rejects.toThrow('unrecognized project directory')
})
