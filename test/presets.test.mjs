// Unit tests for src/core/presets.ts — the pure configuration model for Issue #7
// stage 1 (protection presets + legacy migration). No runtime wiring is exercised
// here; every assertion is about the observable effective configuration (which rules
// are enabled/forced, which domain packs are active) or the pure decision outcome
// that the same effective policy produces.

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

// Minimal complete evidence (a fully analyzed call with no deletions and no risks).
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
// Rule partition and preset definitions
// ---------------------------------------------------------------------------

test('rule partition: forced safety, protected credentials and configurable detection are disjoint and complete', () => {
  assert.deepEqual(sorted(FORCED_SAFETY_RULES), sorted([...CATASTROPHIC_RULES, CHECK_FAILED_RULE]))
  assert.deepEqual(sorted(PROTECTED_CREDENTIAL_RULES), ['credential.file.mutate', 'credential.file.read', 'credential.inline'])

  // Configurable detection + protected credentials together are exactly the catalog.
  const union = sorted([...CONFIGURABLE_DETECTION_RULES, ...PROTECTED_CREDENTIAL_RULES])
  assert.deepEqual(union, sorted(CONFIGURABLE_RULES))

  // Forced safety ids are never in the configurable catalog (they cannot be overridden).
  for (const id of FORCED_SAFETY_RULES) assert.equal(CONFIGURABLE_RULES.has(id), false)
  // No id is both forced and detection-configurable.
  for (const id of FORCED_SAFETY_RULES) assert.equal(CONFIGURABLE_DETECTION_RULES.includes(id), false)
})

test('preset definitions never disable a forced or protected rule', () => {
  assert.deepEqual(PRESET_NAMES, ['minimal', 'standard', 'extended'])
  for (const name of PRESET_NAMES) {
    const preset = PRESETS[name]
    assert.equal(preset.name, name)
    for (const id of preset.disabledRules) {
      assert.equal(FORCED_SAFETY_RULES.includes(id), false, `${name} must not disable forced ${id}`)
      assert.equal(PROTECTED_CREDENTIAL_RULES.includes(id), false, `${name} must not disable protected ${id}`)
    }
  }
  // Only minimal removes configurable detection rules; standard/extended keep defaults.
  assert.deepEqual(sorted(PRESETS.minimal.disabledRules), sorted(CONFIGURABLE_DETECTION_RULES))
  assert.deepEqual(PRESETS.standard.disabledRules, [])
  assert.deepEqual(PRESETS.extended.disabledRules, [])
})

test('known domain packs mirror the native pilot registry (#6) — drift guard', () => {
  const registry = createPilotRegistry()
  const packIds = sorted(registry.list().map((pack) => pack.id))
  assert.deepEqual(packIds, sorted(KNOWN_DOMAIN_PACKS))
})

// ---------------------------------------------------------------------------
// Default / Standard preset — must equal today's default (no silent change)
// ---------------------------------------------------------------------------

test('standard preset (default) enables every configurable rule and keeps policy defaults from normalizePolicy', () => {
  const effective = resolveEffectiveConfig({})
  assert.equal(effective.preset, 'standard')
  assert.deepEqual(effective.disabledRules, [])
  assert.deepEqual(effective.enabledRules, CONFIGURABLE_DETECTION_RULES)
  assert.deepEqual(effective.domainPacks, [])
  assert.deepEqual(effective.forcedRules, EXPECTED_FORCED)
  // Single authoritative default source: the resolved policy equals normalizePolicy({}).
  assert.deepEqual(effective.policy, normalizePolicy({}))
  assert.deepEqual(effective.diagnostics, [])
})

test('explicit standard preset resolves identically to the default', () => {
  const a = resolveEffectiveConfig({})
  const b = resolveEffectiveConfig({ preset: 'standard' })
  assert.deepEqual(b.enabledRules, a.enabledRules)
  assert.deepEqual(b.disabledRules, a.disabledRules)
  assert.deepEqual(b.forcedRules, a.forcedRules)
  assert.deepEqual(b.domainPacks, a.domainPacks)
  assert.deepEqual(b.policy, a.policy)
})

// ---------------------------------------------------------------------------
// Minimal / Extended presets and the additive relationship
// ---------------------------------------------------------------------------

test('minimal preset disables optional detection but keeps every forced protection', () => {
  const effective = resolveEffectiveConfig({ preset: 'minimal' })
  assert.equal(effective.preset, 'minimal')
  assert.deepEqual(effective.enabledRules, [])
  assert.deepEqual(effective.disabledRules, CONFIGURABLE_DETECTION_RULES)
  assert.deepEqual(effective.domainPacks, [])
  assert.deepEqual(effective.forcedRules, EXPECTED_FORCED)
  // Policy scalars keep their protective defaults.
  assert.equal(effective.policy.builtinSensitiveAsk, true)
  assert.equal(effective.policy.alwaysAsk, true)
  assert.equal(effective.policy.askTimeoutMs, 120000)
  assert.equal(effective.policy.tightenOnly, true)
})

test('extended preset enables all detection plus every optional domain pack', () => {
  const effective = resolveEffectiveConfig({ preset: 'extended' })
  assert.equal(effective.preset, 'extended')
  assert.deepEqual(effective.enabledRules, CONFIGURABLE_DETECTION_RULES)
  assert.deepEqual(effective.disabledRules, [])
  assert.deepEqual(effective.domainPacks, sorted(KNOWN_DOMAIN_PACKS))
  assert.deepEqual(effective.forcedRules, EXPECTED_FORCED)
})

test('the forced rule set is identical across every preset (additive tiers never weaken it)', () => {
  const forced = PRESET_NAMES.map((name) => resolveEffectiveConfig({ preset: name }).forcedRules)
  assert.deepEqual(forced[0], EXPECTED_FORCED)
  assert.deepEqual(forced[1], EXPECTED_FORCED)
  assert.deepEqual(forced[2], EXPECTED_FORCED)
})

// ---------------------------------------------------------------------------
// User overrides layered on a preset
// ---------------------------------------------------------------------------

test('a user override re-enables a rule that minimal disabled', () => {
  const effective = resolveEffectiveConfig({
    preset: 'minimal',
    rules: { 'data.delete.bulk': { enabled: true } },
  })
  assert.equal(effective.enabledRules.includes('data.delete.bulk'), true)
  assert.equal(effective.disabledRules.includes('data.delete.bulk'), false)
  // Still off unless re-enabled.
  assert.equal(effective.disabledRules.includes('data.delete.dynamic'), true)
})

test('a user override disables a rule that standard enabled', () => {
  const effective = resolveEffectiveConfig({ rules: { 'data.git.clean': { enabled: false } } })
  assert.equal(effective.disabledRules.includes('data.git.clean'), true)
  assert.equal(effective.enabledRules.includes('data.git.clean'), false)
})

test('allowlists and duplicate allowlist entries are preserved and de-duplicated', () => {
  const effective = resolveEffectiveConfig({
    rules: { 'data.delete.bulk': { allowlist: ['/a/b', '/a/b', '/a/c'] } },
  })
  assert.deepEqual(effective.policy.rules['data.delete.bulk'].allowlist, ['/a/b', '/a/c'])
})

test('an override cannot disable a non-configurable forced rule and is reported', () => {
  const effective = resolveEffectiveConfig({
    rules: { 'catastrophic.root': { enabled: false }, 'execution.check-failed': { enabled: false } },
  })
  assert.equal(effective.forcedRules.includes('catastrophic.root'), true)
  assert.equal(effective.forcedRules.includes('execution.check-failed'), true)
  assert.equal(effective.disabledRules.includes('catastrophic.root'), false)
  assert.ok(codes(effective).includes('rule-override-not-configurable'))
  // The attempted overrides never reach policy.rules.
  assert.equal(Object.hasOwn(effective.policy.rules, 'catastrophic.root'), false)
  assert.equal(Object.hasOwn(effective.policy.rules, 'execution.check-failed'), false)
})

test('a protected credential rule disabled in config stays forced (tightenOnly lock)', () => {
  const effective = resolveEffectiveConfig({
    preset: 'minimal',
    rules: { 'credential.file.read': { enabled: false }, 'credential.inline': { enabled: false } },
  })
  // Accepted into policy.rules by the config contract...
  assert.equal(effective.policy.rules['credential.file.read'].enabled, false)
  // ...but still reported as forced and never as effectively disabled.
  assert.equal(effective.forcedRules.includes('credential.file.read'), true)
  assert.equal(effective.forcedRules.includes('credential.inline'), true)
  assert.equal(effective.disabledRules.includes('credential.file.read'), false)
})

// ---------------------------------------------------------------------------
// Invalid values, unknown keys, duplicates — protective handling, never throws
// ---------------------------------------------------------------------------

test('an unknown preset name falls back to standard with a diagnostic', () => {
  const effective = resolveEffectiveConfig({ preset: 'bogus' })
  assert.equal(effective.preset, 'standard')
  assert.deepEqual(effective.enabledRules, CONFIGURABLE_DETECTION_RULES)
  assert.ok(codes(effective).includes('preset-unknown'))
})

test('domain pack selection drops unknown entries, de-duplicates, and reports malformed lists', () => {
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

test('unknown top-level keys are reported without echoing values', () => {
  const effective = resolveEffectiveConfig({ foo: 'do-not-log-me' })
  const issue = effective.diagnostics.find((entry) => entry.code === 'unknown-config-key')
  assert.ok(issue)
  assert.equal(issue.detail, 'foo')
  assert.equal(JSON.stringify(effective.diagnostics).includes('do-not-log-me'), false)
})

test('invalid policy values are reported by normalizePolicy and skipped protectively', () => {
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
  // Protective defaults survive.
  assert.equal(effective.policy.askTimeoutMs, 120000)
  assert.deepEqual(effective.policy.sensitiveFiles, [])
})

test('a non-object rules field is reported and does not weaken the preset floor', () => {
  const effective = resolveEffectiveConfig({ preset: 'minimal', rules: 'oops' })
  assert.ok(codes(effective).includes('rules-not-object'))
  // The minimal preset's disabled set still applies (protection defaults are kept).
  assert.deepEqual(effective.disabledRules, CONFIGURABLE_DETECTION_RULES)
})

test('a hostile __proto__ rule id is reported as unknown, never applied', () => {
  const hostile = JSON.parse('{"rules":{"__proto__":{"enabled":false}}}')
  const effective = resolveEffectiveConfig(hostile)
  assert.ok(codes(effective).includes('rule-override-unknown-id'))
  assert.equal(Object.hasOwn(effective.policy.rules, '__proto__'), false)
})

test('resolveEffectiveConfig never throws on garbage input and degrades protectively', () => {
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

test('feeding an effective policy back in is idempotent (single authoritative defaults)', () => {
  const first = resolveEffectiveConfig({ preset: 'minimal' })
  const second = resolveEffectiveConfig(first.policy)
  assert.deepEqual(second.policy, first.policy)
})

test('no second default source: preset selection never changes policy scalars without an override', () => {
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
// Forced protection cannot be weakened — proven through the real decision engine
// ---------------------------------------------------------------------------

test('minimal preset + an attempted override still denies a catastrophic identity', () => {
  const policy = resolveEffectiveConfig({
    preset: 'minimal',
    rules: { 'catastrophic.root': { enabled: false } },
  }).policy
  const decision = decide({ ...CLEAN, identities: [{ ruleId: 'catastrophic.root', path: 'C:/', action: 'delete' }] }, policy)
  assert.equal(decision.kind, 'deny')
  assert.equal(decision.ruleId, 'catastrophic.root')
})

test('minimal preset + a disabled protected-credential override still confirms the read', () => {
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

test('minimal preset + a disabled credential.inline override still denies an inline secret', () => {
  const policy = resolveEffectiveConfig({
    preset: 'minimal',
    rules: { 'credential.inline': { enabled: false } },
  }).policy
  const decision = decide({ ...CLEAN, inlineCredential: true }, policy)
  assert.equal(decision.kind, 'deny')
  assert.equal(decision.ruleId, 'credential.inline')
})

test('standard/default behavior is unchanged: bulk-delete and dynamic-delete still confirm/deny', () => {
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

test('minimal preset deliberately relaxes configurable detection (documented risk, not a forced rule)', () => {
  const files = Array.from({ length: 21 }, (_, index) => `E:/f${index}`)
  const bulk = {
    ...CLEAN,
    operations: [{ action: 'delete', target: { kind: 'exact', paths: files }, recursive: true, preview: false }],
    inventory: { kind: 'exact', count: 21, files, links: [], directories: [], roots: ['E:/'], unknown: [] },
  }
  assert.equal(decide(bulk, resolveEffectiveConfig({ preset: 'minimal' }).policy).kind, 'allow')
})

// ---------------------------------------------------------------------------
// Legacy configuration migration — equivalence, preservation, protective handling
// ---------------------------------------------------------------------------

test('legacy default config migrates to standard with a byte-identical effective policy', () => {
  const legacy = {}
  const result = migrateLegacyConfig(legacy)
  assert.equal(result.migrated, true)
  assert.equal(result.effective.preset, 'standard')
  assert.deepEqual(result.effective.policy, normalizePolicy(legacy))
  assert.deepEqual(result.effective.enabledRules, CONFIGURABLE_DETECTION_RULES)
  assert.deepEqual(result.effective.disabledRules, [])
  assert.deepEqual(result.diagnostics, [])
})

test('legacy custom config preserves explicit choices and produces the same risk result', () => {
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
  // Effective policy is exactly normalizePolicy(legacy): the upgrade changes nothing.
  assert.deepEqual(result.effective.policy, normalizePolicy(legacy))
  assert.equal(result.effective.policy.askTimeoutMs, 250)
  assert.deepEqual(result.effective.policy.sensitiveFiles, ['/home/fixture/protected.txt'])
  assert.equal(result.effective.policy.builtinSensitiveAsk, false)
  assert.equal(result.effective.policy.alwaysAsk, false)
  assert.equal(result.effective.disabledRules.includes('data.delete.bulk'), true)
  // Credential override has no effect (forced); it is not an effective disable.
  assert.equal(result.effective.disabledRules.includes('credential.file.read'), false)
  assert.equal(result.effective.forcedRules.includes('credential.file.read'), true)

  // Same decision outcome on representative evidence, before and after migration.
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

test('retired category keys are reported and never mapped onto forced protections', () => {
  const legacy = {
    destructive: { target: false, cli: false },
    unverifiable: false,
    rules: { 'data.delete.bulk': { enabled: false } },
  }
  const result = migrateLegacyConfig(legacy)
  assert.equal(result.migrated, true)
  const migrationCodes = result.diagnostics.map((issue) => issue.code)
  assert.ok(migrationCodes.includes('legacy-category-key-ignored'))
  // The resolver also reports them as unknown config keys.
  assert.ok(result.effective.diagnostics.some((issue) => issue.code === 'unknown-config-key'))
  // Retired keys cannot remove a forced protection.
  assert.deepEqual(result.effective.forcedRules, EXPECTED_FORCED)
  // The explicit current-key choice is preserved.
  assert.equal(result.effective.disabledRules.includes('data.delete.bulk'), true)
})

test('a config that already carries a preset is passed through (not treated as legacy)', () => {
  for (const name of PRESET_NAMES) {
    const raw = { preset: name, rules: { 'data.git.restore': { enabled: false } } }
    const result = migrateLegacyConfig(raw)
    assert.equal(result.migrated, false)
    assert.deepEqual(result.effective, resolveEffectiveConfig(raw))
  }
})

test('migrating a non-object returns the protective default without throwing', () => {
  for (const raw of [undefined, null, 42, 'nope', []]) {
    const result = migrateLegacyConfig(raw)
    assert.equal(result.migrated, false)
    assert.equal(result.effective.preset, 'standard')
    assert.deepEqual(result.effective.forcedRules, EXPECTED_FORCED)
  }
})
