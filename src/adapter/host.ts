import z from '@deepseek-ai/schemastery'
import { parsePatch } from '@deepseek-ai/dsh-fs-patch'
import { decide, isProtectedPath, renderDecision } from '../core/decision.js'
import { PRESETS, resolveEffectiveConfig, type PresetName } from '../core/presets.js'
import { createExecutionAnalyzer } from './analysis/index.js'
import { installGate } from './dsh-gate.js'
import { collectEvidence } from './evidence/index.js'
import { installRedaction } from './redaction.js'
import type { ToolDefinition } from './dsh-input.js'

export const name = 'dsh-guardrails'
export const inject = ['tools']
export const SETTINGS_NS = 'guardrails'

// Keep volatile fields at fixed object paths. Loose validation uses the protective
// default for malformed fields before the per-call policy validates the snapshot.
// `preset` selects a named rule-enablement combination (default 'standard' = the
// shipped default) and `domainPacks` is a per-pack boolean toggle map layered over
// that preset's own default pack set. Both are resolved by `resolveEffectiveConfig`
// (the single preset authority); `normalizePolicy` remains the single default and
// validation source for the effective policy it produces.
export const Config = z
  .object({
    sensitiveFiles: z.array(z.string()).default([]).loose().volatile(),
    builtinSensitiveAsk: z.boolean().default(true).loose().volatile(),
    alwaysAsk: z.boolean().default(true).loose().volatile(),
    askTimeoutMs: z.natural().max(3_600_000).default(120_000).loose().volatile(),
    preset: z
      .union([z.const('minimal'), z.const('standard'), z.const('extended')])
      .default('standard')
      .loose()
      .volatile(),
    domainPacks: z.dict(z.boolean()).default({}).loose().volatile(),
    rules: z
      .dict(z.object({ enabled: z.boolean(), allowlist: z.array(z.string()) }))
      .default({})
      .loose()
      .volatile(),
    tightenOnly: z.const(true).default(true).loose().volatile(),
  })
  .default({})
  .loose()

const PRESET_NAMES: readonly PresetName[] = ['minimal', 'standard', 'extended']

/**
 * Translate the profile Config shape (a `preset` plus a `domainPacks` boolean map)
 * into the input `resolveEffectiveConfig` accepts, whose `domainPacks` field is the
 * explicit selected-id list. The toggle map overlays the preset's own default pack
 * set (true enables, false disables), so an empty / absent map keeps the preset
 * default and Extended still enables its packs. Non-object input passes through so
 * `resolveEffectiveConfig` can report it itself.
 */
function toEffectiveInput(raw: unknown): unknown {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return raw
  const source = raw as Record<string, unknown>
  const input: Record<string, unknown> = { ...source }
  const toggles = source.domainPacks
  if (toggles && typeof toggles === 'object' && !Array.isArray(toggles)) {
    const entries = Object.entries(toggles as Record<string, unknown>)
    if (entries.length === 0) {
      // No explicit selection: let the preset supply its own default pack set.
      delete input.domainPacks
    } else {
      const presetName: PresetName = PRESET_NAMES.includes(source.preset as PresetName)
        ? (source.preset as PresetName)
        : 'standard'
      const selected = new Set<string>(PRESETS[presetName].domainPacks)
      for (const [id, on] of entries) {
        if (on === true) selected.add(id)
        else if (on === false) selected.delete(id)
      }
      input.domainPacks = [...selected]
    }
  }
  return input
}

function snapshotConfig(config: unknown): unknown {
  if (!config || typeof config !== 'object' || Array.isArray(config)) return config
  return Object.fromEntries(
    Object.entries(config).map(([key, value]) => [
      key,
      value && typeof (value as { get?: unknown }).get === 'function' ? (value as { get: () => unknown }).get() : value,
    ]),
  )
}

/**
 * Resolve a profile `config` (a bound Config instance or a plain object) into one
 * effective configuration snapshot. This is the single seam the gate's live policy
 * read uses, so tests can exercise the exact same preset/override resolution without
 * a running Host. An `allowOnce` grant is dropped here: a per-invocation grant comes
 * from ApprovalService, and reading one from a persistent profile would make it
 * reusable.
 */
export function resolveProfileConfig(config: unknown) {
  const snapshot = snapshotConfig(config)
  if (snapshot && typeof snapshot === 'object') delete (snapshot as { allowOnce?: unknown }).allowOnce
  return resolveEffectiveConfig(toEffectiveInput(snapshot))
}

/** Logger shape used by this entry (structural; a subset of the Cordis logger). */
interface Logger {
  warn?: (message: string) => void
  debug?: (...args: unknown[]) => void
}

/** The Cordis logger is both callable (returns a named logger) and a logger itself. */
interface LoggerFactory extends Logger {
  (name: string): Logger
}

/** Config-issue policy snapshot shape consumed by the warner. */
interface IssuePolicy {
  configIssues?: { code?: unknown }[]
}

/**
 * Deduplicated config-issue warning: one line per distinct set of issue codes, so a
 * volatile config read on every call does not repeat the same warning. A changed
 * configuration (a new signature) warns again; only codes are printed, never values.
 */
export function createConfigIssueWarner(logger: Logger | undefined) {
  let lastSignature: string | undefined
  return function warnConfigIssues(policy: IssuePolicy | null | undefined): void {
    const codes = [
      ...new Set(
        (policy?.configIssues ?? [])
          .map((issue) => issue?.code)
          .filter((code) => typeof code === 'string' && code !== ''),
      ),
    ].sort()
    const signature = codes.join(',')
    if (signature === lastSignature) return
    lastSignature = signature
    if (signature) logger?.warn?.(`dsh-guardrails config issue(s): ${codes.join(', ')}`)
  }
}

/** Minimal cordis-like host context used by this entry (structural boundary). */
interface HostCtx {
  logger?: LoggerFactory
  tools: {
    executable: (...args: unknown[]) => ToolDefinition | undefined
    guard: (fn: (execution: never) => unknown) => unknown
  }
  effect: (fn: () => unknown) => unknown
  on: (event: string, listener: (...args: never[]) => unknown, options?: { prepend?: boolean }) => () => void
  get: (key: string) => unknown
  inject: (names: string[], fn: (ctx: HostCtx) => unknown) => unknown
  fiber?: unknown
  settings: { configure: (options: unknown, fiber: unknown) => unknown }
}

export function apply(ctx: HostCtx, config: unknown = {}) {
  const logger = ctx.logger?.('guardrails')
  const analyzer = createExecutionAnalyzer()
  const warnConfigIssues = createConfigIssueWarner(logger)
  installGate(ctx, {
    analyzer,
    collectEvidence,
    decide,
    isProtectedPath,
    parsePatch,
    renderDecision,
    readPolicy() {
      // Resolve the preset + overrides into one effective configuration; the resulting
      // normalized policy (single default/validation source) is what the gate consumes.
      const effective = resolveProfileConfig(config)
      warnConfigIssues({ configIssues: [...effective.diagnostics] })
      return effective.policy
    },
    diagnose(gaps: unknown[]) {
      // Logs identify the missing capability without repeating submitted source or paths.
      const kinds = [
        ...new Set(
          gaps
            .map((gap) => {
              const typed = gap as { kind?: unknown; code?: unknown } | null | undefined
              return typed?.kind ?? typed?.code
            })
            .filter(Boolean),
        ),
      ]
      if (kinds.length) logger?.debug?.('Execution analysis coverage: %s', kinds.join(', '))
    },
  })
  installRedaction(ctx)
  ctx.inject(['settings'], (settingsCtx) => {
    settingsCtx.effect(() => settingsCtx.settings.configure({ auto: false }, ctx.fiber))
  })
}
