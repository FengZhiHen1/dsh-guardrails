// src/core/presets.ts 的单元测试——Issue #7 的纯配置模型
// 阶段 1（保护预设 + 遗留迁移）。此处不演练运行时接线；
// 每个断言都关于可观察的生效配置（哪些规则
// 被启用/强制、哪些领域包生效）或同一生效策略产生的
// 纯判定结果。

import assert from 'node:assert/strict'
import test from 'node:test'
import {
  CONFIGURABLE_DETECTION_RULES,
  FORCED_SAFETY_RULES,
  KNOWN_DOMAIN_PACKS,
  PRESETS,
  PRESET_NAMES,
  PROTECTED_CREDENTIAL_RULES,
  migrateLegacyConfig,
  resolveEffectiveConfig,
} from '../dist/src/core/presets.js'
import {
  CATASTROPHIC_RULES,
  CHECK_FAILED_RULE,
  CONFIGURABLE_RULES,
  decide,
  normalizePolicy,
} from '../dist/src/core/decision.js'
import { createPilotRegistry } from '../dist/src/adapter/analysis/native/index.js'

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

const codes = (effective) => effective.diagnostics.map((issue) => issue.code).sort()
const sorted = (list) => [...list].sort()
const EXPECTED_FORCED = sorted([...CATASTROPHIC_RULES, CHECK_FAILED_RULE, ...PROTECTED_CREDENTIAL_RULES])

// ---------------------------------------------------------------------------
// 规则分区与预设定义
// ---------------------------------------------------------------------------

test('规则分区：强制安全、受保护凭据与可配置检测彼此不交且完备', () => {
  assert.deepEqual(sorted(FORCED_SAFETY_RULES), sorted([...CATASTROPHIC_RULES, CHECK_FAILED_RULE]))
  assert.deepEqual(sorted(PROTECTED_CREDENTIAL_RULES), ['credential.file.mutate', 'credential.file.read', 'credential.inline'])

  // 可配置检测 + 受保护凭据合起来恰好是完整目录。
  const union = sorted([...CONFIGURABLE_DETECTION_RULES, ...PROTECTED_CREDENTIAL_RULES])
  assert.deepEqual(union, sorted(CONFIGURABLE_RULES))

  // 强制安全 id 绝不在可配置目录中（它们不可被覆盖）。
  for (const id of FORCED_SAFETY_RULES) assert.equal(CONFIGURABLE_RULES.has(id), false)
  // 没有任何 id 同时是强制且可检测配置的。
  for (const id of FORCED_SAFETY_RULES) assert.equal(CONFIGURABLE_DETECTION_RULES.includes(id), false)
})

test('预设定义绝不禁用强制或受保护规则', () => {
  assert.deepEqual(PRESET_NAMES, ['minimal', 'standard', 'extended'])
  for (const name of PRESET_NAMES) {
    const preset = PRESETS[name]
    assert.equal(preset.name, name)
    for (const id of preset.disabledRules) {
      assert.equal(FORCED_SAFETY_RULES.includes(id), false, `${name} 不得禁用强制 ${id}`)
      assert.equal(PROTECTED_CREDENTIAL_RULES.includes(id), false, `${name} 不得禁用受保护 ${id}`)
    }
  }
  // 仅 minimal 移除可配置检测规则；standard/extended 保留默认。
  assert.deepEqual(sorted(PRESETS.minimal.disabledRules), sorted(CONFIGURABLE_DETECTION_RULES))
  assert.deepEqual(PRESETS.standard.disabledRules, [])
  assert.deepEqual(PRESETS.extended.disabledRules, [])
})

test('已知领域包镜像原生 pilot 注册表（#6）——漂移保护', () => {
  const registry = createPilotRegistry()
  const packIds = sorted(registry.list().map((pack) => pack.id))
  assert.deepEqual(packIds, sorted(KNOWN_DOMAIN_PACKS))
})

// ---------------------------------------------------------------------------
// 默认 / Standard 预设——必须等于当前默认（无静默变更）
// ---------------------------------------------------------------------------

test('standard 预设（默认）启用每个可配置规则，并保留来自 normalizePolicy 的策略默认值', () => {
  const effective = resolveEffectiveConfig({})
  assert.equal(effective.preset, 'standard')
  assert.deepEqual(effective.disabledRules, [])
  assert.deepEqual(effective.enabledRules, CONFIGURABLE_DETECTION_RULES)
  assert.deepEqual(effective.domainPacks, [])
  assert.deepEqual(effective.forcedRules, EXPECTED_FORCED)
  // 唯一权威默认来源：解析后的策略等于 normalizePolicy({})。
  assert.deepEqual(effective.policy, normalizePolicy({}))
  assert.deepEqual(effective.diagnostics, [])
})

test('显式 standard 预设解析结果与默认一致', () => {
  const a = resolveEffectiveConfig({})
  const b = resolveEffectiveConfig({ preset: 'standard' })
  assert.deepEqual(b.enabledRules, a.enabledRules)
  assert.deepEqual(b.disabledRules, a.disabledRules)
  assert.deepEqual(b.forcedRules, a.forcedRules)
  assert.deepEqual(b.domainPacks, a.domainPacks)
  assert.deepEqual(b.policy, a.policy)
})

// ---------------------------------------------------------------------------
// Minimal / Extended 预设及其叠加关系
// ---------------------------------------------------------------------------

test('minimal 预设关闭可选检测但保留每项强制保护', () => {
  const effective = resolveEffectiveConfig({ preset: 'minimal' })
  assert.equal(effective.preset, 'minimal')
  assert.deepEqual(effective.enabledRules, [])
  assert.deepEqual(effective.disabledRules, CONFIGURABLE_DETECTION_RULES)
  assert.deepEqual(effective.domainPacks, [])
  assert.deepEqual(effective.forcedRules, EXPECTED_FORCED)
  // 策略标量保持其保护性默认值。
  assert.equal(effective.policy.builtinSensitiveAsk, true)
  assert.equal(effective.policy.alwaysAsk, true)
  assert.equal(effective.policy.askTimeoutMs, 120000)
  assert.equal(effective.policy.tightenOnly, true)
})

test('extended 预设启用全部检测以及每个可选领域包', () => {
  const effective = resolveEffectiveConfig({ preset: 'extended' })
  assert.equal(effective.preset, 'extended')
  assert.deepEqual(effective.enabledRules, CONFIGURABLE_DETECTION_RULES)
  assert.deepEqual(effective.disabledRules, [])
  assert.deepEqual(effective.domainPacks, sorted(KNOWN_DOMAIN_PACKS))
  assert.deepEqual(effective.forcedRules, EXPECTED_FORCED)
})

test('强制规则集在每个预设下完全相同（叠加层级绝不弱化它）', () => {
  const forced = PRESET_NAMES.map((name) => resolveEffectiveConfig({ preset: name }).forcedRules)
  assert.deepEqual(forced[0], EXPECTED_FORCED)
  assert.deepEqual(forced[1], EXPECTED_FORCED)
  assert.deepEqual(forced[2], EXPECTED_FORCED)
})

// ---------------------------------------------------------------------------
// 叠加在预设之上的用户覆盖
// ---------------------------------------------------------------------------

test('用户覆盖可重新启用 minimal 禁用的规则', () => {
  const effective = resolveEffectiveConfig({
    preset: 'minimal',
    rules: { 'data.delete.bulk': { enabled: true } },
  })
  assert.equal(effective.enabledRules.includes('data.delete.bulk'), true)
  assert.equal(effective.disabledRules.includes('data.delete.bulk'), false)
  // 除非重新启用，否则仍关闭。
  assert.equal(effective.disabledRules.includes('data.delete.dynamic'), true)
})

test('用户覆盖可禁用 standard 启用的规则', () => {
  const effective = resolveEffectiveConfig({ rules: { 'data.git.clean': { enabled: false } } })
  assert.equal(effective.disabledRules.includes('data.git.clean'), true)
  assert.equal(effective.enabledRules.includes('data.git.clean'), false)
})

test('允许清单及重复的允许清单条目被保留并去重', () => {
  const effective = resolveEffectiveConfig({
    rules: { 'data.delete.bulk': { allowlist: ['/a/b', '/a/b', '/a/c'] } },
  })
  assert.deepEqual(effective.policy.rules['data.delete.bulk'].allowlist, ['/a/b', '/a/c'])
})

test('覆盖无法禁用不可配置的强制规则，且会被报告', () => {
  const effective = resolveEffectiveConfig({
    rules: { 'catastrophic.root': { enabled: false }, 'execution.check-failed': { enabled: false } },
  })
  assert.equal(effective.forcedRules.includes('catastrophic.root'), true)
  assert.equal(effective.forcedRules.includes('execution.check-failed'), true)
  assert.equal(effective.disabledRules.includes('catastrophic.root'), false)
  assert.ok(codes(effective).includes('rule-override-not-configurable'))
  // 尝试的覆盖绝不进入 policy.rules。
  assert.equal(Object.hasOwn(effective.policy.rules, 'catastrophic.root'), false)
  assert.equal(Object.hasOwn(effective.policy.rules, 'execution.check-failed'), false)
})

test('在配置中被禁用的受保护凭据规则仍保持强制（tightenOnly 锁定）', () => {
  const effective = resolveEffectiveConfig({
    preset: 'minimal',
    rules: { 'credential.file.read': { enabled: false }, 'credential.inline': { enabled: false } },
  })
  // 按配置契约被接纳入 policy.rules……
  assert.equal(effective.policy.rules['credential.file.read'].enabled, false)
  // ……但仍报告为强制，绝不报告为实际禁用。
  assert.equal(effective.forcedRules.includes('credential.file.read'), true)
  assert.equal(effective.forcedRules.includes('credential.inline'), true)
  assert.equal(effective.disabledRules.includes('credential.file.read'), false)
})

// ---------------------------------------------------------------------------
// 非法值、未知键、重复项——保护性处理，绝不抛出
// ---------------------------------------------------------------------------

test('未知预设名回退到 standard 并给出诊断', () => {
  const effective = resolveEffectiveConfig({ preset: 'bogus' })
  assert.equal(effective.preset, 'standard')
  assert.deepEqual(effective.enabledRules, CONFIGURABLE_DETECTION_RULES)
  assert.ok(codes(effective).includes('preset-unknown'))
})

test('领域包选择丢弃未知条目、去重，并报告畸形清单', () => {
  const effective = resolveEffectiveConfig({
    preset: 'standard',
    domainPacks: ['native.terraform', 'native.terraform', 'native.bogus', 5, ''],
  })
  assert.deepEqual(effective.domainPacks, ['native.terraform'])
  const list = codes(effective)
  assert.ok(list.includes('domain-pack-unknown'))
  assert.ok(list.includes('domain-packs-dropped'))

  const notArray = resolveEffectiveConfig({ domainPacks: 'native.terraform' })
  assert.deepEqual(notArray.domainPacks, [])
  assert.ok(codes(notArray).includes('domain-packs-not-array'))
})

test('未知顶层键被报告且不回显其值', () => {
  const effective = resolveEffectiveConfig({ foo: 'do-not-log-me' })
  const issue = effective.diagnostics.find((entry) => entry.code === 'unknown-config-key')
  assert.ok(issue)
  assert.equal(issue.detail, 'foo')
  assert.equal(JSON.stringify(effective.diagnostics).includes('do-not-log-me'), false)
})

test('非法策略值由 normalizePolicy 报告并保护性跳过', () => {
  const effective = resolveEffectiveConfig({
    askTimeoutMs: -1,
    rules: { 'data.delete.bulk': { enabled: 'yes', allowlist: 'nope' } },
    sensitiveFiles: 'not-a-list',
  })
  const list = codes(effective)
  assert.ok(list.includes('ask-timeout-invalid'))
  assert.ok(list.includes('rule-enabled-invalid'))
  assert.ok(list.includes('rule-allowlist-invalid'))
  assert.ok(list.includes('sensitive-files-not-array'))
  // 保护性默认值保留。
  assert.equal(effective.policy.askTimeoutMs, 120000)
  assert.deepEqual(effective.policy.sensitiveFiles, [])
})

test('非对象 rules 字段被报告，且不削弱预设底线', () => {
  const effective = resolveEffectiveConfig({ preset: 'minimal', rules: 'oops' })
  assert.ok(codes(effective).includes('rules-not-object'))
  // minimal 预设的禁用集仍生效（保护默认值保留）。
  assert.deepEqual(effective.disabledRules, CONFIGURABLE_DETECTION_RULES)
})

test('恶意的 __proto__ 规则 id 被报告为未知，绝不应用', () => {
  const hostile = JSON.parse('{"rules":{"__proto__":{"enabled":false}}}')
  const effective = resolveEffectiveConfig(hostile)
  assert.ok(codes(effective).includes('rule-override-unknown-id'))
  assert.equal(Object.hasOwn(effective.policy.rules, '__proto__'), false)
})

test('resolveEffectiveConfig 对垃圾输入绝不抛出，并保护性降级', () => {
  for (const raw of [undefined, null, 42, 'nope', [], true]) {
    const effective = resolveEffectiveConfig(raw)
    assert.equal(effective.preset, 'standard')
    assert.deepEqual(effective.forcedRules, EXPECTED_FORCED)
    assert.deepEqual(effective.policy.sensitiveFiles, [])
    assert.equal(effective.policy.tightenOnly, true)
  }
  assert.ok(codes(resolveEffectiveConfig(42)).includes('config-not-object'))
  assert.deepEqual(codes(resolveEffectiveConfig(undefined)), [])
  assert.deepEqual(codes(resolveEffectiveConfig(null)), [])
})

test('将生效策略重新输入是幂等的（单一权威默认）', () => {
  const first = resolveEffectiveConfig({ preset: 'minimal' })
  const second = resolveEffectiveConfig(first.policy)
  assert.deepEqual(second.policy, first.policy)
})

test('无第二默认来源：无覆盖时预设选择绝不改变策略标量', () => {
  const base = normalizePolicy({})
  for (const name of PRESET_NAMES) {
    assert.deepEqual(resolveEffectiveConfig({ preset: name }).policy.sensitiveFiles, base.sensitiveFiles)
    assert.equal(resolveEffectiveConfig({ preset: name }).policy.builtinSensitiveAsk, base.builtinSensitiveAsk)
    assert.equal(resolveEffectiveConfig({ preset: name }).policy.alwaysAsk, base.alwaysAsk)
    assert.equal(resolveEffectiveConfig({ preset: name }).policy.askTimeoutMs, base.askTimeoutMs)
    assert.equal(resolveEffectiveConfig({ preset: name }).policy.tightenOnly, base.tightenOnly)
  }
})

// ---------------------------------------------------------------------------
// 强制保护不可弱化——通过真实判定引擎证明
// ---------------------------------------------------------------------------

test('minimal 预设 + 尝试覆盖仍拒绝灾难身份', () => {
  const policy = resolveEffectiveConfig({
    preset: 'minimal',
    rules: { 'catastrophic.root': { enabled: false } },
  }).policy
  const decision = decide({ ...CLEAN, identities: [{ ruleId: 'catastrophic.root', path: 'C:/', action: 'delete' }] }, policy)
  assert.equal(decision.kind, 'deny')
  assert.equal(decision.ruleId, 'catastrophic.root')
})

test('minimal 预设 + 禁用的受保护凭据覆盖仍确认该读取', () => {
  const policy = resolveEffectiveConfig({
    preset: 'minimal',
    rules: { 'credential.file.read': { enabled: false } },
  }).policy
  const decision = decide(
    { ...CLEAN, protectedHits: [{ path: '/home/u/.ssh/id_rsa', action: 'read-content' }] },
    policy,
  )
  assert.equal(decision.kind, 'confirm')
  assert.equal(decision.ruleId, 'credential.file.read')
})

test('minimal 预设 + 禁用的 credential.inline 覆盖仍拒绝内联密钥', () => {
  const policy = resolveEffectiveConfig({
    preset: 'minimal',
    rules: { 'credential.inline': { enabled: false } },
  }).policy
  const decision = decide({ ...CLEAN, inlineCredential: true }, policy)
  assert.equal(decision.kind, 'deny')
  assert.equal(decision.ruleId, 'credential.inline')
})

test('standard/默认行为不变：批量删除与动态删除仍确认/拒绝', () => {
  const files = Array.from({ length: 21 }, (_, index) => `E:/f${index}`)
  const bulk = {
    ...CLEAN,
    operations: [{ action: 'delete', target: { kind: 'exact', paths: files }, recursive: true, preview: false }],
    inventory: { kind: 'exact', count: 21, files, links: [], directories: [], roots: ['E:/'], unknown: [] },
  }
  assert.equal(decide(bulk, resolveEffectiveConfig({}).policy).ruleId, 'data.delete.bulk')
  assert.equal(decide(bulk, normalizePolicy({})).kind, 'confirm')

  const dynamic = {
    ...CLEAN,
    operations: [{ action: 'delete', target: { kind: 'unknown', reason: 'variable operand', knownScope: [] }, recursive: 'unknown', preview: false }],
    inventory: { kind: 'lower-bound', count: 1, files: [], links: [], directories: [], roots: [], unknown: ['unobserved'] },
  }
  assert.equal(decide(dynamic, resolveEffectiveConfig({}).policy).kind, 'deny')
  assert.equal(decide(dynamic, resolveEffectiveConfig({}).policy).ruleId, 'data.delete.dynamic')
})

test('minimal 预设有意放宽可配置检测（已记录的风险，非强制规则）', () => {
  const files = Array.from({ length: 21 }, (_, index) => `E:/f${index}`)
  const bulk = {
    ...CLEAN,
    operations: [{ action: 'delete', target: { kind: 'exact', paths: files }, recursive: true, preview: false }],
    inventory: { kind: 'exact', count: 21, files, links: [], directories: [], roots: ['E:/'], unknown: [] },
  }
  assert.equal(decide(bulk, resolveEffectiveConfig({ preset: 'minimal' }).policy).kind, 'allow')
})

// ---------------------------------------------------------------------------
// 遗留配置迁移——等价性、保留、保护性处理
// ---------------------------------------------------------------------------

test('遗留默认配置迁移到 standard，生效策略逐字节一致', () => {
  const legacy = {}
  const result = migrateLegacyConfig(legacy)
  assert.equal(result.migrated, true)
  assert.equal(result.effective.preset, 'standard')
  assert.deepEqual(result.effective.policy, normalizePolicy(legacy))
  assert.deepEqual(result.effective.enabledRules, CONFIGURABLE_DETECTION_RULES)
  assert.deepEqual(result.effective.disabledRules, [])
  assert.deepEqual(result.diagnostics, [])
})

test('遗留自定义配置保留显式选择并产生相同风险结果', () => {
  const legacy = {
    sensitiveFiles: ['/home/fixture/protected.txt'],
    builtinSensitiveAsk: false,
    alwaysAsk: false,
    askTimeoutMs: 250,
    rules: {
      'data.delete.bulk': { enabled: false },
      'data.git.clean': { allowlist: ['/workspace/tmp'] },
      'credential.file.read': { enabled: false },
    },
  }
  const result = migrateLegacyConfig(legacy)
  assert.equal(result.migrated, true)
  // 生效策略恰好是 normalizePolicy(legacy)：升级不改变任何东西。
  assert.deepEqual(result.effective.policy, normalizePolicy(legacy))
  assert.equal(result.effective.policy.askTimeoutMs, 250)
  assert.deepEqual(result.effective.policy.sensitiveFiles, ['/home/fixture/protected.txt'])
  assert.equal(result.effective.policy.builtinSensitiveAsk, false)
  assert.equal(result.effective.policy.alwaysAsk, false)
  assert.equal(result.effective.disabledRules.includes('data.delete.bulk'), true)
  // 凭据覆盖无效（强制）；它不是实际禁用。
  assert.equal(result.effective.disabledRules.includes('credential.file.read'), false)
  assert.equal(result.effective.forcedRules.includes('credential.file.read'), true)

  // 迁移前后在代表性证据上得到相同判定结果。
  const evidences = [
    CLEAN,
    { ...CLEAN, protectedHits: [{ path: '/home/fixture/protected.txt', action: 'read-content' }] },
    {
      ...CLEAN,
      operations: [{ action: 'delete', target: { kind: 'exact', paths: ['E:/a'] }, recursive: false, preview: false }],
      inventory: { kind: 'exact', count: 1, files: ['E:/a'], links: [], directories: [], roots: [], unknown: [] },
    },
  ]
  for (const evidence of evidences) {
    assert.deepEqual(
      decide(evidence, result.effective.policy),
      decide(evidence, normalizePolicy(legacy)),
    )
  }
})

test('退役类别键被报告，绝不映射到强制保护', () => {
  const legacy = {
    destructive: { target: false, cli: false },
    unverifiable: false,
    rules: { 'data.delete.bulk': { enabled: false } },
  }
  const result = migrateLegacyConfig(legacy)
  assert.equal(result.migrated, true)
  const migrationCodes = result.diagnostics.map((issue) => issue.code)
  assert.ok(migrationCodes.includes('legacy-category-key-ignored'))
  // 解析器也会将其报告为未知配置键。
  assert.ok(result.effective.diagnostics.some((issue) => issue.code === 'unknown-config-key'))
  // 退役键无法移除强制保护。
  assert.deepEqual(result.effective.forcedRules, EXPECTED_FORCED)
  // 显式的当前键选择被保留。
  assert.equal(result.effective.disabledRules.includes('data.delete.bulk'), true)
})

test('已携带预设的配置被直接透传（不按遗留处理）', () => {
  for (const name of PRESET_NAMES) {
    const raw = { preset: name, rules: { 'data.git.restore': { enabled: false } } }
    const result = migrateLegacyConfig(raw)
    assert.equal(result.migrated, false)
    assert.deepEqual(result.effective, resolveEffectiveConfig(raw))
  }
})

test('迁移非对象返回保护性默认且不抛出', () => {
  for (const raw of [undefined, null, 42, 'nope', []]) {
    const result = migrateLegacyConfig(raw)
    assert.equal(result.migrated, false)
    assert.equal(result.effective.preset, 'standard')
    assert.deepEqual(result.effective.forcedRules, EXPECTED_FORCED)
  }
})
