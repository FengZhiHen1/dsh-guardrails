// selfprotect — classify one `plugin_manager` tool call that would weaken, disable,
// remove or replace dsh-guardrails itself (Issue #9 stage B: minimal self-protection).
//
// Scope is deliberately narrow and pure: this module only decides whether a
// `plugin_manager` call is a GUARDRAILS-WEAKENING operation, and describes it. It
// performs no I/O, reads no configuration and has no DSH runtime objects, so it can
// be unit-tested directly and cannot be relaxed by a preset, `rules.<id>`,
// `allowOnce` or `tightenOnly=false` — the gate enforces the rule regardless.
//
// Guardrails identity (from this bundle's own manifest / cordis patch):
//   - cordis plugin entry id: `guardrails` (plugin_manager `set_plugin` target)
//   - bundle / package name:  `dsh-guardrails` (plugin_manager `set_bundle` /
//                              `remove_bundle` / `install_bundle` target)
//
// Weakening actions handled (per the plugin_manager tool schema):
//   - set_plugin / set_bundle with enabled === false and a guardrails target
//   - remove_bundle with a guardrails target
//   - install_bundle whose resolved package name is dsh-guardrails. An install over the
//     running bundle is a replacement/downgrade whose exact version and source cannot be
//     attested from the tool contract, so it is conservatively included: it needs one
//     bounded, one-time human confirmation (never an auto-allow). The "do not intercept
//     an enable (enabled !== false)" rule applies to the enable *toggles* (set_plugin /
//     set_bundle), which are handled above; a bare `install_bundle` is an install, not a
//     toggle, so it stays in the confirm path.
//
// Explicitly NOT weakening (fall through to existing behavior, untouched):
//   - every read-only action: list_plugins / list_bundles / list_version_exemptions
//   - enabling the toggles: set_plugin / set_bundle with enabled !== false
//   - any operation whose target is an unrelated plugin / bundle
//   - set_version_exemption (out of scope for this minimal stage)

import { SELFPROTECT_RULE_ID, type Scope } from '../core/decision.js'

/** One detected guardrails-weakening call, ready for the gate to confirm or refuse. */
export interface SelfProtectHit {
  /** The non-configurable self-protection rule id. */
  ruleId: string
  /** The plugin_manager action that triggered the hit. */
  action: string
  /** The raw target string of the call. */
  target: string
  /** Human-readable single-line description of the weakening intent. */
  note: string
  /** Model/audit-facing reason (rendered into the fixed block). */
  reason: string
  /** Model/audit-facing trigger (the concrete action/target). */
  trigger: string
  /** Structured confirmation scope (a notes-only Scope the card renders directly). */
  scope: Scope
}

/** The cordis plugin entry id this bundle inserts (cordis.patch.yml `id: guardrails`). */
const GUARDRAILS_ENTRY_ID = 'guardrails'
/** The bundle / package name this plugin publishes as. */
const GUARDRAILS_BUNDLE_NAME = 'dsh-guardrails'

function normalizeTarget(value: unknown): string {
  return typeof value === 'string' ? value.trim() : ''
}

function equalsIgnoreCase(a: string, b: string): boolean {
  return a.toLowerCase() === b.toLowerCase()
}

/** Last path segment of a `/`-separated name (keeps a scoped package's bare name). */
function bareName(value: string): string {
  const parts = value.split('/')
  return parts[parts.length - 1] ?? ''
}

/** True when `target` names the guardrails cordis entry id. Case-insensitive exact. */
export function isGuardrailsEntryId(target: unknown): boolean {
  const value = normalizeTarget(target)
  return value !== '' && equalsIgnoreCase(value, GUARDRAILS_ENTRY_ID)
}

/** True when `target` names the guardrails bundle/package. Accepts the exact bundle
 * name or a scoped alias of it (`@scope/dsh-guardrails`); an unrelated name that merely
 * contains the substring (for example `dsh-guardrails-lite`) does NOT match. */
export function isGuardrailsBundle(target: unknown): boolean {
  const value = normalizeTarget(target)
  if (value === '') return false
  if (equalsIgnoreCase(value, GUARDRAILS_BUNDLE_NAME)) return true
  return equalsIgnoreCase(bareName(value), GUARDRAILS_BUNDLE_NAME)
}

/**
 * Extract the package name from one plugin_manager `install_bundle` target spec,
 * covering the spec forms the tool accepts (npm name/version, scoped npm name,
 * `npm:` alias, `github:`/git URLs, and `file:`/`link:`/`workspace:` paths).
 * Best-effort and non-throwing; an unrecognized spec yields ''.
 */
export function installSpecPackageName(spec: unknown): string {
  const value = normalizeTarget(spec)
  if (value === '') return ''
  // npm alias: npm:<name>[@version]
  if (/^npm:/i.test(value)) return npmName(value.slice(4))
  // local path forms: file:/link:/workspace:/portal: → basename of the path
  if (/^(?:file|link|workspace|portal):/i.test(value)) {
    const path = value.replace(/^[a-z]+:/i, '').replace(/[\\/]+$/, '')
    return bareName(path.replace(/\\/g, '/'))
  }
  // hosted git shortcuts: github:/gitlab:/bitbucket:/gist: owner/repo(#ref) → repo
  if (/^(?:github|gitlab|bitbucket|gist):/i.test(value)) {
    const rest = value.replace(/^[a-z]+:/i, '').split('#')[0]
    return bareName(rest.replace(/\.git$/i, ''))
  }
  // raw git / http(s) / ssh URLs: take the last path segment before any #ref
  if (/^(?:git\+|git:|https?:|ssh:)/i.test(value)) {
    const rest = value
      .split('#')[0]
      .replace(/\.git$/i, '')
      .replace(/\/+$/, '')
    return bareName(rest)
  }
  return npmName(value)
}

/** Bare package name of a plain npm spec (`name`, `name@version`, `@scope/name@version`). */
function npmName(value: string): string {
  const spec = value.trim()
  if (spec.startsWith('@')) {
    const slash = spec.indexOf('/')
    if (slash < 0) return spec
    const versionAt = spec.indexOf('@', slash)
    return versionAt < 0 ? spec : spec.slice(0, versionAt)
  }
  const at = spec.indexOf('@')
  return at < 0 ? spec : spec.slice(0, at)
}

/** True when an `install_bundle` spec resolves to the guardrails package. */
export function isGuardrailsInstallSpec(spec: unknown): boolean {
  const name = installSpecPackageName(spec)
  if (name === '') return false
  if (equalsIgnoreCase(name, GUARDRAILS_BUNDLE_NAME)) return true
  return equalsIgnoreCase(bareName(name), GUARDRAILS_BUNDLE_NAME)
}

/** A notes-only structured Scope so the shared confirmation card renders this
 * operation without inventing a second copy system. */
function selfProtectScope(note: string): Scope {
  return {
    identities: [],
    protected: [],
    files: [],
    links: [],
    directories: [],
    roots: [],
    unknown: [],
    knownScope: [],
    notes: [note],
    issues: [],
  }
}

function makeHit(action: string, target: string, verb: string): SelfProtectHit {
  const note = `plugin_manager "${action}" on "${target}" would ${verb} dsh-guardrails (self-protection)`
  return {
    ruleId: SELFPROTECT_RULE_ID,
    action,
    target,
    note,
    reason: `A management call would ${verb} (plugin_manager action "${action}" on "${target}"). Self-protection is not configurable; a one-time human confirmation is required.`,
    trigger: `plugin_manager ${action} ${target}${action === 'set_plugin' || action === 'set_bundle' ? ' (enabled=false)' : ''}`,
    scope: selfProtectScope(note),
  }
}

/**
 * Classify one `plugin_manager` call. Returns a {@link SelfProtectHit} only when the
 * call would weaken, disable, remove or replace dsh-guardrails itself; every other
 * call (read-only, enabling, unrelated targets, other actions) returns null so the
 * gate keeps its pre-existing behavior unchanged.
 */
export function classifyPluginManagerCall(args: unknown): SelfProtectHit | null {
  if (!args || typeof args !== 'object' || Array.isArray(args)) return null
  const record = args as Record<string, unknown>
  const action = typeof record.action === 'string' ? record.action : ''
  const target = normalizeTarget(record.target)
  const enabled = record.enabled

  switch (action) {
    case 'set_plugin':
      // set_plugin targets a cordis entry id; also accept the bundle name defensively.
      if (enabled === false && target !== '' && (isGuardrailsEntryId(target) || isGuardrailsBundle(target))) {
        return makeHit(action, target, 'disable the guardrails plugin entry')
      }
      return null
    case 'set_bundle':
      if (enabled === false && target !== '' && isGuardrailsBundle(target)) {
        return makeHit(action, target, 'disable the guardrails bundle')
      }
      return null
    case 'remove_bundle':
      if (target !== '' && isGuardrailsBundle(target)) {
        return makeHit(action, target, 'remove the guardrails bundle')
      }
      return null
    case 'install_bundle':
      if (target !== '' && isGuardrailsInstallSpec(target)) {
        return makeHit(action, target, 'install or replace the guardrails bundle')
      }
      return null
    default:
      return null
  }
}
