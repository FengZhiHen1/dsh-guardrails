// dsh-gate — the execution-local guard: async pre-execute analysis pipeline,
// bounded plugin-owned approval, and the final monotonic WeakMap guard.
//
// Wiring contract (official, verified against DSH 0.2.2-rc.2):
//   - `tools/pre-execute` waterfall computes the full evidence chain and decision
//     for one ToolExecution and binds the result to it; `ctx.tools.guard` (sync,
//     monotonic) only consumes the completed result and never runs analysis.
//   - PreToolDecision: allow | deny{reason} | cancel | ask{reason?, displayReason?}.
//     We resolve our own asks plugin-side (DSR-016/023): only an on-time
//     `allowed-once` outcome grants; rejected/cancelled/unavailable/timeout and
//     any unknown outcome deny (closed union, never read unknown as grant).
//   - Analysis signals link the plugin lifetime with the caller's cancellation
//     via AbortSignal.any; approval waits add a self-owned timer controller.
//   - Every context effect registers a disposer (ctx.effect(() => () => teardown))
//     so plugin unload removes hooks, aborts in-flight analysis, and disposes
//     the analyzer exactly once.
//
// Failure stance:
//   - A required execution (command face / structured target / HTTP face)
//     without a completed analysis is a bounded fault at the final guard → deny.
//   - A design skip (everything DSR-022 leaves alone) passes without analysis.
//   - Every gate fault renders one stable, sanitized diagnostic; raw command
//     text and arguments never enter reasons.
//
// Post-approval revisit (需求 R-09): a grant only releases the CURRENT call.
// The wait is unbounded from the target's point of view — command text may read
// script files whose contents change, and a patch manifest's targets sit on a
// filesystem that can change while the user decides. After `allowed-once` the
// gate therefore reruns the FULL pipeline against the live state: fresh
// planning (re-reads any manifest), fresh analysis (re-reads script sources),
// a freshly read live policy (volatile values), fresh evidence, and a fresh
// verdict. Operation/target semantics, evidence versions
// (inventory.fingerprint, else the decision scope), and the decision itself
// must still agree; a deny, a changed scope, or a degraded analysis refuses
// dispatch, and a NEW confirmation is re-asked only within the budget that
// remains of the total configured wait.

import { DEFAULT_ASK_TIMEOUT_MS, ASK_TIMEOUT_MAX } from '../core/rules.js'
import { CHECK_FAILED_RULE } from '../core/decision.js'
import { confirmSummary } from './confirm-text.js'
import { classifyPluginManagerCall, type SelfProtectHit } from './selfprotect.js'
import { randomUUID } from 'node:crypto'
import { planExecution, requiresAnalysis, workspaceRootOf, type DshCtx, type Execution } from './dsh-input.js'

/** One injected policy verdict (structural; fields vary by kind). */
interface Verdict {
  kind: 'allow' | 'confirm' | 'deny'
  ruleId?: string
  ruleIds?: string[]
  reason?: string
  trigger?: string
  scope?: unknown
  gaps?: unknown[]
  fault?: boolean
  [key: string]: unknown
}

/** The live normalized policy snapshot subset read by the gate. */
interface PolicyLike {
  askTimeoutMs?: unknown
  alwaysAsk?: unknown
}

/** A plugin-owned grant result from one bounded ask. */
interface Grant {
  granted: boolean
  reason?: string
  channel?: string
  policy?: string
}

/** Structured confirmation info derived from a confirm verdict. */
interface ConfirmInfo {
  ruleIds: string[]
  scope?: unknown
}

/** The approval seam shape read by the gate (structural boundary). */
interface ApprovalLike {
  overrideOf?: (session: unknown) => unknown
  config?: { policy?: unknown }
  request?: (options: Record<string, unknown>) => Promise<unknown>
}

/** The independent question-channel seam (structural boundary). */
interface UserQuestionsLike {
  ask?: (options: Record<string, unknown>) => Promise<unknown>
}

/** A recorded confirmed-grant for the post-execute notice. */
interface ConfirmedGrant {
  ruleIds: string[]
  scope?: unknown
  channel?: unknown
  policy?: unknown
}

/** The analyzer member contract (subset used by the gate). */
interface GateAnalyzer {
  analyze(unit: unknown, options: { signal?: AbortSignal }): Promise<unknown>
  dispose(): unknown
}

/** injected pipeline members (lead-owned contracts). */
interface GateDeps {
  analyzer: GateAnalyzer
  collectEvidence(analysis: unknown, options: Record<string, unknown>): Promise<unknown>
  decide(evidence: unknown, policy: PolicyLike): unknown
  renderDecision(verdict: unknown): unknown
  readPolicy(): PolicyLike
  isProtectedPath(value: string, policy: unknown, platform: string): boolean
  parsePatch?: (patch: string) => unknown
  diagnose?: (gaps: unknown[]) => unknown
}

/** The plan forms that carry an analyzable stage. */
type AnalyzedPlan =
  ReturnType<typeof planExecution> extends Promise<infer P>
    ? Extract<P, { kind: 'command' } | { kind: 'structured' }>
    : never

/** Cordis plugin context subset used by the gate (structural boundary). */
interface GateCtx extends DshCtx {
  effect(fn: () => unknown): unknown
  on(event: string, listener: (...args: never[]) => unknown, options?: { prepend?: boolean }): () => void
  logger?: { warn?: (message: string) => void }
  tools: DshCtx['tools'] & { guard(fn: (execution: Execution) => unknown): unknown }
}

/**
 * Install the gate on one plugin context.
 *
 * @param ctx - Cordis plugin context (owns `tools`, events, effects).
 * @param deps - injected pipeline members (lead-owned contracts):
 *   - analyzer: object with analyze(unit, {signal}) → analysis and dispose()
 *   - collectEvidence(analysis, {policy, signal, workspaceRoot, fsProvider, isProtectedPath}) → evidence
 *   - decide(evidence, policy) → { kind:'allow'|'confirm'|'deny', ruleId?, ruleIds?, reason?, scope?, gaps? }
 *   - renderDecision(verdict) → string (sanitized fixed-block text)
 *   - readPolicy() → live normalized policy snapshot (synchronous read, no mutation)
 *   - isProtectedPath(path) → boolean
 *   - parsePatch? (patch: string) → operations[] | Promise<operations[]> — official-style
 *     parser injection; failures degrade to explicit fault analyses
 *   - diagnose? (gaps: array) → string|undefined — sanitized diagnostic renderer for
 *     gap lists; when absent (or empty-handed) the built-in stable text is used
 */
export function installGate(
  ctx: GateCtx,
  deps: GateDeps,
): { completed: WeakMap<Execution, { kind: string; reason?: string }>; lifetime: AbortController } {
  if (!deps || typeof deps !== 'object') {
    throw new TypeError('guardrails: installGate requires a dependency object')
  }
  for (const key of ['collectEvidence', 'decide', 'renderDecision', 'readPolicy', 'isProtectedPath'] as const) {
    if (typeof deps[key] !== 'function') {
      throw new TypeError(`guardrails: installGate dependency "${key}" must be a function`)
    }
  }
  // The analyzer is an object with two separate members; validate them apart.
  if (!deps.analyzer || typeof deps.analyzer !== 'object' || Array.isArray(deps.analyzer)) {
    throw new TypeError('guardrails: installGate dependency "analyzer" must be an object')
  }
  if (typeof deps.analyzer.analyze !== 'function') {
    throw new TypeError('guardrails: installGate dependency "analyzer.analyze" must be a function')
  }
  if (typeof deps.analyzer.dispose !== 'function') {
    throw new TypeError('guardrails: installGate dependency "analyzer.dispose" must be a function')
  }
  const { analyzer, collectEvidence, decide, renderDecision, readPolicy, isProtectedPath } = deps
  const parsePatch = typeof deps.parsePatch === 'function' ? deps.parsePatch : undefined
  const diagnose = typeof deps.diagnose === 'function' ? deps.diagnose : undefined

  /** Completed decisions for exactly this invocation; the final guard's only source. */
  const completed = new WeakMap<Execution, { kind: string; reason?: string }>()
  /**
   * Confirmed-grant records for the post-execute notice, keyed by the same
   * execution object. `completed` cannot hold this because the final guard
   * consumes and removes its entry before dispatch.
   */
  const confirmationRecords = new WeakMap<Execution, ConfirmedGrant>()
  const lifetime = new AbortController()
  ctx.effect(() => () => {
    lifetime.abort(new Error('guardrails: plugin unloaded'))
    try {
      analyzer.dispose()
    } catch (error) {
      ctx.logger?.warn?.(`guardrails: analyzer disposal failed: ${safeMessage(error)}`)
    }
  })

  /**
   * Stable fault verdict under the single closed-failure rule id
   * `execution.check-failed` (规则模型 rule catalog): gate faults are never
   * catalog rule ids themselves. The concrete fault code and stage stay in the
   * reason text so the denial remains diagnosable; raw command text and
   * arguments never enter reasons. The optional diagnose member receives the
   * gap list and may refine the reason.
   */
  function fault(code: string, detail: unknown, gaps: unknown[] = [{ code }]): Verdict {
    const list = Array.isArray(gaps) ? gaps : [{ code }]
    let rendered: unknown
    try {
      rendered = diagnose?.(list)
    } catch {
      rendered = undefined
    }
    const body = typeof rendered === 'string' && rendered.length > 0 ? rendered : detail
    const gapCodes = [
      ...new Set(
        list
          .map((gap) => (gap as { code?: unknown } | null | undefined)?.code)
          .filter((value) => typeof value === 'string' && value !== ''),
      ),
    ]
    return {
      kind: 'deny',
      ruleId: CHECK_FAILED_RULE,
      reason: `execution.check-failed (stage ${code}): ${String(body)}`,
      trigger: `check failure: ${code}${gapCodes.length > 0 ? `; codes: ${(gapCodes as string[]).join(',')}` : ''}`,
      fault: true,
    }
  }

  /** Closed-union normalization of an injected verdict. */
  function normalizeVerdict(candidate: unknown): Verdict {
    if (!candidate || typeof candidate !== 'object') {
      return fault('GUARD_DECISION_INVALID', 'the policy decision was not a verdict object; invocation refused.')
    }
    const verdict = candidate as Verdict
    if (verdict.kind === 'allow') return verdict
    if (verdict.kind === 'confirm') {
      // A confirmation without any scope is unqualified (需求 R-09): refuse rather
      // than ask the user to approve an unlisted range.
      if (verdict.scope === undefined) {
        return fault('GUARD_CONFIRM_UNSCOPED', 'a confirmation arrived without a concrete scope; invocation refused.')
      }
      return verdict
    }
    if (verdict.kind === 'deny') return verdict
    return fault('GUARD_DECISION_INVALID', 'the policy decision used an unknown kind; invocation refused.')
  }

  /** Render one verdict once into sanitized text; failure is a bounded fault. */
  function renderVerdict(verdict: Verdict): Verdict {
    let reason: unknown
    try {
      reason = renderDecision(verdict)
    } catch {
      reason = undefined
    }
    if (typeof reason !== 'string' || reason.length === 0) {
      return fault('GUARD_RENDER_FAILED', 'the decision renderer failed; invocation refused.')
    }
    // `fault: false` marks a decision that is already a rendered fixed block.
    return { ...verdict, reason, fault: false }
  }

  /** Render a raw gate fault once so Trigger/Effect/Next (including STAGE_META)
   * reach the caller; already-rendered decisions pass through unchanged. */
  function renderFaultIfNeeded(denial: Verdict | undefined): Verdict | undefined {
    return denial?.fault === true ? renderVerdict(denial) : denial
  }

  /** Deterministic key for comparisons; unserializable values compare unequal. */
  function stableKey(value: unknown, seen: WeakSet<object> = new WeakSet()): string {
    if (value === undefined) return 'undefined'
    if (value === null || typeof value !== 'object') {
      try {
        return JSON.stringify(value) ?? String(value)
      } catch {
        return 'unserializable'
      }
    }
    if (seen.has(value)) return '[circular]'
    seen.add(value)
    try {
      if (Array.isArray(value)) return `[${value.map((entry) => stableKey(entry, seen)).join(',')}]`
      const entries = Object.keys(value)
        .sort()
        .map((key) => `${stableKey(key, seen)}:${stableKey((value as Record<string, unknown>)[key], seen)}`)
      return `{${entries.join(',')}}`
    } catch {
      return 'unserializable'
    } finally {
      seen.delete(value)
    }
  }

  /**
   * Semantic identity of one analysis: its status plus every operation and
   * target. Two analyses agree when actions, target paths, context (domain and
   * cwd), recursion, preview and condition all match.
   */
  function analysisSemantics(analysis: unknown): string {
    if (!analysis || typeof analysis !== 'object') return 'missing'
    const typed = analysis as { status?: unknown; operations?: unknown }
    const operations = Array.isArray(typed.operations) ? typed.operations : []
    return stableKey({
      status: typed.status,
      operations: operations.map((operation) => {
        const op = operation as
          | {
              action?: unknown
              context?: unknown
              target?: unknown
              recursive?: unknown
              preview?: unknown
              condition?: unknown
            }
          | null
          | undefined
        return {
          action: op?.action,
          context: op?.context,
          target: op?.target,
          recursive: op?.recursive,
          preview: op?.preview,
          condition: op?.condition,
        }
      }),
    })
  }

  /**
   * Comparable scope/target versions. A non-empty inventory fingerprint is the
   * authoritative version on each side; an empty or missing fingerprint never
   * counts as a stable version (no false authorize for protected paths), so
   * the decision scope compares only between two confirmations. A kind change
   * (confirm → allow) with no fingerprint to compare is not a scope change.
   */
  function scopeChanged(
    beforeVerdict: Verdict,
    afterVerdict: Verdict,
    beforeEvidence: unknown,
    afterEvidence: unknown,
  ): boolean {
    const fingerprintOf = (evidence: unknown): unknown =>
      (evidence as { inventory?: { fingerprint?: unknown } } | null | undefined)?.inventory?.fingerprint
    const fingerprintBefore = fingerprintOf(beforeEvidence)
    const fingerprintAfter = fingerprintOf(afterEvidence)
    const versionedBefore = typeof fingerprintBefore === 'string' && fingerprintBefore.length > 0
    const versionedAfter = typeof fingerprintAfter === 'string' && fingerprintAfter.length > 0
    if (versionedBefore !== versionedAfter || (versionedBefore && fingerprintBefore !== fingerprintAfter)) return true
    if (
      beforeVerdict?.kind === 'confirm' &&
      afterVerdict?.kind === 'confirm' &&
      ruleSignature(beforeVerdict) === ruleSignature(afterVerdict)
    ) {
      return stableKey(beforeVerdict.scope) !== stableKey(afterVerdict.scope)
    }
    return false
  }

  function ruleSignature(verdict: Verdict | null | undefined): string {
    const ids = Array.isArray(verdict?.ruleIds) ? [...verdict!.ruleIds!].map(String).sort() : []
    return `${typeof verdict?.ruleId === 'string' ? verdict.ruleId : ''}|${ids.join(',')}`
  }

  /** Bounded ask budget: finite, capped; legacy 0 selects the bounded default. */
  function askBudget(policy: PolicyLike | null | undefined): number {
    const value = policy?.askTimeoutMs
    if (typeof value === 'number' && Number.isFinite(value) && value > 0) {
      return Math.min(Math.floor(value), ASK_TIMEOUT_MAX)
    }
    return DEFAULT_ASK_TIMEOUT_MS
  }

  /** Stable, sanitized denial texts for the closed approval-outcome union. The
   * outcome code stays in the reason text; it is not a catalog rule id. Every
   * text states plainly that nothing was executed. */
  const APPROVAL_DENIALS = {
    timeoutTargets:
      'APPROVAL_TIMEOUT: No confirmation arrived within the wait; nothing was executed. Re-issue the call with fewer, literal targets if the operation is still needed.',
    timeoutCredentialRead:
      'APPROVAL_TIMEOUT: No confirmation arrived within the wait; nothing was executed. Ask the user to open the file and paste a redacted excerpt, or use credential injection/environment variables instead.',
    timeoutCredentialMutate:
      'APPROVAL_TIMEOUT: No confirmation arrived within the wait; nothing was executed. Ask the user to make the change manually; agent tools must not modify credential files.',
    timeoutOther:
      'APPROVAL_TIMEOUT: No confirmation arrived within the wait; nothing was executed. Re-run it when the user can respond, or handle it manually.',
    rejected:
      'APPROVAL_REJECTED: The user rejected this confirmation; nothing was executed. Do not retry the same call; ask the user which alternative they prefer (a narrower scope, or a manual run).',
    cancelled:
      'APPROVAL_CANCELLED: The call was cancelled before any decision; nothing was executed. Re-issue it when it is still needed.',
    unavailable:
      'APPROVAL_UNAVAILABLE: No confirmation UI is available in this environment; nothing was executed. Retry from a desktop or Web session, or run the operation manually.',
    failed:
      'APPROVAL_FAILED: The confirmation could not be completed (internal error); nothing was executed. Retry once; if it repeats, run the operation manually or ask the user to confirm from another session.',
    budget:
      'APPROVAL_TIMEOUT: The first prompt used up the confirmation time limit, so the changed scope could not be re-confirmed; nothing was executed. Re-issue the call to start a fresh confirmation.',
    policyNever:
      'APPROVAL_POLICY_NEVER: Approval prompts are disabled for this session and the plugin setting alwaysAsk is off; nothing was executed. Ask the user to enable prompts or run the operation manually.',
    delegated:
      'APPROVAL_DELEGATED: This operation runs in a delegated subagent session, which cannot ask the user; nothing was executed. Re-run it from the parent session.',
  }

  /** Timeout copy depends on the confirmed target family (three-way, credentials split read/mutate). */
  function timeoutReasonFor(ruleIds: unknown): string {
    const ids = Array.isArray(ruleIds) ? ruleIds.map(String) : []
    if (ids.some((id) => id.startsWith('data.delete.') || id.startsWith('data.move.'))) {
      return APPROVAL_DENIALS.timeoutTargets
    }
    const credentials = ids.filter((id) => id.startsWith('credential.'))
    if (credentials.length > 0) {
      return credentials.includes('credential.file.mutate')
        ? APPROVAL_DENIALS.timeoutCredentialMutate
        : APPROVAL_DENIALS.timeoutCredentialRead
    }
    return APPROVAL_DENIALS.timeoutOther
  }

  /** Sentinel distinguishing "the wait was cancelled" from a channel result. */
  const CANCELLED = Symbol('guardrails-ask-cancelled')

  /**
   * Effective host approval policy for one invocation, read fail-closed: an
   * unreadable policy counts as `never`, so the gate can never silently grant.
   * Precedence matches the official seam: session override, then config default.
   */
  function readApprovalState(execution: Execution): {
    approval: ApprovalLike | undefined
    policyName: 'never' | 'ask'
  } {
    let approval: ApprovalLike | undefined
    try {
      approval = ctx.get('approval') as ApprovalLike | undefined
    } catch {
      approval = undefined
    }
    let policyName: 'never' | 'ask' = 'never'
    try {
      const session = execution?.agent?.session
      const override = approval && typeof approval.overrideOf === 'function' ? approval.overrideOf(session) : undefined
      const configured = approval?.config?.policy
      policyName = (override ?? configured ?? 'ask') === 'never' ? 'never' : 'ask'
    } catch {
      policyName = 'never'
    }
    // A missing seam has no approval channel at all; record it as "never".
    if (!approval) policyName = 'never'
    return { approval, policyName }
  }

  /** Fetch an optional service without letting a provider lookup throw. */
  function optionalService(key: string): unknown {
    try {
      return ctx.get(key)
    } catch {
      return undefined
    }
  }

  /** Selected labels for the guardrails question from one answer batch. Only an
   * entry whose id matches exactly counts; anything else is treated as no answer. */
  function selectedLabels(answer: unknown, id: string): string[] {
    const answers = (answer as { answers?: unknown } | null | undefined)?.answers
    if (!Array.isArray(answers)) return []
    const item = (answers as { id?: unknown; selected?: unknown }[]).find((entry) => entry && entry.id === id)
    const selected = item?.selected
    return Array.isArray(selected) ? selected.filter((label): label is string => typeof label === 'string') : []
  }

  /** Map one question-channel exception onto the closed denial codes. */
  function questionFailureReason(error: unknown): string {
    const code = error && typeof error === 'object' ? (error as { code?: unknown }).code : undefined
    if (code === 'DELEGATED_CALLER') return APPROVAL_DENIALS.delegated
    if (code === 'NO_PROVIDER' || code === 'CALLER_NOT_LIVE') return APPROVAL_DENIALS.unavailable
    if (code === 'ASK_ABORTED') return APPROVAL_DENIALS.cancelled
    return APPROVAL_DENIALS.failed
  }

  /**
   * Shared bounded wait: links `baseSignals`, a self-owned timer and a cancel
   * sentinel; `run(signal)` performs the channel call. The timer wins over a
   * concurrent abort so a budget expiry is reported as a timeout, with the copy
   * chosen for the confirmed target family. Channel exceptions are rethrown to
   * the caller, which owns the code mapping.
   */
  async function runBoundedAsk(
    run: (signal: AbortSignal) => Promise<Grant>,
    waitMs: number,
    baseSignals: (AbortSignal | undefined | null | false)[],
    timeoutReason?: string,
  ): Promise<Grant> {
    const timeoutText = timeoutReason ?? APPROVAL_DENIALS.timeoutOther
    const controller = new AbortController()
    const signal = AbortSignal.any([
      controller.signal,
      ...baseSignals.filter((value): value is AbortSignal => Boolean(value)),
    ])
    let timedOut = false
    const timer = setTimeout(
      () => {
        timedOut = true
        controller.abort()
      },
      Math.max(1, waitMs),
    )
    let stop!: () => void
    const cancelled = new Promise<typeof CANCELLED>((resolve) => {
      stop = () => resolve(CANCELLED)
      if (signal.aborted) stop()
      else signal.addEventListener('abort', stop, { once: true })
    })
    try {
      const result = await Promise.race([run(signal), cancelled])
      if (timedOut) return { granted: false, reason: timeoutText }
      if (result === CANCELLED) return { granted: false, reason: APPROVAL_DENIALS.cancelled }
      return result
    } catch (error) {
      if (timedOut) return { granted: false, reason: timeoutText }
      throw error
    } finally {
      clearTimeout(timer)
      signal.removeEventListener('abort', stop)
    }
  }

  /** Existing official approval.request path (mapping unchanged). */
  async function askViaApproval(
    execution: Execution,
    reason: string,
    waitMs: number,
    baseSignals: (AbortSignal | undefined | null | false)[],
    approval: ApprovalLike,
    confirmInfo: ConfirmInfo,
  ): Promise<Grant> {
    if (typeof approval.request !== 'function' || !execution.agent) {
      return { granted: false, reason: APPROVAL_DENIALS.unavailable }
    }
    // The host card gets the same human single-paragraph copy as the question
    // channel; `reason` stays the audit/model-facing fixed block.
    const displayReason = displayReasonOf(confirmInfo)
    const timeoutReason = timeoutReasonFor(confirmInfo?.ruleIds)
    try {
      const result = await runBoundedAsk(
        async (signal) => {
          const outcome = await approval.request!({
            agent: execution.agent,
            toolName: execution.name,
            callId: execution.callId,
            reason,
            ...(displayReason ? { displayReason } : {}),
            signal,
          })
          if (outcome === 'allowed-once') return { granted: true }
          if (outcome === 'rejected') return { granted: false, reason: APPROVAL_DENIALS.rejected }
          if (outcome === 'cancelled') return { granted: false, reason: APPROVAL_DENIALS.cancelled }
          if (outcome === 'unavailable') return { granted: false, reason: APPROVAL_DENIALS.unavailable }
          // Closed word list: an unknown outcome never reads as a grant.
          return { granted: false, reason: APPROVAL_DENIALS.failed }
        },
        waitMs,
        baseSignals,
        timeoutReason,
      )
      return result.granted ? { ...result, channel: 'approval', policy: 'ask' } : result
    } catch {
      return { granted: false, reason: APPROVAL_DENIALS.failed }
    }
  }

  /** Independent interactive question channel: one approval-shaped question. */
  async function askViaQuestions(
    execution: Execution,
    reason: string,
    waitMs: number,
    baseSignals: (AbortSignal | undefined | null | false)[],
    userQuestions: UserQuestionsLike,
    confirmInfo: ConfirmInfo,
    policyName: string,
  ): Promise<Grant> {
    const approveLabel = 'Allow once'
    const rejectLabel = 'Reject'
    const id = 'guardrails-confirm'
    const ruleIds = Array.isArray(confirmInfo?.ruleIds) ? confirmInfo.ruleIds : []
    // Structured Scope straight from the Decision: the card is rendered from it,
    // never re-parsed from the (display-only, possibly truncated) fixed block.
    const scope = confirmInfo?.scope
    const summary = confirmSummary(scope, ruleIds)
    const timeoutReason = timeoutReasonFor(ruleIds)
    try {
      const result = await runBoundedAsk(
        async (signal) => {
          const answer = await userQuestions.ask!({
            questions: [
              {
                id,
                question: 'Allow this operation once?',
                // Top-level detail is the single-paragraph English fallback for
                // clients that do not read intent.display.
                detail: summary.en,
                options: [{ label: approveLabel }, { label: rejectLabel }],
                intent: {
                  kind: 'approval',
                  approve: approveLabel,
                  reject: rejectLabel,
                  display: {
                    question: { en: 'Allow this operation once?', zh: '是否允许本次操作？（仅本次）' },
                    detail: { en: summary.en, zh: summary.zh },
                    approve: { en: approveLabel, zh: '允许一次' },
                  },
                },
              },
            ],
            agent: execution.agent,
            signal,
          })
          if (selectedLabels(answer, id).includes(approveLabel)) return { granted: true }
          // Reject, empty or malformed answers are all a real refusal, never a grant.
          return { granted: false, reason: APPROVAL_DENIALS.rejected }
        },
        waitMs,
        baseSignals,
        timeoutReason,
      )
      return result.granted ? { ...result, channel: 'question', policy: policyName } : result
    } catch (error) {
      return { granted: false, reason: questionFailureReason(error) }
    }
  }

  /**
   * One plugin-owned bounded ask (DSR-016): choose the channel, then wait at most
   * `waitMs` with the approval budget, caller signal and lifetime linked. The
   * budget, closed "never grant on unknown" mapping and one-time semantics are
   * identical on both channels.
   */
  async function askOnce(
    execution: Execution,
    reason: string,
    waitMs: number,
    baseSignals: (AbortSignal | undefined | null | false)[],
    policy: PolicyLike,
    confirmInfo: ConfirmInfo,
  ): Promise<Grant> {
    const { approval, policyName } = readApprovalState(execution)
    // The official approval seam owns the decision whenever its policy allows asking.
    if (approval && policyName !== 'never') {
      return askViaApproval(execution, reason, waitMs, baseSignals, approval, confirmInfo)
    }
    // Policy "never" (or a missing approval seam): ask through the independent
    // interactive question channel when enabled. The refusal code distinguishes
    // an explicit setting from a missing answerer/agent.
    const userQuestions = optionalService('userQuestions') as UserQuestionsLike | null | undefined
    if (policy?.alwaysAsk === true && userQuestions && typeof userQuestions.ask === 'function' && execution.agent) {
      return askViaQuestions(execution, reason, waitMs, baseSignals, userQuestions, confirmInfo, policyName)
    }
    // An explicit/default-off setting is a configuration refusal; a missing answerer
    // while asking is enabled is an environment limitation (no confirmation UI).
    if (policy?.alwaysAsk !== true) return { granted: false, reason: APPROVAL_DENIALS.policyNever }
    return { granted: false, reason: APPROVAL_DENIALS.unavailable }
  }

  /**
   * Issue #9 minimal self-protection. A `plugin_manager` call that would weaken,
   * disable, remove or replace dsh-guardrails itself is resolved here, before the
   * analysis pipeline and independently of every configuration switch:
   *   - a human channel exists → one bounded, one-time confirmation; only
   *     `allowed-once` releases this single call;
   *   - no human channel (headless / delegated / approval `never` with alwaysAsk
   *     off) → refuse fail-closed with the existing APPROVAL_* attribution.
   * It reuses the DSR-016/034 bounded ask and never reads `policy.rules` or
   * `allowOnce`, so no preset or override can relax or bypass it.
   */
  async function handleSelfProtect(
    execution: Execution,
    hit: SelfProtectHit,
  ): Promise<{ kind: 'allow' } | { kind: 'deny'; reason: string }> {
    const policy = readPolicy()
    const confirmInfo: ConfirmInfo = { ruleIds: [hit.ruleId], scope: hit.scope }
    const verdict: Verdict = {
      kind: 'confirm',
      ruleId: hit.ruleId,
      ruleIds: [hit.ruleId],
      reason: hit.reason,
      trigger: hit.trigger,
      scope: hit.scope,
    }
    const askVerdict = renderVerdict(verdict)
    if (askVerdict.kind === 'deny') return { kind: 'deny', reason: askVerdict.reason as string }
    const budget = askBudget(policy)
    let grant: Grant
    try {
      grant = await askOnce(
        execution,
        askVerdict.reason as string,
        budget,
        [lifetime.signal, execution.signal],
        policy,
        confirmInfo,
      )
    } catch {
      return { kind: 'deny', reason: APPROVAL_DENIALS.failed }
    }
    if (!grant.granted) return { kind: 'deny', reason: grant.reason ?? APPROVAL_DENIALS.failed }
    // Record the granted one-time confirmation so the post-execute notice reaches the model.
    if (grant.channel) {
      confirmationRecords.set(execution, {
        ruleIds: [hit.ruleId],
        scope: hit.scope,
        channel: grant.channel,
        policy: grant.policy,
      })
    }
    if (lifetime.signal.aborted || execution.signal?.aborted) {
      return { kind: 'deny', reason: APPROVAL_DENIALS.cancelled }
    }
    return { kind: 'allow' }
  }

  /**
   * The evidence member receives the actual mounted FsProvider (ctx.get('fs'))
   * and calls its official methods directly: resolve(raw, { cwd, signal }),
   * stat(target, signal), displayPath/targetKey. The gate passes it through
   * unchanged; no wrapper sits between the evidence member and the provider.
   */

  /** Surface gap diagnostics of partial/fault analyses through the lead decoder. */
  function noteAnalysisGaps(analysis: unknown): void {
    if (!analysis || typeof analysis !== 'object') return
    const typed = analysis as { status?: unknown; gaps?: unknown }
    if (typed.status !== 'partial' && typed.status !== 'fault') return
    if (!diagnose) return
    try {
      const text = diagnose(Array.isArray(typed.gaps) ? typed.gaps : [])
      if (typeof text === 'string' && text.length > 0) {
        ctx.logger?.warn?.(`guardrails: ${text}`)
      }
    } catch {
      // Diagnostics never influence the verdict's direction.
    }
  }

  /** Run one analysis stage for a plan against one signal and policy. */
  async function analyzePlan(
    execution: Execution,
    plan: AnalyzedPlan,
    { signal, policy }: { signal: AbortSignal; policy: PolicyLike },
  ): Promise<{ analysis: unknown; evidence: unknown }> {
    const analysis = plan.kind === 'command' ? await analyzer.analyze(plan.unit, { signal }) : plan.analysis
    noteAnalysisGaps(analysis)
    const evidence = await collectEvidence(analysis, {
      policy,
      signal,
      workspaceRoot: workspaceRootOf(ctx, execution),
      fsProvider: ctx.get('fs'),
      isProtectedPath,
    })
    return { analysis, evidence }
  }

  /**
   * Run one full pipeline for a required execution: analyze → evidence →
   * decide, then the bounded approval and the mandatory full revisit. Never
   * throws; returns { kind:'allow' } or { kind:'deny', decision }.
   */
  async function analyzeRequired(
    execution: Execution,
    firstPlan: AnalyzedPlan,
  ): Promise<{ kind: 'allow' } | { kind: 'deny'; decision: Verdict }> {
    const policy = readPolicy()
    const signal = AbortSignal.any(
      [lifetime.signal, execution.signal].filter((value): value is AbortSignal => Boolean(value)),
    )
    let first: { analysis: unknown; evidence: unknown }
    try {
      first = await analyzePlan(execution, firstPlan, { signal, policy })
    } catch {
      return {
        kind: 'deny',
        decision: fault(
          'ANALYSIS_UNAVAILABLE',
          'official syntax or target analysis failed; invocation refused. Check parser availability and valid syntax.',
        ),
      }
    }
    const verdict = normalizeVerdict(decide(first.evidence, policy))
    if (verdict.kind === 'deny') return { kind: 'deny', decision: renderVerdict(verdict) }
    if (verdict.kind === 'allow') return { kind: 'allow' }

    // Confirmation: plugin-owned bounded ask, then the mandatory full revisit.
    const askReason = renderVerdict(verdict)
    if (askReason.kind === 'deny') return { kind: 'deny', decision: askReason }
    const firstConfirm: ConfirmInfo = { ruleIds: ruleIdsOf(verdict), scope: verdict.scope }
    const budget = askBudget(policy)
    const startedAt = Date.now()
    // Set when a grant is granted; only a final allow turns it into a post-execute
    // confirmation record (a later deny must never leave a stale record behind).
    let confirmedGrant: ConfirmedGrant | null = null
    const finishAllow = (): { kind: 'allow' } => {
      if (confirmedGrant) confirmationRecords.set(execution, confirmedGrant)
      return { kind: 'allow' }
    }
    const grant = await askOnce(
      execution,
      askReason.reason as string,
      budget,
      [lifetime.signal, execution.signal],
      policy,
      firstConfirm,
    )
    if (!grant.granted)
      return { kind: 'deny', decision: renderVerdict({ ...verdict, kind: 'deny', reason: grant.reason }) }
    confirmedGrant = {
      ruleIds: firstConfirm.ruleIds,
      scope: firstConfirm.scope,
      channel: grant.channel,
      policy: grant.policy,
    }
    if (signal.aborted || lifetime.signal.aborted) {
      return { kind: 'deny', decision: fault('ANALYSIS_CANCELLED', 'invocation cancelled before dispatch.') }
    }

    // Post-approval full revisit: fresh planning (re-reads manifests), fresh
    // analysis (re-reads script sources the command may consume), a freshly
    // read live policy, fresh evidence, fresh verdict. Every stage failure is
    // a bounded refusal, never a silent continuation.
    async function revisitOnce(): Promise<{
      aborted?: true
      changed?: true
      faulted?: true
      analysis?: unknown
      evidence?: unknown
      verdict?: Verdict
    }> {
      const revisitPolicy = readPolicy()
      const revisitSignal = AbortSignal.any(
        [lifetime.signal, execution.signal].filter((value): value is AbortSignal => Boolean(value)),
      )
      if (revisitSignal.aborted) {
        return { aborted: true }
      }
      const revisitPlan = await planExecution(ctx, execution, { parsePatch })
      if (revisitPlan.kind === 'skip') return { changed: true }
      if (revisitPlan.kind === 'fault') return { faulted: true }
      const stage = await analyzePlan(execution, revisitPlan, { signal: revisitSignal, policy: revisitPolicy })
      return { ...stage, verdict: normalizeVerdict(decide(stage.evidence, revisitPolicy)) }
    }

    function denyCancel(): { kind: 'deny'; decision: Verdict } {
      return { kind: 'deny', decision: fault('ANALYSIS_CANCELLED', 'invocation cancelled before dispatch.') }
    }
    function denyScopeChanged(): { kind: 'deny'; decision: Verdict } {
      return {
        kind: 'deny',
        decision: fault(
          'GUARD_SCOPE_CHANGED',
          'the confirmed scope, analyzed operations, or target set changed between approval and dispatch (script contents or manifest may have changed); invocation refused. Re-issue a fresh invocation with the current, verified scope.',
        ),
      }
    }

    let previous: { analysis: unknown; evidence: unknown; verdict: Verdict } = {
      analysis: first.analysis,
      evidence: first.evidence,
      verdict,
    }
    for (let round = 1; round <= 2; round += 1) {
      let revisit: {
        aborted?: true
        changed?: true
        faulted?: true
        analysis?: unknown
        evidence?: unknown
        verdict?: Verdict
      }
      try {
        revisit = await revisitOnce()
      } catch {
        return {
          kind: 'deny',
          decision: fault('GUARD_RECHECK_FAILED', 'the post-approval re-check failed; invocation refused.'),
        }
      }
      if (revisit.aborted) return denyCancel()
      if (revisit.changed) return denyScopeChanged()
      if (revisit.faulted) {
        return {
          kind: 'deny',
          decision: fault(
            'GUARD_RECHECK_FAILED',
            'the re-check could not plan the invocation anymore; invocation refused.',
          ),
        }
      }
      if (revisit.verdict!.kind === 'deny') return { kind: 'deny', decision: renderVerdict(revisit.verdict!) }
      if (analysisSemantics(previous.analysis) !== analysisSemantics(revisit.analysis)) return denyScopeChanged()
      if (scopeChanged(previous.verdict, revisit.verdict!, previous.evidence, revisit.evidence))
        return denyScopeChanged()
      if (revisit.verdict!.kind === 'allow') return finishAllow()
      // Still a confirmation: an already-granted identical scope proceeds; a
      // NEW requirement is re-asked strictly inside the remaining total wait,
      // and after that second grant the check runs once more above (round 2).
      if (ruleSignature(previous.verdict) === ruleSignature(revisit.verdict)) {
        return finishAllow()
      }
      if (round === 2) {
        return {
          kind: 'deny',
          decision: fault(
            'GUARD_REAPPROVAL_UNRESOLVED',
            'a further changed confirmation appeared after the bounded re-approval; invocation refused. Re-issue a fresh invocation to confirm the current scope.',
          ),
        }
      }
      const remaining = budget - (Date.now() - startedAt)
      if (remaining <= 0) {
        return {
          kind: 'deny',
          decision: renderVerdict({ ...revisit.verdict!, kind: 'deny', reason: APPROVAL_DENIALS.budget }),
        }
      }
      const reAsk = renderVerdict(revisit.verdict!)
      if (reAsk.kind === 'deny') return { kind: 'deny', decision: reAsk }
      const reConfirm: ConfirmInfo = { ruleIds: ruleIdsOf(revisit.verdict), scope: revisit.verdict!.scope }
      const reGrant = await askOnce(
        execution,
        reAsk.reason as string,
        remaining,
        [lifetime.signal, execution.signal],
        policy,
        reConfirm,
      )
      if (!reGrant.granted)
        return { kind: 'deny', decision: renderVerdict({ ...revisit.verdict!, kind: 'deny', reason: reGrant.reason }) }
      confirmedGrant = {
        ruleIds: reConfirm.ruleIds,
        scope: reConfirm.scope,
        channel: reGrant.channel,
        policy: reGrant.policy,
      }
      if (lifetime.signal.aborted || execution.signal?.aborted) return denyCancel()
      previous = { analysis: revisit.analysis, evidence: revisit.evidence, verdict: revisit.verdict! }
    }
    return finishAllow()
  }

  ctx.effect(() =>
    ctx.on('tools/pre-execute', async (execution: Execution, next: () => Promise<unknown>): Promise<unknown> => {
      // Issue #9 self-protection: a plugin_manager call that would weaken, disable,
      // remove or replace dsh-guardrails itself is confirmed once through the human
      // channel (fail-closed when none exists). This branch is independent of the
      // analysis pipeline and of every configuration switch; every other call keeps
      // the pre-existing behavior below unchanged.
      if (execution && execution.name === 'plugin_manager') {
        const weaken = classifyPluginManagerCall(execution.arguments)
        if (weaken) {
          const outcome = await handleSelfProtect(execution, weaken)
          if (outcome.kind === 'deny') return { kind: 'deny', reason: outcome.reason }
          return next()
        }
      }
      let required: boolean
      try {
        required = requiresAnalysis(ctx, execution)
      } catch {
        required = true
      }
      if (!required) return next()
      let decision: { kind: string; decision?: Verdict }
      try {
        const plan = await planExecution(ctx, execution, { parsePatch })
        decision =
          plan.kind === 'skip'
            ? { kind: 'allow' }
            : plan.kind === 'fault'
              ? { kind: 'deny', decision: fault(plan.code, plainFaultDetail(plan.code, plan.reason)) }
              : await analyzeRequired(execution, plan)
      } catch {
        // Parser/evidence diagnostics may embed source text; report only the category.
        decision = {
          kind: 'deny',
          decision: fault(
            'ANALYSIS_UNAVAILABLE',
            'official syntax or target analysis failed; invocation refused. Check parser availability and valid syntax.',
          ),
        }
      }
      if (decision.kind !== 'allow') {
        const denial = renderFaultIfNeeded(
          decision.decision ?? fault('ANALYSIS_UNAVAILABLE', 'analysis failed; invocation refused.'),
        )!
        completed.set(execution, { kind: 'deny', reason: denial.reason })
        return { kind: 'deny', reason: denial.reason }
      }
      if (lifetime.signal.aborted) {
        const denial = renderFaultIfNeeded(fault('ANALYSIS_DISPOSED', 'guardrails was unloaded during analysis.'))!
        completed.set(execution, { kind: 'deny', reason: denial.reason })
        return { kind: 'deny', reason: denial.reason }
      }
      if (execution.signal?.aborted) {
        const denial = renderFaultIfNeeded(fault('ANALYSIS_CANCELLED', 'invocation cancelled before dispatch.'))!
        completed.set(execution, { kind: 'deny', reason: denial.reason })
        return { kind: 'deny', reason: denial.reason }
      }
      completed.set(execution, { kind: 'allow' })
      return next()
    }),
  )

  /**
   * Post-execute structured notice: one human confirmation of a guarded call is
   * surfaced to the model as an additional user message. Only an accepted result
   * for an execution that actually carried a recorded confirmation gets the
   * notice; an ordinary allow never does. A read removes the record so the same
   * execution cannot inject the notice twice.
   */
  ctx.effect(() =>
    ctx.on(
      'tools/post-execute',
      async (execution: Execution, result: unknown, next: () => Promise<unknown>): Promise<unknown> => {
        const downstream = await next()
        const record = confirmationRecords.get(execution)
        if (!record) return downstream
        confirmationRecords.delete(execution)
        // Only a real, accepted dispatch gets the notice: a downstream block or an
        // error result (for example a later policy denial) must not claim "allowed ONCE".
        const typedDownstream = downstream as { kind?: unknown; additionalContexts?: unknown } | null | undefined
        if (
          !typedDownstream ||
          typedDownstream.kind !== 'accept' ||
          (result as { isError?: unknown } | null | undefined)?.isError === true
        )
          return downstream
        const notice = confirmationNotice(record)
        const contexts = Array.isArray(typedDownstream.additionalContexts) ? typedDownstream.additionalContexts : []
        return { ...typedDownstream, additionalContexts: [notice, ...contexts] }
      },
    ),
  )

  ctx.effect(() =>
    ctx.tools.guard((execution: Execution): unknown => {
      let required: boolean
      try {
        required = requiresAnalysis(ctx, execution)
      } catch {
        return {
          reason: renderFaultIfNeeded(
            fault('ANALYSIS_UNAVAILABLE', 'front-door classification failed at the final guard; invocation refused.'),
          )!.reason,
        }
      }
      // Design skips carry no analyzed capability and pass untouched; a required
      // execution without a completed analysis is a bounded fault (an early skip
      // of a required analysis can never grant dispatch).
      if (!required) return undefined
      if (lifetime.signal.aborted) {
        return {
          reason: renderFaultIfNeeded(fault('ANALYSIS_DISPOSED', 'guardrails was unloaded during analysis.'))!.reason,
        }
      }
      if (execution.signal?.aborted) {
        return { reason: renderFaultIfNeeded(fault('ANALYSIS_CANCELLED', 'invocation cancelled.'))!.reason }
      }
      // A completed decision is consumed exactly once: reading removes the
      // entry, so the same execution can never reuse an earlier verdict on a
      // second dispatch attempt (a second attempt hits the bounded fault below).
      const result = completed.get(execution)
      completed.delete(execution)
      if (!result) {
        return {
          reason: renderFaultIfNeeded(
            fault(
              'ANALYSIS_MISSING',
              'guardrails has no completed analysis for this exact invocation; dispatch refused.',
            ),
          )!.reason,
        }
      }
      if (result.kind === 'allow') return undefined
      return {
        reason: result.reason ?? renderFaultIfNeeded(fault('APPROVAL_CANCELLED', 'no one-time authorization.'))!.reason,
      }
    }),
  )

  return { completed, lifetime }
}

/** Strip a synthesized fault's code prefix so the stable text stays single-sourced. */
function plainFaultDetail(code: string, reason: unknown): unknown {
  const prefix = `${code}: `
  return typeof reason === 'string' && reason.startsWith(prefix) ? reason.slice(prefix.length) : reason
}

/** Confirmed rule ids of one verdict, primary first, de-duplicated. */
function ruleIdsOf(verdict: Verdict | null | undefined): string[] {
  const ids = Array.isArray(verdict?.ruleIds) ? verdict!.ruleIds!.map(String) : []
  if (ids.length === 0 && typeof verdict?.ruleId === 'string' && verdict.ruleId) ids.push(verdict.ruleId)
  return [...new Set(ids)]
}

/** Localized `displayReason` for the approval card. Consumes the structured Scope of
 * the confirmation; returns undefined (and never throws) when the confirmation info is
 * missing or the summary would be empty, so the caller omits the field and the raw
 * `reason` (the audit fixed block) remains authoritative. */
export function displayReasonOf(confirmInfo: unknown): { en: string; zh: string } | undefined {
  if (!confirmInfo || typeof confirmInfo !== 'object' || Array.isArray(confirmInfo)) return undefined
  const typed = confirmInfo as { ruleIds?: unknown; scope?: unknown }
  if (!Array.isArray(typed.ruleIds)) return undefined
  const scope = typed.scope
  if (scope !== undefined && (scope === null || typeof scope !== 'object' || Array.isArray(scope))) return undefined
  try {
    const summary = confirmSummary(scope, typed.ruleIds)
    if (
      !summary ||
      typeof summary.en !== 'string' ||
      summary.en === '' ||
      typeof summary.zh !== 'string' ||
      summary.zh === ''
    )
      return undefined
    return { en: summary.en, zh: summary.zh }
  } catch {
    return undefined
  }
}

const NOTICE_SCOPE_MAX = 240

/** `approval`/`question` → the card that showed the prompt; anything else verbatim. */
function noticeChannelLabel(channel: unknown): string {
  if (channel === 'approval') return 'approval-card'
  if (channel === 'question') return 'question-card'
  return typeof channel === 'string' && channel !== '' ? channel : 'unknown'
}

/** Human single-paragraph scope for the notice; omitted when the recorded structured
 * scope is empty or uncaptured. Rendered from the Scope object the confirmation
 * authorized — never parsed back from display text. */
function noticeScopeText(record: ConfirmedGrant | null | undefined, ruleIds: string[]): string {
  const scope = record?.scope
  if (!scope || typeof scope !== 'object' || Array.isArray(scope) || Object.keys(scope).length === 0) return ''
  let summary = ''
  try {
    summary = confirmSummary(scope, ruleIds).en
  } catch {
    summary = ''
  }
  const text = typeof summary === 'string' ? summary.replace(/\s+/g, ' ').trim() : ''
  if (text === '' || text === 'not captured') return ''
  return text.length > NOTICE_SCOPE_MAX ? `${text.slice(0, NOTICE_SCOPE_MAX)}…` : text
}

/** The structured user message that carries the confirmation notice to the model. */
function confirmationNotice(record: ConfirmedGrant | null | undefined): Record<string, unknown> {
  const ruleIds = Array.isArray(record?.ruleIds) ? record!.ruleIds : []
  const lines = [
    '[Guardrails] Approved once for this call; this approval is not reusable.',
    `rule=${ruleIds.join(',')}`,
    'confirmed_by=answerer',
    `channel=${noticeChannelLabel(record?.channel)}`,
  ]
  const scope = noticeScopeText(record, ruleIds)
  if (scope) lines.push(`scope=${scope}`)
  lines.push('this_call_only=yes')
  const text = lines.join('\n')
  const summary = ruleIds.length > 0 ? `Guardrails confirmation (${ruleIds.join(',')})` : 'Guardrails confirmation'
  return {
    id: randomUUID(),
    role: 'user',
    content: [{ type: 'text', text }],
    source: { kind: 'dsh-guardrails', form: 'notice', summary },
  }
}

/** Bounded, non-throwing message extraction for teardown logging. */
function safeMessage(error: unknown): string {
  try {
    return error instanceof Error ? error.message : String(error)
  } catch {
    return 'unprintable error'
  }
}
