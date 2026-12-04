import z from '@deepseek-ai/schemastery'
import { parsePatch } from '@deepseek-ai/dsh-fs-patch'
import { decide, isProtectedPath, normalizePolicy, renderDecision } from '../core/decision.js'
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
export const Config = z.object({
  sensitiveFiles: z.array(z.string()).default([]).loose().volatile(),
  builtinSensitiveAsk: z.boolean().default(true).loose().volatile(),
  alwaysAsk: z.boolean().default(true).loose().volatile(),
  askTimeoutMs: z.natural().max(3_600_000).default(120_000).loose().volatile(),
  rules: z.dict(z.object({ enabled: z.boolean(), allowlist: z.array(z.string()) })).default({}).loose().volatile(),
  tightenOnly: z.const(true).default(true).loose().volatile(),
}).default({}).loose()

function snapshotConfig(config: unknown): unknown {
  if (!config || typeof config !== 'object' || Array.isArray(config)) return config
  return Object.fromEntries(Object.entries(config).map(([key, value]) => [key,
    value && typeof (value as { get?: unknown }).get === 'function' ? (value as { get: () => unknown }).get() : value]))
}

/** Logger shape used by this entry (structural; a subset of the Cordis logger). */
interface Logger { warn?: (message: string) => void; debug?: (...args: unknown[]) => void }

/** The Cordis logger is both callable (returns a named logger) and a logger itself. */
interface LoggerFactory extends Logger { (name: string): Logger }

/** Config-issue policy snapshot shape consumed by the warner. */
interface IssuePolicy { configIssues?: { code?: unknown }[] }

/**
 * Deduplicated config-issue warning: one line per distinct set of issue codes, so a
 * volatile config read on every call does not repeat the same warning. A changed
 * configuration (a new signature) warns again; only codes are printed, never values.
 */
export function createConfigIssueWarner(logger: Logger | undefined) {
  let lastSignature: string | undefined
  return function warnConfigIssues(policy: IssuePolicy | null | undefined): void {
    const codes = [...new Set((policy?.configIssues ?? [])
      .map((issue) => issue?.code)
      .filter((code) => typeof code === 'string' && code !== ''))]
      .sort()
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
      const policy = snapshotConfig(config)
      // An invocation grant comes from ApprovalService. Reading one from a persistent
      // profile on every call would make that grant reusable.
      if (policy && typeof policy === 'object') delete (policy as { allowOnce?: unknown }).allowOnce
      const normalized = normalizePolicy(policy)
      warnConfigIssues(normalized)
      return normalized
    },
    diagnose(gaps: unknown[]) {
      // Logs identify the missing capability without repeating submitted source or paths.
      const kinds = [...new Set(gaps.map((gap) => {
        const typed = gap as { kind?: unknown; code?: unknown } | null | undefined
        return typed?.kind ?? typed?.code
      }).filter(Boolean))]
      if (kinds.length) logger?.debug?.('Execution analysis coverage: %s', kinds.join(', '))
    },
  })
  installRedaction(ctx)
  ctx.inject(['settings'], (settingsCtx) => {
    settingsCtx.effect(() => settingsCtx.settings.configure({ auto: false }, ctx.fiber))
  })
}
