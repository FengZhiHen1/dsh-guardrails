// 公共契约分层守卫：`src/core/facts.ts` 是唯一权威定义，`core/**` 严禁反向依赖
// `adapter/**` 或 `@deepseek-ai/*`。用静态扫描锁定这条架构红线，避免契约迁移时回退。

import assert from 'node:assert/strict'
import test from 'node:test'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'

const read = (relative) => readFileSync(fileURLToPath(new URL(relative, import.meta.url)), 'utf8')

const IMPORT_ADAPTER = /^\s*(?:import|export)\b[^\n]*\bfrom\s+['"][^'"]*adapter[^'"]*['"]/mu
const IMPORT_DSH = /^\s*(?:import|export)\b[^\n]*from\s+['"]@deepseek-ai\//mu

test('core/facts.ts 不反向依赖 adapter 或宿主 SDK', () => {
  const facts = read('../src/core/facts.ts')
  assert.doesNotMatch(facts, IMPORT_ADAPTER, 'facts.ts 不得 import adapter/**')
  assert.doesNotMatch(facts, IMPORT_DSH, 'facts.ts 不得 import @deepseek-ai/*')
})

test('core/decision.ts 保持只依赖 core 模块', () => {
  const decision = read('../src/core/decision.ts')
  assert.doesNotMatch(decision, IMPORT_ADAPTER, 'decision.ts 不得 import adapter/**')
  assert.doesNotMatch(decision, IMPORT_DSH, 'decision.ts 不得 import @deepseek-ai/*')
})
