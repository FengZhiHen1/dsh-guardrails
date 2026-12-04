// Wiring tests for Issue #7 stage 2: the protection preset + domain-pack model is
// spliced into the Host `Config` schema and the gate's live policy read. Every test
// asserts an OBSERVABLE outcome (bound config shape, effective policy, or the pure
// decision the effective policy produces) — never an implementation detail. The
// hard gate is "default config (standard, {}) behaves exactly like before": the
// effective policy and representative decisions equal `normalizePolicy` on the same
// scalars.

import assert from 'node:assert/strict'
import test from 'node:test'

import { Config, resolveProfileConfig } from '../dist/src/adapter/host.js'
import { decide, normalizePolicy } from '../dist/src/core/decision.js'
import { resolveEffectiveConfig, KNOWN_DOMAIN_PACKS } from '../dist/src/core/presets.js'

/** Unwrap a bound schemastery config object (volatile fields expose `.get()`). */
const valueOf = (bound) => Object.fromEntries(Object.entries(bound).map(([key, value]) => [
  key, value && typeof value.get === 'function' ? value.get() : value]))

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

const sorted = (list) => [...list].sort()

// ---------------------------------------------------------------------------
// Config schema: new fields, defaults, and protective rejection of invalid values
// ---------------------------------------------------------------------------

test('Config declares preset and domainPacks with protective defaults', () => {
  const values = valueOf(Config({}))
  assert.equal(values.preset, 'standard')
  assert.deepEqual(values.domainPacks, {})
  // Every legacy field is retained unchanged.
  assert.deepEqual(values.sensitiveFiles, [])
  assert.equal(values.builtinSensitiveAsk, true)
  assert.equal(values.alwaysAsk, true)
  assert.equal(values.askTimeoutMs, 120000)
  assert.deepEqual(values.rules, {})
  assert.equal(values.tightenOnly, true)
  // Every field is a volatile getter, matching the existing schema style.
  for (const value of Object.values(Config({}))) assert.equal(typeof value.get, 'function')
})

test('Config accepts each shipped preset and rejects an invalid one protectively', () => {
  for (const preset of ['minimal', 'standard', 'extended']) {
    assert.equal(valueOf(Config({ preset })).preset, preset, preset)
  }
  // Loose validation never honours a bogus enum: it falls back to the safe default.
  assert.equal(valueOf(Config({ preset: 'bogus' })).preset, 'standard')
  // An invalid per-pack toggle is dropped and never reaches the effective selector.
  assert.deepEqual(valueOf(Config({ domainPacks: { 'native.terraform': 'yes' } })).domainPacks, {})
  assert.deepEqual(valueOf(Config({ domainPacks: { 'native.terraform': true } })).domainPacks, { 'native.terraform': true })
})

test('the pure resolver keeps reporting an unknown preset while defaulting to standard', () => {
  const effective = resolveProfileConfig({ preset: 'bogus' })
  assert.equal(effective.preset, 'standard')
  assert.ok(effective.diagnostics.some((issue) => issue.code === 'preset-unknown'))
})

// ---------------------------------------------------------------------------
// Default equivalence: default config → policy identical to the pre-wiring policy
// ---------------------------------------------------------------------------

test('the default Config resolves to exactly normalizePolicy on the same scalars', () => {
  const effective = resolveProfileConfig(Config({}))
  assert.equal(effective.preset, 'standard')
  assert.deepEqual(effective.policy, normalizePolicy({}))
  // Also equal to the pure default resolver: the wiring invents no second default.
  assert.deepEqual(effective.policy, resolveEffectiveConfig({}).policy)
})

test('explicit legacy choices survive the wiring exactly as normalizePolicy sees them', () => {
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
// Representative end-to-end decisions: default (Standard) equals baseline
// ---------------------------------------------------------------------------

test('Standard/default decisions equal the pre-wiring baseline on representative evidence', () => {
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
// Minimal / Extended / domainPacks take effect; forced protection never weakens
// ---------------------------------------------------------------------------

const bulkEvidence = (() => {
  const files = Array.from({ length: 21 }, (_, index) => `E:/f${index}`)
  return {
    ...CLEAN,
    operations: [{ action: 'delete', target: { kind: 'exact', paths: files }, recursive: true, preview: false }],
    inventory: { kind: 'exact', count: 21, files, links: [], directories: [], roots: ['E:/'], unknown: [] },
  }
})()

test('Minimal disables optional detection but keeps every forced protection (end to end)', () => {
  const policy = resolveProfileConfig(Config({ preset: 'minimal' })).policy
  // Optional bulk-delete detection is off under Minimal.
  assert.equal(decide(bulkEvidence, policy).kind, 'allow')
  // Forced catastrophic identity still denies.
  const catastrophic = decide({ ...CLEAN, identities: [{ ruleId: 'catastrophic.root', path: 'C:/', action: 'delete' }] }, policy)
  assert.equal(catastrophic.kind, 'deny')
  assert.equal(catastrophic.ruleId, 'catastrophic.root')
  // Protected credential read still confirms.
  assert.equal(decide({ ...CLEAN, protectedHits: [{ path: '/home/u/.ssh/id_rsa', action: 'read-content' }] }, policy).kind, 'confirm')
  // Inline credential still denies.
  assert.equal(decide({ ...CLEAN, inlineCredential: true }, policy).kind, 'deny')
})

test('a forced-protection override cannot weaken Minimal through the gate', () => {
  const policy = resolveProfileConfig({
    preset: 'minimal',
    rules: { 'catastrophic.root': { enabled: false }, 'credential.file.read': { enabled: false } },
  }).policy
  assert.equal(decide({ ...CLEAN, identities: [{ ruleId: 'catastrophic.root', path: 'C:/', action: 'delete' }] }, policy).kind, 'deny')
  assert.equal(decide({ ...CLEAN, protectedHits: [{ path: '/home/u/.ssh/id_rsa', action: 'read-content' }] }, policy).kind, 'confirm')
})

test('Extended enables every optional domain pack; a per-pack toggle refines it', () => {
  // Extended default through the Config schema (empty toggle map) enables all packs.
  assert.deepEqual(resolveProfileConfig(Config({ preset: 'extended' })).domainPacks, sorted(KNOWN_DOMAIN_PACKS))
  // An explicit false toggle removes one pack while the preset default keeps the rest.
  assert.deepEqual(
    resolveProfileConfig(Config({ preset: 'extended', domainPacks: { 'native.pulumi': false } })).domainPacks,
    ['native.terraform'],
  )
  // A Standard preset plus an explicit true toggle enables just that pack.
  assert.deepEqual(
    resolveProfileConfig(Config({ preset: 'standard', domainPacks: { 'native.terraform': true } })).domainPacks,
    ['native.terraform'],
  )
  // Standard/default keeps no optional pack.
  assert.deepEqual(resolveProfileConfig(Config({})).domainPacks, [])
})

test('the forced rule set is identical across every preset reached through the gate', () => {
  const forced = ['minimal', 'standard', 'extended'].map((preset) => resolveProfileConfig(Config({ preset })).forcedRules)
  for (const list of forced) assert.deepEqual(list, forced[1])
  assert.ok(forced[1].includes('catastrophic.root'))
  assert.ok(forced[1].includes('execution.check-failed'))
  assert.ok(forced[1].includes('credential.file.read'))
})
