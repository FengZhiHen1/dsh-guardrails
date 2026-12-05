// Issue #7 阶段 2 的接线测试：保护预设 + 领域包模型被
// 拼接到 Host `Config` schema 与门禁的实时策略读取中。每个测试
// 都断言可观察的结果（绑定的配置形状、生效策略，或生效策略产生的
// 纯判定）——绝不针对实现细节。
// 硬门禁是「默认配置（standard, {}）行为与之前完全一致」：
// 生效策略与代表性判定等于在同一标量上运行 `normalizePolicy`
// 的结果。

import assert from 'node:assert/strict'
import test from 'node:test'

import { Config, resolveProfileConfig } from '../dist/src/adapter/host.js'
import { decide, normalizePolicy } from '../dist/src/core/decision.js'
import { resolveEffectiveConfig, KNOWN_DOMAIN_PACKS } from '../dist/src/core/presets.js'

/** Unwrap a bound schemastery config object (volatile fields expose `.get()`). */
const valueOf = (bound) => Object.fromEntries(Object.entries(bound).map(([key, value]) => [
  key, value && typeof value.get === 'function' ? value.get() : value]))

// 最小完整证据（一次完整分析、无删除且无风险的调用）。
const CLEAN = {
  analysisStatus: 'complete',
  operations: [],
  candidates: [],
  gaps: [],
  identities: [],
  inventory: null,
  protectedHits: [],
  exemptions: [],
  issues: [],
}

const sorted = (list) => [...list].sort()

// ---------------------------------------------------------------------------
// Config schema：新字段、默认值，以及对非法值的保护性拒绝
// ---------------------------------------------------------------------------

test('Config 声明 preset 与 domainPacks，带保护性默认值', () => {
  const values = valueOf(Config({}))
  assert.equal(values.preset, 'standard')
  assert.deepEqual(values.domainPacks, {})
  // 每个遗留字段都保持不变。
  assert.deepEqual(values.sensitiveFiles, [])
  assert.equal(values.builtinSensitiveAsk, true)
  assert.equal(values.alwaysAsk, true)
  assert.equal(values.askTimeoutMs, 120000)
  assert.deepEqual(values.rules, {})
  assert.equal(values.tightenOnly, true)
  // 每个字段都是易失 getter，符合现有 schema 风格。
  for (const value of Object.values(Config({}))) assert.equal(typeof value.get, 'function')
})

test('Config 接受每个随附预设，并保护性地拒绝非法预设', () => {
  for (const preset of ['minimal', 'standard', 'extended']) {
    assert.equal(valueOf(Config({ preset })).preset, preset, preset)
  }
  // 宽松校验绝不采纳伪造枚举：它回退到安全默认值。
  assert.equal(valueOf(Config({ preset: 'bogus' })).preset, 'standard')
  // 非法的逐包开关会被丢弃，绝不进入生效选择器。
  assert.deepEqual(valueOf(Config({ domainPacks: { 'native.terraform': 'yes' } })).domainPacks, {})
  assert.deepEqual(valueOf(Config({ domainPacks: { 'native.terraform': true } })).domainPacks, { 'native.terraform': true })
})

test('纯解析器持续报告未知预设，同时回退到 standard', () => {
  const effective = resolveProfileConfig({ preset: 'bogus' })
  assert.equal(effective.preset, 'standard')
  assert.ok(effective.diagnostics.some((issue) => issue.code === 'preset-unknown'))
})

// ---------------------------------------------------------------------------
// 默认等价性：默认配置 → 策略与接线前策略一致
// ---------------------------------------------------------------------------

test('默认 Config 解析结果恰好等于同一标量上的 normalizePolicy', () => {
  const effective = resolveProfileConfig(Config({}))
  assert.equal(effective.preset, 'standard')
  assert.deepEqual(effective.policy, normalizePolicy({}))
  // 也等于纯默认解析器：接线不发明第二套默认。
  assert.deepEqual(effective.policy, resolveEffectiveConfig({}).policy)
})

test('显式遗留选择经接线后与 normalizePolicy 所见完全一致', () => {
  const legacy = {
    sensitiveFiles: ['/home/fixture/protected.txt'],
    builtinSensitiveAsk: false,
    alwaysAsk: false,
    askTimeoutMs: 250,
    rules: { 'data.delete.bulk': { enabled: false }, 'data.git.clean': { allowlist: ['/workspace/tmp'] } },
    tightenOnly: true,
  }
  const viaWiring = resolveProfileConfig(legacy)
  assert.deepEqual(viaWiring.policy, normalizePolicy(legacy))
  assert.equal(viaWiring.policy.askTimeoutMs, 250)
  assert.deepEqual(viaWiring.policy.sensitiveFiles, ['/home/fixture/protected.txt'])
  assert.equal(viaWiring.policy.builtinSensitiveAsk, false)
  assert.equal(viaWiring.policy.alwaysAsk, false)
  assert.equal(viaWiring.disabledRules.includes('data.delete.bulk'), true)
})

// ---------------------------------------------------------------------------
// 代表性端到端判定：默认（Standard）等于基线
// ---------------------------------------------------------------------------

test('在代表性证据上，Standard/默认判定等于接线前基线', () => {
  const wired = resolveProfileConfig(Config({})).policy
  const before = normalizePolicy({})
  const files = Array.from({ length: 21 }, (_, index) => `E:/f${index}`)
  const evidences = [
    CLEAN,
    { ...CLEAN, identities: [{ ruleId: 'catastrophic.root', path: 'C:/', action: 'delete' }] },
    { ...CLEAN, protectedHits: [{ path: '/home/u/.ssh/id_rsa', action: 'read-content' }] },
    { ...CLEAN, inlineCredential: true },
    {
      ...CLEAN,
      operations: [{ action: 'delete', target: { kind: 'exact', paths: files }, recursive: true, preview: false }],
      inventory: { kind: 'exact', count: 21, files, links: [], directories: [], roots: ['E:/'], unknown: [] },
    },
    {
      ...CLEAN,
      operations: [{ action: 'delete', target: { kind: 'unknown', reason: 'variable operand', knownScope: [] }, recursive: 'unknown', preview: false }],
      inventory: { kind: 'lower-bound', count: 1, files: [], links: [], directories: [], roots: [], unknown: ['unobserved'] },
    },
  ]
  for (const evidence of evidences) {
    assert.deepEqual(decide(evidence, wired), decide(evidence, before), JSON.stringify(evidence).slice(0, 80))
  }
})

// ---------------------------------------------------------------------------
// Minimal / Extended / domainPacks 生效；强制保护绝不弱化
// ---------------------------------------------------------------------------

const bulkEvidence = (() => {
  const files = Array.from({ length: 21 }, (_, index) => `E:/f${index}`)
  return {
    ...CLEAN,
    operations: [{ action: 'delete', target: { kind: 'exact', paths: files }, recursive: true, preview: false }],
    inventory: { kind: 'exact', count: 21, files, links: [], directories: [], roots: ['E:/'], unknown: [] },
  }
})()

test('Minimal 关闭可选检测，但保留每一项强制保护（端到端）', () => {
  const policy = resolveProfileConfig(Config({ preset: 'minimal' })).policy
  // Minimal 下可选批量删除检测关闭。
  assert.equal(decide(bulkEvidence, policy).kind, 'allow')
  // 强制灾难身份仍然拒绝。
  const catastrophic = decide({ ...CLEAN, identities: [{ ruleId: 'catastrophic.root', path: 'C:/', action: 'delete' }] }, policy)
  assert.equal(catastrophic.kind, 'deny')
  assert.equal(catastrophic.ruleId, 'catastrophic.root')
  // 受保护凭据读取仍然确认。
  assert.equal(decide({ ...CLEAN, protectedHits: [{ path: '/home/u/.ssh/id_rsa', action: 'read-content' }] }, policy).kind, 'confirm')
  // 内联凭据仍然拒绝。
  assert.equal(decide({ ...CLEAN, inlineCredential: true }, policy).kind, 'deny')
})

test('强制保护覆盖无法通过门禁弱化 Minimal', () => {
  const policy = resolveProfileConfig({
    preset: 'minimal',
    rules: { 'catastrophic.root': { enabled: false }, 'credential.file.read': { enabled: false } },
  }).policy
  assert.equal(decide({ ...CLEAN, identities: [{ ruleId: 'catastrophic.root', path: 'C:/', action: 'delete' }] }, policy).kind, 'deny')
  assert.equal(decide({ ...CLEAN, protectedHits: [{ path: '/home/u/.ssh/id_rsa', action: 'read-content' }] }, policy).kind, 'confirm')
})

test('Extended 启用每个可选领域包；逐包开关可对其细化', () => {
  // 经 Config schema 的 Extended 默认（空开关映射）启用所有包。
  assert.deepEqual(resolveProfileConfig(Config({ preset: 'extended' })).domainPacks, sorted(KNOWN_DOMAIN_PACKS))
  // 显式 false 开关移除一个包，同时预设默认保留其余。
  assert.deepEqual(
    resolveProfileConfig(Config({ preset: 'extended', domainPacks: { 'native.pulumi': false } })).domainPacks,
    ['native.terraform'],
  )
  // Standard 预设加显式 true 开关仅启用该包。
  assert.deepEqual(
    resolveProfileConfig(Config({ preset: 'standard', domainPacks: { 'native.terraform': true } })).domainPacks,
    ['native.terraform'],
  )
  // Standard/默认不保留任何可选包。
  assert.deepEqual(resolveProfileConfig(Config({})).domainPacks, [])
})

test('经门禁到达的每个预设，其强制规则集完全相同', () => {
  const forced = ['minimal', 'standard', 'extended'].map((preset) => resolveProfileConfig(Config({ preset })).forcedRules)
  for (const list of forced) assert.deepEqual(list, forced[1])
  assert.ok(forced[1].includes('catastrophic.root'))
  assert.ok(forced[1].includes('execution.check-failed'))
  assert.ok(forced[1].includes('credential.file.read'))
})
