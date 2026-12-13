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

// #10 事实契约一致性静态守卫：契约与实际使用必须一致，避免再次出现平行模型或未接线的类型。
test('facts.ts 的 AnalysisResult 参数化操作与候选，可承接发出边界的 EmittedRiskFinding', () => {
  const facts = read('../src/core/facts.ts')
  assert.match(
    facts,
    /interface\s+AnalysisResult<\s*TOperation\s*=\s*OperationFact\s*,\s*TCandidate\s*=\s*RiskFinding\s*>/u,
    'AnalysisResult 必须同时参数化操作与候选类型',
  )
  assert.match(facts, /candidates:\s*TCandidate\[\]/u, 'AnalysisResult.candidates 必须用候选类型参数')
  assert.match(facts, /interface\s+ReadonlyAnalysisResult</u, '应提供只读投影 ReadonlyAnalysisResult')
})

test('分析入口用共享 AnalysisResult 承接发出边界的候选，不再本地定义结果接口', () => {
  const analysis = read('../src/adapter/analysis/index.ts')
  assert.doesNotMatch(analysis, /interface\s+AnalysisResult\b/u, 'analysis/index.ts 不得再本地声明 AnalysisResult')
  assert.match(
    analysis,
    /AnalysisResult\s+=\s+SharedAnalysisResult<\s*EmittedOperationFact\s*,\s*EmittedRiskFinding\s*>/u,
    '分析入口应以 EmittedOperationFact/EmittedRiskFinding 实例化共享契约',
  )
})

test('evidence 的 EvidenceOperation 是 EmittedOperationFact 的只读投影，不是带过宽索引签名的重复定义', () => {
  const types = read('../src/adapter/evidence/types.ts')
  const match = types.match(/export type EvidenceOperation =[\s\S]*?(?=\n\n|export interface|\nexport type|$)/u)
  assert.ok(match, '应存在 EvidenceOperation 类型定义')
  const block = match[0]
  assert.match(block, /Pick<\s*EmittedOperationFact/u, 'EvidenceOperation 必须从 EmittedOperationFact 投影')
  assert.match(block, /Readonly</u, 'EvidenceOperation 必须是只读投影')
  assert.doesNotMatch(block, /\[key: string\]: unknown/u, 'EvidenceOperation 不得保留过宽索引签名')
  assert.doesNotMatch(types, /export interface EvidenceOperation\b/u, 'EvidenceOperation 不得再是独立 interface')
})

test('证据快照的候选与缺口取自契约发出形态，而非未知数组', () => {
  const types = read('../src/adapter/evidence/types.ts')
  assert.match(types, /readonly candidates: readonly EmittedRiskFinding\[\]/u, 'EvidenceSnapshot.candidates 应为 EmittedRiskFinding 只读数组')
  assert.match(types, /readonly gaps: readonly CoverageGap\[\]/u, 'EvidenceSnapshot.gaps 应为 CoverageGap 只读数组')
})
