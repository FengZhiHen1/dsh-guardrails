// presets — pure configuration resolution for the protection preset model
// (Issue #7 stage 1). This module contains NO runtime wiring and NO side effects:
// it turns a raw profile config object into one effective configuration snapshot,
// and it migrates the pre-preset ("legacy") flat config into that model.
//
// Design contract (docs/technical-details/规则包配置设计.md):
//   A preset is only a named RULE-ENABLEMENT COMBINATION over stable rule ids and
//   optional domain packs. It adds no second engine and defines no second default:
//   every policy default and every validation rule is delegated to
//   `normalizePolicy` in ./decision.js, the single authoritative source. A preset
//   can therefore never invent a value that normalizePolicy did not already own.
//
// Three protection classes (Issue #7):
//   1. 强制安全机制 — catastrophic.* denies, execution.check-failed, and the
//      protected credential items (credential.* locked by tightenOnly). No preset
//      and no user override may disable, allowlist away, or relax these. They are
//      reported in `forcedRules` regardless of what a preset or override asks for;
//      the decision engine enforces the same lock (waiveHit refuses to waive them).
//   2. 可配置策略 — the remaining configurable rule switches (data.* detection and
//      the execution.unverified-effect/dynamic-command rules) plus the top-level
//      policy fields. A preset chooses a combination; user `rules` overrides refine
//      it. These can be turned off, but only within the existing config contract.
//   3. 可选领域识别 — optional domain-recognition packs (native.terraform,
//      native.pulumi today). Selecting a preset picks which packs are active;
//      disabling one never disables another rule or any forced protection.
//
// Boundary: pure functions only. Imports are limited to the sibling core module
// ./decision.js (the single authoritative policy/default source) and node builtins.

import {
  CATASTROPHIC_RULES,
  CHECK_FAILED_RULE,
  CONFIGURABLE_RULES,
  SELFPROTECT_RULES,
  normalizePolicy,
  type ConfigIssue,
  type Policy,
} from './decision.js'

// ---------------------------------------------------------------------------
// Public types
// ---------------------------------------------------------------------------

/** The three shipped presets. Names are product-adjustable; the semantics below
 * (additive: minimal ⊂ standard ⊂ extended) are the contract. */
export type PresetName = 'minimal' | 'standard' | 'extended'

/** Ordered preset names, for stable iteration and validation. */
export const PRESET_NAMES: readonly PresetName[] = ['minimal', 'standard', 'extended']

/** Optional domain-recognition packs a preset may select. These mirror the stable
 * pack ids of the native rule registry (Issue #6 pilot). The value is duplicated
 * here because src/core/ must not import src/adapter/ (layering); a test asserts the
 * two lists stay in sync, and cross-module convergence is a tracked follow-up. */
export const KNOWN_DOMAIN_PACKS: readonly string[] = ['native.terraform', 'native.pulumi']

/** One preset: a named rule-enablement combination. `disabledRules` lists the
 * configurable detection rule ids this preset turns off; empty means "keep every
 * configurable rule at its default (enabled)". It can never reference a forced id —
 * construction asserts this, and resolveEffectiveConfig ignores any such entry. */
export interface PresetDefinition {
  readonly name: PresetName
  readonly description: string
  readonly disabledRules: readonly string[]
  readonly domainPacks: readonly string[]
}

/** One resolved configuration problem, matching normalizePolicy's stable codes. */
export type EffectiveDiagnostic = ConfigIssue

/** The single effective configuration snapshot a caller can consume or display. */
export interface EffectiveConfig {
  /** The preset that produced this snapshot. */
  readonly preset: PresetName
  /** The normalized policy snapshot (single authoritative defaults + validation). */
  readonly policy: Policy
  /** Configurable detection rules effectively ON (sorted, deterministic). */
  readonly enabledRules: readonly string[]
  /** Configurable detection rules effectively OFF (sorted, deterministic). */
  readonly disabledRules: readonly string[]
  /** Forced safety rules always enforced, regardless of preset/override (sorted). */
  readonly forcedRules: readonly string[]
  /** Optional domain-recognition packs effectively ON (sorted, de-duplicated). */
  readonly domainPacks: readonly string[]
  /** Preset-level diagnostics merged with the policy's own configIssues. */
  readonly diagnostics: readonly EffectiveDiagnostic[]
}

/** Result of migrating a possibly-legacy config into the preset model. */
export interface MigrationResult {
  readonly effective: EffectiveConfig
  /** True when the raw config was the legacy (pre-preset) flat shape. */
  readonly migrated: boolean
  /** Migration-only diagnostics (for example retired category keys). */
  readonly diagnostics: readonly EffectiveDiagnostic[]
}

// ---------------------------------------------------------------------------
// Rule partition — derived from the authoritative catalog in decision.js
// ---------------------------------------------------------------------------

/** Protected credential items. They are in CONFIGURABLE_RULES (so the config
 * contract still accepts their entries) but tightenOnly refuses to waive any
 * `credential.*` hit, so they are effectively forced. Kept explicit so the
 * invariant is inspectable and testable. */
export const PROTECTED_CREDENTIAL_RULES: readonly string[] = [
  'credential.file.read',
  'credential.file.mutate',
  'credential.inline',
]

/** Non-configurable forced safety rules: catastrophic identity + closed check
 * failures. They never appear in `policy.rules` (normalizePolicy rejects them). */
export const FORCED_SAFETY_RULES: readonly string[] = [...CATASTROPHIC_RULES, CHECK_FAILED_RULE].sort()

/** Non-configurable self-protection rules (Issue #9). They gate the `plugin_manager`
 * tool surface (weakening / disabling / removing / replacing dsh-guardrails) and are
 * enforced independently of the preset/override model. They are part of the forced
 * protection surface: no preset, `rules.<id>`, `allowOnce` override or
 * `tightenOnly=false` can relax them, and a third-party rule pack cannot exempt them.
 * Kept separate from `forcedRules` (the preset-facing detection list) so the
 * effective-config display contract for existing behavior is unchanged. */
export const SELFPROTECT_FORCED_RULES: readonly string[] = [...SELFPROTECT_RULES].sort()

/** Configurable rules that a preset/override may actually switch: every
 * CONFIGURABLE_RULES id that is not a locked credential item. */
export const CONFIGURABLE_DETECTION_RULES: readonly string[] = [...CONFIGURABLE_RULES]
  .filter((id) => !PROTECTED_CREDENTIAL_RULES.includes(id))
  .sort()

// ---------------------------------------------------------------------------
// Preset definitions
// ---------------------------------------------------------------------------

/** Minimal: forced safety only. Every optional configurable detection rule is off
 * and no domain pack is active, so only catastrophic blocks, check-failure denies,
 * and protected-credential confirmations/denials remain. This is a low-friction,
 * opt-in tier; the design doc records its residual risk explicitly. */
const MINIMAL: PresetDefinition = {
  name: 'minimal',
  description:
    'Forced safety only: catastrophic identity, closed check failures and protected credential items stay on; optional detection rules and domain packs are off.',
  disabledRules: CONFIGURABLE_DETECTION_RULES,
  domainPacks: [],
}

/** Standard: the current production default. Every configurable rule keeps its
 * default (enabled) state and no optional domain pack is active, so this preset
 * resolves to exactly `normalizePolicy(<user overrides>)`. */
const STANDARD: PresetDefinition = {
  name: 'standard',
  description: 'Current default: every configurable rule enabled; no optional domain pack.',
  disabledRules: [],
  domainPacks: [],
}

/** Extended: Standard plus every optional domain-recognition pack. */
const EXTENDED: PresetDefinition = {
  name: 'extended',
  description: 'Standard plus optional domain-recognition packs (Terraform, Pulumi).',
  disabledRules: [],
  domainPacks: [...KNOWN_DOMAIN_PACKS],
}

export const PRESETS: Readonly<Record<PresetName, PresetDefinition>> = {
  minimal: MINIMAL,
  standard: STANDARD,
  extended: EXTENDED,
}

// Construction guard: a preset must never encode a forced id as disabled (defence
// in depth — resolveEffectiveConfig also filters). Fail loudly at module load so a
// future edit cannot silently weaken a forced protection.
for (const preset of PRESET_NAMES.map((name) => PRESETS[name])) {
  for (const id of preset.disabledRules) {
    if (
      FORCED_SAFETY_RULES.includes(id) ||
      PROTECTED_CREDENTIAL_RULES.includes(id) ||
      SELFPROTECT_FORCED_RULES.includes(id)
    ) {
      throw new Error(`preset ${preset.name} must not disable forced rule ${id}`)
    }
  }
}

// ---------------------------------------------------------------------------
// Small pure helpers
// ---------------------------------------------------------------------------

const DETAIL_MAX = 64
const POLICY_PASSTHROUGH_KEYS = [
  'sensitiveFiles',
  'builtinSensitiveAsk',
  'alwaysAsk',
  'askTimeoutMs',
  'allowOnce',
  'tightenOnly',
] as const

/** Keys a normalized policy snapshot carries that are not raw config input. They are
 * recognized but ignored (the diagnostics are recomputed), so feeding an effective
 * policy back in stays idempotent instead of reporting a spurious unknown key. */
const IGNORED_KEYS = ['configIssues'] as const

const RETIRED_CATEGORY_KEYS = ['env', 'git', 'credentials', 'system', 'destructive', 'unverifiable'] as const

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value)
}

function clampDetail(value: unknown): string {
  const text = typeof value === 'string' ? value : String(value ?? '')
  return text.length > DETAIL_MAX ? `${text.slice(0, DETAIL_MAX)}…` : text
}

/** Merge two diagnostic lists, summing counts per (code, detail) key. Stable codes
 * only; raw config values never appear except as a capped identifier in `detail`. */
function mergeDiagnostics(a: readonly ConfigIssue[], b: readonly ConfigIssue[]): ConfigIssue[] {
  const map = new Map<string, ConfigIssue>()
  for (const issue of [...a, ...b]) {
    const key = `${issue.code}|${issue.detail ?? ''}`
    const existing = map.get(key)
    if (existing) existing.count += issue.count
    else
      map.set(key, {
        code: issue.code,
        ...(issue.detail === undefined ? {} : { detail: issue.detail }),
        count: issue.count,
      })
  }
  return [...map.values()]
}

function isPresetName(value: unknown): value is PresetName {
  return typeof value === 'string' && (PRESET_NAMES as readonly string[]).includes(value)
}

// ---------------------------------------------------------------------------
// resolveEffectiveConfig — preset + user overrides → effective configuration
// ---------------------------------------------------------------------------

/**
 * Resolve one raw profile config into the single effective configuration snapshot.
 * Accepted input (all fields optional):
 *   - preset:        'minimal' | 'standard' | 'extended' (default 'standard')
 *   - domainPacks:   string[] of optional domain-recognition pack ids (overrides the
 *                    preset's default set; unknown ids are dropped with a diagnostic)
 *   - rules:         Record<ruleId, { enabled?: boolean; allowlist?: string[] }>
 *                    user overrides layered ON TOP of the preset combination
 *   - sensitiveFiles, builtinSensitiveAsk, alwaysAsk, askTimeoutMs, allowOnce,
 *     tightenOnly: passed through unchanged to normalizePolicy.
 *
 * Unknown top-level keys, unknown/duplicate domain packs, an unknown preset name, and
 * every policy-level invalid value are reported in `diagnostics` (protectively
 * skipped) — never thrown. Defaults and validation live only in normalizePolicy, so
 * there is a single authoritative default source. Idempotent on its own output when
 * the output policy is fed back as a config (normalizePolicy is idempotent).
 */
export function resolveEffectiveConfig(raw: unknown): EffectiveConfig {
  const diagnostics: ConfigIssue[] = []
  const source = isPlainObject(raw) ? raw : {}
  if (raw !== undefined && raw !== null && !isPlainObject(raw)) {
    // normalizePolicy owns the canonical `config-not-object` code; report it once.
    diagnostics.push({ code: 'config-not-object', count: 1 })
  }

  // Preset selection (unknown name keeps the protective default: standard).
  let preset: PresetName = 'standard'
  if (source.preset !== undefined) {
    if (isPresetName(source.preset)) preset = source.preset
    else diagnostics.push({ code: 'preset-unknown', count: 1, detail: clampDetail(source.preset) })
  }
  const presetDef = PRESETS[preset]

  // Domain pack selection (unknown/non-string/duplicate entries are handled safely).
  let domainPacks: string[] = [...presetDef.domainPacks]
  if (source.domainPacks !== undefined) {
    if (!Array.isArray(source.domainPacks)) {
      diagnostics.push({ code: 'domain-packs-not-array', count: 1 })
    } else {
      const selected: string[] = []
      let dropped = 0
      for (const item of source.domainPacks) {
        if (typeof item !== 'string' || item.trim() === '') {
          dropped += 1
          continue
        }
        if (!KNOWN_DOMAIN_PACKS.includes(item)) {
          diagnostics.push({ code: 'domain-pack-unknown', count: 1, detail: clampDetail(item) })
          continue
        }
        if (!selected.includes(item)) selected.push(item)
      }
      if (dropped > 0) diagnostics.push({ code: 'domain-packs-dropped', count: dropped })
      domainPacks = selected
    }
  }

  // Compose the policy-level config: pass through known scalar fields, then merge the
  // preset's rule combination with the user's `rules` overrides (user wins per id).
  const composed: Record<string, unknown> = {}
  for (const key of POLICY_PASSTHROUGH_KEYS) {
    if (Object.hasOwn(source, key)) composed[key] = source[key]
  }
  // A Map + Object.fromEntries keeps a hostile `__proto__` key an ordinary own
  // property, so normalizePolicy can report it instead of it vanishing.
  const mergedRules = new Map<string, unknown>()
  for (const id of presetDef.disabledRules) mergedRules.set(id, { enabled: false })
  if (source.rules !== undefined) {
    if (isPlainObject(source.rules)) {
      for (const [id, value] of Object.entries(source.rules)) mergedRules.set(id, value)
    } else {
      // Report here; the preset defaults still apply so protection is not weakened.
      diagnostics.push({ code: 'rules-not-object', count: 1 })
    }
  }
  if (mergedRules.size > 0) composed.rules = Object.fromEntries(mergedRules)

  // Unknown top-level keys (protectively skipped + reported). `preset`, `domainPacks`
  // and `rules` are handled above; IGNORED_KEYS belong to a policy snapshot.
  for (const key of Object.keys(source)) {
    if (key === 'preset' || key === 'domainPacks' || key === 'rules') continue
    if ((IGNORED_KEYS as readonly string[]).includes(key)) continue
    if (!(POLICY_PASSTHROUGH_KEYS as readonly string[]).includes(key)) {
      diagnostics.push({ code: 'unknown-config-key', count: 1, detail: clampDetail(key) })
    }
  }

  // Single authoritative validation + defaults.
  const policy = normalizePolicy(composed)

  const enabledRules: string[] = []
  const disabledRules: string[] = []
  for (const id of CONFIGURABLE_DETECTION_RULES) {
    if (policy.rules[id]?.enabled === false) disabledRules.push(id)
    else enabledRules.push(id)
  }

  // Forced rules are emitted from the authoritative sets, never from the input, so an
  // override that tries to disable them cannot remove them from this list.
  const forcedRules = [...FORCED_SAFETY_RULES]
  if (policy.tightenOnly) forcedRules.push(...PROTECTED_CREDENTIAL_RULES)
  forcedRules.sort()

  return {
    preset,
    policy,
    enabledRules,
    disabledRules,
    forcedRules,
    domainPacks: [...domainPacks].sort(),
    diagnostics: mergeDiagnostics(diagnostics, policy.configIssues),
  }
}

// ---------------------------------------------------------------------------
// migrateLegacyConfig — pre-preset flat config → effective configuration
// ---------------------------------------------------------------------------

/**
 * Migrate a config that predates the preset model into {@link resolveEffectiveConfig}.
 *
 * Legacy = a flat config object with no `preset` field (today's shipped shape). The
 * migration adds the `standard` preset and preserves every explicit choice exactly:
 * `rules` overrides, `sensitiveFiles`, `builtinSensitiveAsk`, `alwaysAsk`,
 * `askTimeoutMs`, `tightenOnly`, and `allowOnce` are unchanged. Because `standard`
 * encodes no rule overrides, `migrateLegacyConfig(L).effective.policy` is deep-equal
 * to `normalizePolicy(L)` — the upgrade cannot silently change a user's risk result.
 *
 * Pre-DSR-015 category keys (`env`, `git`, `credentials`, `system`, `destructive`,
 * `unverifiable`) are retired from the config contract. They are reported (never
 * silently honoured) and skipped, so the protective defaults stay on: this can only
 * tighten protection, never weaken it. Retired keys are never mapped onto forced
 * protections.
 *
 * A config that already carries `preset` is treated as the new shape and only
 * resolved (migrated=false).
 */
export function migrateLegacyConfig(raw: unknown): MigrationResult {
  const diagnostics: ConfigIssue[] = []
  if (!isPlainObject(raw) || Object.hasOwn(raw, 'preset')) {
    // Not a legacy object: nothing to migrate. resolveEffectiveConfig reports any
    // non-object input itself.
    return { effective: resolveEffectiveConfig(raw), migrated: false, diagnostics }
  }

  for (const key of RETIRED_CATEGORY_KEYS) {
    if (Object.hasOwn(raw, key)) {
      diagnostics.push({ code: 'legacy-category-key-ignored', count: 1, detail: key })
    }
  }

  const upgraded: Record<string, unknown> = { ...raw, preset: 'standard' }
  return { effective: resolveEffectiveConfig(upgraded), migrated: true, diagnostics }
}
