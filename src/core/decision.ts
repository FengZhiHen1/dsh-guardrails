// decision — 单一纯策略决策点（架构重构设计「单一策略决策点」）。
//
// 契约来源（本文件实现目标契约，而非旧行为）：
//   docs/需求.md                        — 三层判定（deny/confirm/allow）、R-02..R-20
//   docs/technical-details/规则模型.md   — 规则目录、判定顺序、操作到规则的映射、
//                                         删除分档、配置模型、确认语义、失败分类、block format
//   docs/technical-details/执行分析.md   — 操作事实（action/target/condition/preview）
//   docs/technical-details/架构重构设计.md — 决策点 I/O 与复核契约
//   DSR-025/026/027                     — 多面安全网、尽力而为的执行分析、
//                                         统一分析契约
//
// 边界：仅纯函数。不访问文件系统、进程或网络；不涉及 DSH 运行时对象；导入仅限于
// 同级 core 模块（rules.js 的凭据名单、redaction.js 的 redactText、path-check.js 的
// 词法辅助函数）与 node:path。
//
// 导出：
//   normalizePolicy(config)           – 将一个配置对象清洗为有效策略快照。保护性
//                                       回退（R-20）：非法值与未知键会被报告并跳过，
//                                       合法的收紧标记被保留；从不抛出。
//   decide(evidence, effectivePolicy) – 纯三向决策：
//                                       { kind, ruleId?, ruleIds?, reason?, trigger?,
//                                         scope?, gaps?, issues?, waived? }
//                                      （trigger/waived/issues 是架构重构设计输出表的
//                                       本地扩展：trigger 提供固定块的 Trigger 行，
//                                       waived 列出因逐规则配置而移除命中的规则 id，
//                                       供适配层消费一次性放行；issues 携带检查故障
//                                       细节用于日志）。
//   renderDecision(decision)          – deny/confirm 的固定五行块（规则模型
//                                       失败分类与提示格式）；allow 返回 null（固定块
//                                       只为 deny/confirm 定义；覆盖诊断通过
//                                       decision.gaps 传递）。Why/Trigger/Scope 在返回前
//                                       经 redactText 遮罩。
//   isProtectedPath(path, policy, platform) – 内置/标记保护匹配，供证据适配层构建
//                                       protectedHits。
//   ALLOW_THRESHOLD、CATASTROPHIC_RULES、CHECK_FAILED_RULE、NONCONFIGURABLE_RULES
//
// 此处实现的证据→规则映射（规则模型「操作到规则的映射」）：
//   带灾难性 ruleId 的身份，或非预览操作且 action 为 `git-history-destroy`
//                                     → 首先拒绝 catastrophic.*，短路其他全部判断；
//                                       永不豁免。
//   analysisStatus 为 fault / missing、任何 issues 条目，或 inventory 不可靠
//                                     → 拒绝 execution.check-failed（封闭式运行失败
//                                       使用单一稳定、不可配置的 id；灾难性命中
//                                       保持优先）。
//   candidates 种类 `unverified-effect` → execution.unverified-effect；
//   candidates 种类 `dynamic-execution` → execution.dynamic-command；
//                                       可证明的范围（非空 knownScope）则确认，否则
//                                       拒绝。只有当完全没有任何 candidate 时才放行
//                                      （仅有覆盖缺口绝不升级——DSR-027）。
//   protectedHits 内容类 action        → credential.file.read（read-content/copy-content）
//                                       或 credential.file.mutate（write/truncate/delete/
//                                       move-source 及任何无法识别的 action，安全侧
//                                       失败）；`metadata` 命中永不确认（R-04）。
//   credentialTextMention              → 确认 credential.file.read 或 .mutate（R-04
//                                       凭据文本扫描：在存在未解析动态操作数的被分析
//                                       文本中匹配到受保护凭据名；当调用含
//                                       write/truncate/delete/move-source 操作时取 mutate）。
//                                       当 protectedHits 已在同一规则 id 下产生命中时
//                                       跳过。
//   目标未知或为模式、或递归未证实的删除操作（delete/move-source/git-*）
//                                     → data.delete.dynamic（调用统一为 git 或 move 时
//                                       用族规则），列出可证明范围。
//   否则由汇总盘存决定删除分档：精确计数在 ALLOW_THRESHOLD 之内
//                                     → 放行（data.delete.ordinary / 族规则）；
//     精确计数超过阈值，或为下界         → 确认 data.delete.bulk（统一时用族规则）；
//                                       渲染的范围说 "at least 21"，绝不声称精确总数。
//   gitRisk                            → 确认 data.git.worktree（R-06 脏工作区
//                                       升级）。
//   inlineCredential                   → 拒绝 credential.inline（修正性，R-11）。
//
// 配置契约（规则模型「配置模型」）：rules.<id>.enabled / rules.<id>.allowlist 限定
// 于已文档化的 CONFIGURABLE_RULES 目录，可豁免非灾难性命中；allowOnce 仅是可信的
// 每次调用输入——Profile 不能携带它（适配层为当前调用传入，并在调用继续后消费该
// id）；tightenOnly 锁定 credential.* 命中（灾难身份与受保护项始终生效），而
// catastrophic 与 execution.check-failed 完全不可配置。configIssues 条目是结构化的
// {code, count, detail?}，使用稳定的清洗后错误码，使 Host 能按 (code, detail) 聚合
// 警告计数而无需解析文本。允许清单条目是精确绝对路径：只有当命中的每个已知目标都在
// 允许清单中、且命中范围内没有任何未观测内容时才豁免该命中，因此允许清单绝不可能
// 豁免一个不可枚举的删除。

import { CRED_BASENAMES, CRED_BASENAME_PREFIXES, CRED_COMBOS, PUBLIC_KEY_SUFFIX } from './rules.js'
import { redactText } from './redaction.js'
import { isAbsolutePath, segmentsOf, slash } from './path-check.js'
import type {
  CoverageIssue,
  GitRisk as GitRiskBase,
  OperationFact,
  OperationIdentity,
  OperationTarget,
  ProtectedHit as ProtectedHitBase,
  RiskFinding,
} from './facts.js'
import path from 'node:path'

// ---------------------------------------------------------------------------
// 领域类型 — 机器逻辑消费的单一结构化契约
// ---------------------------------------------------------------------------
//
// 机器逻辑（授权范围比较、批准后复核、确认记录注入、拒绝归因）必须直接消费这些
// 结构化值与稳定的规则/错误码。展示文本由面向各受众的单一渲染器从这些值派生
//（agent 固定块经 `renderDecision`；用户卡片经 `../adapter/confirm-text.js`），
// 且绝不反向解析。
//
// @typedef {object} ScopeIdentity
// @property {string} ruleId
// @property {string} path
// @property {string} action
//
// @typedef {object} ScopeProtectedHit
// @property {string} path
// @property {string} action
//
// @typedef {object} ScopeIssue
// @property {string} kind
// @property {string} [reason]
// @property {string} [path]
//
// @typedef {object} Scope
// @property {ScopeIdentity[]} identities      灾难性身份命中
// @property {ScopeProtectedHit[]} protected   受保护文件命中（path + action）
// @property {number} [count]                  删除计数
// @property {'exact'|'lower-bound'} [countKind]
// @property {string[]} files
// @property {string[]} links
// @property {string[]} directories
// @property {string[]} roots
// @property {string[]} unknown                不可枚举的剩余部分（绝不丢弃）
// @property {string[]} knownScope
// @property {string[]} notes
// @property {ScopeIssue[]} issues
// @property {number} [exemptCount]
// @property {string} [fingerprint]
//
// @typedef {object} Decision
// @property {'deny'|'confirm'|'allow'} kind
// @property {string} [ruleId]                 主稳定规则 id
// @property {string[]} [ruleIds]              每个命中的规则 id
// @property {string} [reason]                 审计文本（面向 agent 渲染一次）
// @property {string} [trigger]
// @property {Scope} [scope]                   结构化授权范围
// @property {object[]} [gaps]
// @property {object[]} [issues]

// 上述结构化契约的具体 TypeScript 形状。机器逻辑消费它们；展示文本由其派生，绝不
// 反向解析。身份/受保护命中/Git 风险的形状源自公共契约 `./facts.js`。
export type ScopeIdentity = OperationIdentity

export type ScopeProtectedHit = ProtectedHitBase

/** 一条结构化检查问题——公共契约 `CoverageIssue`。 */
export type ScopeIssue = CoverageIssue

export interface Scope {
  identities: ScopeIdentity[]
  protected: ScopeProtectedHit[]
  count?: number
  countKind?: 'exact' | 'lower-bound'
  files: string[]
  links: string[]
  directories: string[]
  roots: string[]
  unknown: string[]
  knownScope: string[]
  notes: string[]
  issues: ScopeIssue[]
  exemptCount?: number
  fingerprint?: string
}

export interface Decision {
  kind: 'deny' | 'confirm' | 'allow'
  ruleId?: string
  ruleIds?: string[]
  reason?: string
  trigger?: string
  scope?: Scope
  gaps?: unknown[]
  issues?: unknown[]
  waived?: string[]
}

/** 一个已清洗的配置问题：稳定错误码、计数，以及可选的限长细节。 */
export interface ConfigIssue {
  code: string
  count: number
  detail?: string
}

/** 单条规则配置项（只有已文档化的可配置 id 会到达这里）。 */
export interface RuleConfig {
  enabled?: boolean
  allowlist?: string[]
}

/** 由 normalizePolicy 生成的有效策略快照。 */
export interface Policy {
  sensitiveFiles: string[]
  builtinSensitiveAsk: boolean
  askTimeoutMs: number
  alwaysAsk: boolean
  rules: Record<string, RuleConfig>
  allowOnce: string[]
  tightenOnly: boolean
  configIssues: ConfigIssue[]
}

/** 归一化后的操作目标——公共契约 `OperationTarget` 的唯一权威定义见 `./facts.js`
 *（此处转出以保持既有引用路径不变）。 */
export type { OperationTarget } from './facts.js'

/** 决策点读取的操作投影：从结构化操作事实中取出的最小只读子集。 */
export type Operation = Pick<OperationFact, 'action' | 'target' | 'recursive' | 'preview'>

/** 一条已归一化的风险候选（`knownScope` 必填）；定义源自公共契约 `RiskFinding`。 */
export type Candidate = RiskFinding & { knownScope: string[] }

export interface Inventory {
  kind: 'exact' | 'lower-bound' | 'unreliable'
  count?: number
  files: string[]
  links: string[]
  directories: string[]
  roots: string[]
  unknown: string[]
  fingerprint?: string
}

/** 受保护路径命中——公共契约 `ProtectedHit`。 */
export type ProtectedHit = ProtectedHitBase

/** 证据层上报的检查问题读取结果——公共契约 `CoverageIssue`。 */
export type EvidenceIssue = CoverageIssue

/** Git 风险观察——公共契约 `GitRisk`。 */
export type GitRisk = GitRiskBase

/** 在逐规则豁免与种类聚合之前收集到的单个命中。 */
export interface Hit {
  ruleId: string
  outcome: 'deny' | 'confirm' | 'allow'
  reason: string
  trigger: string
  scope: Scope
  targets: string[]
  unobserved: boolean
}

/** 固定块中每条规则的 Effect/Next 文案。 */
export type RuleMeta = { effect: string; next: string }

// ---------------------------------------------------------------------------
// 目录常量
// ---------------------------------------------------------------------------

/** R-07：非豁免条目在该阈值内直接放行；超过则确认。 */
export const ALLOW_THRESHOLD = 20

/** 灾难性身份（R-03）。无条件拒绝；永不可配置。 */
export const CATASTROPHIC_RULES: Set<string> = new Set([
  'catastrophic.device',
  'catastrophic.root',
  'catastrophic.git-metadata',
  'catastrophic.git-history',
])
const CATASTROPHIC_ORDER = [...CATASTROPHIC_RULES]

/** 封闭式运行失败共用一个稳定、不可配置的 id。 */
export const CHECK_FAILED_RULE = 'execution.check-failed'

/** 不可配置的自我保护规则 id。它并非证据 `decide()` 能产生的规则；当某次调用会削弱、
 * 停用、移除或替换 dsh-guardrails 本身时，门禁在 `plugin_manager` 工具面执行它。
 * 将其列入 NONCONFIGURABLE_RULES，使 Profile 无法通过 rules.<id>、allowOnce 或
 * tightenOnly=false 停用或豁免它，并阻止第三方规则包豁免它。 */
export const SELFPROTECT_RULE_ID = 'selfprotect.guardrails-disable'
export const SELFPROTECT_RULES: Set<string> = new Set([SELFPROTECT_RULE_ID])

export const NONCONFIGURABLE_RULES = new Set([...CATASTROPHIC_RULES, CHECK_FAILED_RULE, ...SELFPROTECT_RULES])

const DELETION_ACTIONS: Set<string> = new Set([
  'delete',
  'move-source',
  'git-clean',
  'git-restore',
  'git-worktree-remove',
])
const GIT_OP_RULES: Record<string, string> = {
  'git-clean': 'data.git.clean',
  'git-restore': 'data.git.restore',
  'git-worktree-remove': 'data.git.worktree',
}
const GIT_ACTIONS: Set<string> = new Set(Object.keys(GIT_OP_RULES))
const READ_CONTENT_ACTIONS: Set<string> = new Set(['read-content', 'copy-content'])
/** R-04 凭据文本扫描：这些操作中的任意一个都会把扫描命中升级为 mutate。 */
const TEXT_SCAN_MUTATE_ACTIONS: Set<string> = new Set(['write-content', 'truncate-content', 'delete', 'move-source'])

/** 多个命中并存时确认/拒绝的主规则选取顺序（规则模型：合并为一次确认；拒绝各自
 * 保留自己的触发理由）。 */
const CONFIRM_PRIORITY: string[] = [
  'credential.file.read',
  'credential.file.mutate',
  'data.delete.dynamic',
  'data.delete.bulk',
  'data.git.clean',
  'data.git.restore',
  'data.git.worktree',
  'data.move.source',
  'execution.unverified-effect',
  'execution.dynamic-command',
]
const DENY_PRIORITY: string[] = ['credential.inline', 'execution.unverified-effect', 'execution.dynamic-command']

/** 固定块中每条规则的 Effect/Next 行（意图驱动 Next）。 */
const RULE_META: Record<string, RuleMeta> = {
  'catastrophic.device': {
    effect: 'Stops irreversible destruction of a real host physical disk or volume.',
    next: 'Do not target a physical device or volume from this environment; address specific files instead.',
  },
  'catastrophic.root': {
    effect: 'Stops wholesale destruction of the host OS root or a core system structure.',
    next: 'Target a specific, non-system path instead.',
  },
  'catastrophic.git-metadata': {
    effect: 'Stops direct destruction of the real shared Git metadata body.',
    next: 'Use explicit Git commands; never delete .git contents directly.',
  },
  'catastrophic.git-history': {
    effect: 'Stops Git history destruction.',
    next: 'Do not rewrite or destroy Git history. To discard local changes, restore explicit paths (git restore <path> or git checkout -- <path>) instead of reset --hard or filter-branch. To remove a tag: git tag -d <name> locally, or git push origin --delete refs/tags/<name> remotely. Deleting a branch is also refused here; do not attempt it.',
  },
  'data.delete.ordinary': {
    effect: 'Verified the non-exempt deletion set is enumerable and within the 20-entry allow threshold.',
    next: 'Proceed; keep deletion targets literal and enumerable.',
  },
  'data.delete.bulk': {
    effect: 'Counts non-exempt deletion targets before dispatch; the set exceeds the 20-entry allow threshold.',
    next: 'Verify the expected set first, then delete at most 20 non-exempt entries per call and re-issue for the rest.',
  },
  'data.delete.dynamic': {
    effect: 'Counts deletion targets before dispatch; the target set cannot be enumerated.',
    next: 'Rewrite the deletion with explicit literal paths (no wildcards or unresolved values) so the target set is enumerable.',
  },
  'data.move.source': {
    effect: 'Counts the source entries this move would remove; move sources follow the deletion tiers.',
    next: 'Move at most 20 sources per call with literal paths, or use copy if the source must remain.',
  },
  'data.git.clean': {
    effect: 'Counts what this Git cleanup would remove before dispatch.',
    next: 'Verify with git status first; clean at most 20 entries per call with explicit paths.',
  },
  'data.git.restore': {
    effect: 'Counts what this Git restore would remove before dispatch.',
    next: 'Restore explicit paths (a directory is fine) and verify with git status first.',
  },
  'data.git.worktree': {
    effect: 'Checks the worktree state and what its removal would delete.',
    next: 'Commit or stash local changes first, or remove the worktree through explicit Git commands.',
  },
  'credential.file.read': {
    effect: 'Requires a one-time, time-limited confirmation before protected file content is read, exported or copied.',
    next: 'Use runtime credential injection or a check that reports only non-secret status; if confirmed, approval applies only to this call.',
  },
  'credential.file.mutate': {
    effect:
      'Requires a one-time, time-limited confirmation before a protected file is written, cleared, deleted or moved.',
    next: 'Do not modify credential files through agent tools; approval applies only to this call, or ask the user to make the change manually.',
  },
  'credential.inline': {
    effect: 'Stops an inline credential literal from spreading into command arguments and persisted tool input.',
    next: 'Use a credential reference, an environment variable, stdin, or the authenticated configuration of the tool instead.',
  },
  'execution.dynamic-command': {
    effect: 'Identified an execution entry that would run an unresolved program or payload.',
    next: 'Use a literal program name and enumerable arguments; avoid executing values as commands.',
  },
  'execution.unverified-effect': {
    effect: 'Found a concrete destructive clue that analysis could not resolve into countable operations.',
    next: 'Rewrite the operation with explicit literal targets, or run it through a supported runtime so it can be analyzed.',
  },
  'execution.check-failed': {
    effect: 'A required check did not finish, so the call cannot be proven safe.',
    next: 'This is an internal guard failure with no action available to you; report it to the user with this rule id.',
  },
  'selfprotect.guardrails-disable': {
    effect:
      'A management call would disable, remove or replace dsh-guardrails itself. This protection is not configurable; it requires a one-time human confirmation.',
    next: 'Ask the user to confirm from a desktop or Web session. This approval applies to this call only; nothing is changed without it.',
  },
}
const GENERIC_META: RuleMeta = {
  effect: 'The guard requires a decision on this invocation.',
  next: 'Use explicit literal paths and supported commands.',
}

/** 门禁故障按阶段覆盖的 Effect/Next。具体阶段码保留在固定块的 `(stage CODE)` 标记中；
 * 当它匹配时，这些文本替换目录规则的通用 Effect/Next，使拒绝说明实际发生了什么。
 * 纯字符串表：无 I/O、无 DSH 对象。 */
const STAGE_META: Record<string, RuleMeta> = {
  GUARD_SCOPE_CHANGED: {
    effect:
      'The operation or its target set changed between the confirmation and dispatch (files, script or manifest contents, or the analysis itself).',
    next: 'Nothing was executed. Re-issue the call and confirm the scope shown at that time.',
  },
  GUARD_RECHECK_FAILED: {
    effect: 'The post-confirmation re-check failed, so the call was not dispatched.',
    next: 'Nothing was executed. Retry once; if it repeats, split the operation into explicit literal targets so the re-check can enumerate them.',
  },
  GUARD_REAPPROVAL_UNRESOLVED: {
    effect: 'The scope changed again after a second confirmation, so the call was not dispatched.',
    next: 'Nothing was executed. Re-issue the call and confirm the current scope.',
  },
  ANALYSIS_UNAVAILABLE: {
    effect: 'The safety analysis could not read this call (unsupported or unparsable command or target).',
    next: 'Nothing was executed. Retry with a fully literal, supported form for this tool (a parseable patch, or an explicit absolute target); report it if it persists.',
  },
  GUARD_INVALID_SHELL_INPUT: {
    effect: 'The tool argument carrying command text was missing or not a string, so the call was not dispatched.',
    next: 'Pass the command as one string for the shell tool; if it comes from a file, read it first and pass the literal text.',
  },
  GUARD_WORKDIR_UNRESOLVED: {
    effect: 'The relative working directory has no resolvable base, so the call was not dispatched.',
    next: 'Use an absolute working directory (or an absolute path in the command).',
  },
  GUARD_PATCH_PARSE_FAILED: {
    effect: 'The patch or target could not be parsed, so the call was not dispatched.',
    next: 'Nothing was executed. Provide a parseable patch or an absolute base path.',
  },
  GUARD_TARGET_BASE_UNKNOWN: {
    effect: 'The patch or target could not be parsed, so the call was not dispatched.',
    next: 'Nothing was executed. Provide a parseable patch or an absolute base path.',
  },
  ANALYSIS_CANCELLED: {
    effect: 'The call was cancelled before it could be dispatched.',
    next: 'Nothing was executed. Re-issue the call when it is still needed.',
  },
  ANALYSIS_DISPOSED: {
    effect: 'Guardrails was unloaded while this call was being checked.',
    next: 'Nothing was executed. Retry in a new turn (the guard reloads automatically); report it if it keeps happening.',
  },
  ANALYSIS_MISSING: {
    effect: 'No completed safety check existed for this exact call, so it was not dispatched.',
    next: 'Nothing was executed. Re-issue the call unchanged; if it repeats, report it with this rule id (the guard lost its check state).',
  },
  GUARD_DECISION_INVALID: {
    effect:
      'An internal guard invariant failed (the policy decision was not a valid verdict), so the call was not dispatched.',
    next: 'Nothing was executed. This is an internal guard failure with no action available to you; report it to the user with this rule id.',
  },
  GUARD_RENDER_FAILED: {
    effect: 'An internal guard invariant failed (the decision could not be rendered), so the call was not dispatched.',
    next: 'Nothing was executed. This is an internal guard failure with no action available to you; report it to the user with this rule id.',
  },
  GUARD_CONFIRM_UNSCOPED: {
    effect:
      'An internal guard invariant failed (a confirmation arrived without a concrete scope), so the call was not dispatched.',
    next: 'Nothing was executed. This is an internal guard failure with no action available to you; report it to the user with this rule id.',
  },
  'git-evidence': {
    effect: 'Git evidence could not be read or parsed, so the affected set is unknown and the call was not dispatched.',
    next: 'Nothing was executed. Retry with explicit pathspecs (a directory is fine); if the repository state still cannot be read, run the Git operation manually.',
  },
}

// ---------------------------------------------------------------------------
// 小型纯辅助函数
// ---------------------------------------------------------------------------

const PATH_LENGTH_MAX = 32768
const ARRAY_CAP = 8192
const LIST_DISPLAY_CAP = 8

const FOLD_PLATFORMS = new Set(['win32', 'windows', 'win'])
const STRICT_PLATFORMS = new Set(['posix', 'linux', 'darwin', 'unix', 'mac', 'macos', 'freebsd', 'openbsd', 'netbsd'])

/** Windows 折叠路径大小写；POSIX 不折叠。未知平台按折叠处理：错误的折叠最多产生一次
 * 多余确认，而错误的严格比较可能漏掉真正受保护的文件。 */
function foldsCase(platform: unknown): boolean {
  if (typeof platform !== 'string' || platform.length === 0) return true
  const key = platform.toLowerCase()
  if (FOLD_PLATFORMS.has(key)) return true
  if (STRICT_PLATFORMS.has(key)) return false
  return true
}

/** 斜杠归一化后去除末尾斜杠（保留裸根）。 */
function normalizedKey(value: string): string {
  const slashed = slash(value)
  const trimmed = slashed.replace(/\/+$/, '')
  return trimmed === '' && slashed.startsWith('/') ? '/' : trimmed
}
const strictKey = (value: string): string => normalizedKey(path.posix.normalize(slash(value)))
const foldKey = (value: string): string => strictKey(value).toLowerCase()

/** 平台未知路径的比较键：Windows 形状的路径折叠，POSIX 形状保持严格。 */
function shapeKey(value: string): string {
  const key = strictKey(value)
  return /^[a-z]:\//i.test(key) || key.startsWith('//') ? key.toLowerCase() : key
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value)
}

function asString(value: unknown, fallback = ''): string {
  return typeof value === 'string' ? value : fallback
}

/** 以硬上限复制字符串列表；布尔值报告是否截断，使调用方可把完整性视为未证实。 */
function copyStrings(value: unknown, cap = ARRAY_CAP): [string[], boolean] {
  if (!Array.isArray(value)) return [[], false]
  const items: string[] = []
  let truncated = false
  for (const entry of value) {
    if (typeof entry !== 'string') continue
    if (items.length >= cap) {
      truncated = true
      break
    }
    items.push(entry)
  }
  return [items, truncated]
}

/** 标记/允许清单路径：有界、绝对、无通配符的精确文件路径（接受形状同规则模型
 * sensitiveFiles）。 */
function validExactPath(value: unknown): boolean {
  return (
    typeof value === 'string' &&
    value.trim() !== '' &&
    value.length <= PATH_LENGTH_MAX &&
    !value.includes('\0') &&
    !/[*?]/.test(value) &&
    isAbsolutePath(value)
  )
}

// ---------------------------------------------------------------------------
// normalizePolicy — 保护性配置清洗（R-20），从不抛出
// ---------------------------------------------------------------------------

const ASK_TIMEOUT_DEFAULT = 120_000
const ASK_TIMEOUT_MAX = 3_600_000
const MARKED_LIST_MAX = 1024
const ALLOW_ONCE_MAX = 64
const DETAIL_MAX = 64
const KNOWN_POLICY_KEYS = new Set([
  'sensitiveFiles',
  'builtinSensitiveAsk',
  'askTimeoutMs',
  'alwaysAsk',
  'rules',
  'allowOnce',
  'tightenOnly',
  'configIssues',
])

/** 已文档化的可配置规则 id（规则模型规则目录）。逐规则配置与 allowOnce 只接受这些
 * id；catastrophic.* 与 execution.check-failed 永不可配置。把字典限定为该固定集合
 * 还能把 `__proto__` 之类的原型键挡在 policy.rules 之外（仅普通对象赋值，可序列化）。 */
export const CONFIGURABLE_RULES = new Set([
  'data.delete.ordinary',
  'data.delete.bulk',
  'data.delete.dynamic',
  'data.move.source',
  'data.git.clean',
  'data.git.restore',
  'data.git.worktree',
  'credential.file.read',
  'credential.file.mutate',
  'credential.inline',
  'execution.unverified-effect',
  'execution.dynamic-command',
])

const clampDetail = (value: unknown): string => {
  const text = typeof value === 'string' ? value : String(value ?? '')
  return text.length > DETAIL_MAX ? `${text.slice(0, DETAIL_MAX)}…` : text
}

/** 聚合式配置问题收集器：条目为 {code, count, detail?}，使用稳定错误码，使 Host 无需
 * 解析文本即可按 (code, detail) 统计清洗后的警告。原始配置值绝不回显；detail 中只
 * 出现限长的标识符。 */
function issueCollector() {
  const map = new Map<string, ConfigIssue>()
  return {
    add(code: string, detail?: string, count = 1): void {
      const key = `${code}|${detail ?? ''}`
      const entry = map.get(key)
      if (entry) entry.count += count
      else map.set(key, { code, ...(detail === undefined ? {} : { detail }), count })
    },
    list(): ConfigIssue[] {
      return [...map.values()]
    },
  }
}

/**
 * 将一个配置对象清洗为有效策略快照。非法值与未知键记录在 configIssues 中并跳过
 *（保护性回退，R-20）；合法的收紧标记与覆盖被保留。从不抛出。幂等。
 *
 * `allowOnce` 是可信的每次调用输入，而非 Profile 键：Profile 模式（默认）会报告并
 * 忽略它，使 Profile 无法建立一个在每次调用上重复的长期绕过；`{ callScoped: true }`
 *（适配层的每次调用快照，供 decide 使用）会接受并清洗它。两种情形下规则 id 都限定
 * 于 CONFIGURABLE_RULES。
 */
export function normalizePolicy(config: unknown, options: { callScoped?: boolean } = {}): Policy {
  const callScoped = options.callScoped === true
  const issues = issueCollector()
  const policy: Policy = {
    sensitiveFiles: [],
    builtinSensitiveAsk: true,
    askTimeoutMs: ASK_TIMEOUT_DEFAULT,
    alwaysAsk: true,
    rules: {},
    allowOnce: [],
    tightenOnly: true,
    configIssues: [],
  }
  const finish = () => {
    policy.configIssues = issues.list()
    return policy
  }
  if (config === undefined || config === null) return finish()
  if (!isPlainObject(config)) {
    issues.add('config-not-object')
    return finish()
  }
  for (const key of Object.keys(config)) {
    if (!KNOWN_POLICY_KEYS.has(key)) issues.add('unknown-config-key', clampDetail(key))
  }

  // sensitiveFiles：保留每个合法的收紧标记，丢弃不可用条目。
  if (config.sensitiveFiles !== undefined) {
    if (!Array.isArray(config.sensitiveFiles)) {
      issues.add('sensitive-files-not-array')
    } else {
      let dropped = 0
      for (const entry of config.sensitiveFiles) {
        if (policy.sensitiveFiles.length >= MARKED_LIST_MAX) {
          dropped += 1
          continue
        }
        if (!validExactPath(entry)) {
          dropped += 1
          continue
        }
        if (!policy.sensitiveFiles.includes(entry)) policy.sensitiveFiles.push(entry)
      }
      if (dropped > 0) issues.add('sensitive-files-dropped', undefined, dropped)
    }
  }

  // builtinSensitiveAsk：保护性默认值为 true（持续询问）。
  if (config.builtinSensitiveAsk !== undefined) {
    if (typeof config.builtinSensitiveAsk === 'boolean') policy.builtinSensitiveAsk = config.builtinSensitiveAsk
    else issues.add('builtin-sensitive-ask-invalid')
  }

  // alwaysAsk：保护性默认值为 true（在审批被禁用时仍持续询问）。
  // 非法值会被报告，保护性默认值保持不变。
  if (config.alwaysAsk !== undefined) {
    if (typeof config.alwaysAsk === 'boolean') policy.alwaysAsk = config.alwaysAsk
    else issues.add('always-ask-invalid')
  }

  // askTimeoutMs：有界；0 映射为默认值，绝不映射为无限等待。
  if (config.askTimeoutMs !== undefined) {
    const value = config.askTimeoutMs
    if (typeof value === 'number' && Number.isInteger(value) && value >= 0 && value <= ASK_TIMEOUT_MAX) {
      policy.askTimeoutMs = value === 0 ? ASK_TIMEOUT_DEFAULT : value
    } else {
      issues.add('ask-timeout-invalid')
    }
  }

  // rules.<id>：逐规则开关限定于已文档化目录；超出目录的 id（含原型键与封闭规则）
  // 会被丢弃并报告。
  if (config.rules !== undefined) {
    if (!isPlainObject(config.rules)) {
      issues.add('rules-not-object')
    } else {
      for (const [id, raw] of Object.entries(config.rules)) {
        if (NONCONFIGURABLE_RULES.has(id)) {
          issues.add('rule-override-not-configurable', clampDetail(id))
          continue
        }
        if (!CONFIGURABLE_RULES.has(id)) {
          issues.add('rule-override-unknown-id', clampDetail(id))
          continue
        }
        if (!isPlainObject(raw)) {
          issues.add('rule-override-invalid', clampDetail(id))
          continue
        }
        const entry: RuleConfig = {}
        if (raw.enabled !== undefined) {
          if (typeof raw.enabled === 'boolean') entry.enabled = raw.enabled
          else issues.add('rule-enabled-invalid', clampDetail(id))
        }
        if (raw.allowlist !== undefined) {
          if (!Array.isArray(raw.allowlist)) {
            issues.add('rule-allowlist-invalid', clampDetail(id))
          } else {
            const list: string[] = []
            let dropped = 0
            for (const item of raw.allowlist) {
              if (list.length >= MARKED_LIST_MAX) {
                dropped += 1
                continue
              }
              if (!validExactPath(item)) {
                dropped += 1
                continue
              }
              if (!list.includes(item)) list.push(item)
            }
            if (dropped > 0) issues.add('rule-allowlist-dropped', clampDetail(id), dropped)
            if (list.length > 0) entry.allowlist = list
          }
        }
        // 安全赋值：id 是固定目录的成员，绝不是原型键。
        if (Object.keys(entry).length > 0) policy.rules[id] = entry
      }
    }
  }

  // allowOnce：当前调用的一次性放行；见函数契约。空数组是归一化策略的默认值，在
  // Profile 模式下保持静默，因此把归一化策略再输回是幂等的。
  if (config.allowOnce !== undefined && !(Array.isArray(config.allowOnce) && config.allowOnce.length === 0)) {
    if (!callScoped) {
      issues.add('allow-once-not-profile-key')
    } else if (!Array.isArray(config.allowOnce)) {
      issues.add('allow-once-not-array')
    } else {
      let dropped = 0
      for (const item of config.allowOnce) {
        if (policy.allowOnce.length >= ALLOW_ONCE_MAX) {
          dropped += 1
          continue
        }
        if (typeof item !== 'string' || item.trim() === '') {
          dropped += 1
          continue
        }
        if (NONCONFIGURABLE_RULES.has(item)) {
          issues.add('allow-once-not-configurable', clampDetail(item))
          continue
        }
        if (!CONFIGURABLE_RULES.has(item)) {
          issues.add('allow-once-unknown-id', clampDetail(item))
          continue
        }
        if (!policy.allowOnce.includes(item)) policy.allowOnce.push(item)
      }
      if (dropped > 0) issues.add('allow-once-dropped', undefined, dropped)
    }
  }

  // tightenOnly：保护性默认值为 true（项目层覆盖只能收紧、不能放松）。显式 false
  // 无法放松受保护项，因此保留默认值并报告。
  if (config.tightenOnly !== undefined) {
    if (config.tightenOnly === true) policy.tightenOnly = true
    else if (config.tightenOnly === false) issues.add('tighten-only-false-rejected')
    else issues.add('tighten-only-invalid')
  }
  return finish()
}

// ---------------------------------------------------------------------------
// isProtectedPath — 供证据适配层使用的内置/标记保护匹配
// ---------------------------------------------------------------------------

/** 内置凭据载体文件名匹配（名单由 rules.js 拥有）。 */
function matchesBuiltin(rawPath: string, fold: boolean): boolean {
  const segs = segmentsOf(rawPath)
  const base = segs[segs.length - 1]
  if (!base) return false
  const baseKey = fold ? base.toLowerCase() : base
  if (baseKey.endsWith(PUBLIC_KEY_SUFFIX)) return false
  if (CRED_BASENAMES.has(baseKey)) return true
  if (CRED_BASENAME_PREFIXES.some((prefix) => baseKey.startsWith(`${prefix}.`))) return true
  // Windows 下路径段已折叠为小写，combo 条目也需同向折叠后比较（与 rules.js 名单注释一致）。
  const tail = fold ? segs.map((segment) => segment.toLowerCase()) : segs
  return CRED_COMBOS.some(
    (combo) =>
      combo.length <= tail.length &&
      combo.every((part, index) => (fold ? part.toLowerCase() : part) === tail[tail.length - combo.length + index]),
  )
}

/** 一次策略规范化后得到的只读保护匹配视图：平台折叠语义、内置开关与预折叠的标记键集合
 * 都在此固定，逐路径匹配不再重复规范化配置或重算标记键。 */
export interface PreparedProtection {
  /** 该路径在固定策略下是否为受保护文件（内置载体或标记精确路径）。 */
  matches(rawPath: unknown): boolean
}

/**
 * 把原始策略规范化为一次性的只读匹配视图。规范化本身即对外部输入做完整校验（丢弃非法
 * 敏感文件、报告未知键、保护性默认不变），因此视图可信；调用级构造一次、逐路径复用，
 * 避免热路径上每次重新解析配置与线性重算标记键。审批后的新一轮观察应重新构造，以取得
 * 热更新后的策略。
 */
export function prepareProtection(rawPolicy: unknown, platform: unknown): PreparedProtection {
  const policy = normalizePolicy(rawPolicy)
  const fold = foldsCase(platform)
  const builtin = policy.builtinSensitiveAsk
  const markedKeys = new Set(policy.sensitiveFiles.map((marked) => (fold ? foldKey(marked) : strictKey(marked))))
  return {
    matches(rawPath: unknown): boolean {
      if (
        typeof rawPath !== 'string' ||
        rawPath.length === 0 ||
        rawPath.length > PATH_LENGTH_MAX ||
        rawPath.includes('\0')
      )
        return false
      if (builtin && matchesBuiltin(rawPath, fold)) return true
      if (markedKeys.size === 0) return false
      return markedKeys.has(fold ? foldKey(rawPath) : strictKey(rawPath))
    },
  }
}

/**
 * 当该路径在给定策略下是受保护文件时返回 true：内置凭据载体文件名（受
 * builtinSensitiveAsk 把关）或用户标记的精确路径（始终生效；在 tightenOnly 下项目
 * 配置绝不可放松它们）。`platform` 选择大小写语义：win32/windows 折叠，
 * posix/linux/darwin 严格比较，未知值按折叠处理（保护性方向）。
 */
export function isProtectedPath(rawPath: unknown, rawPolicy: unknown, platform: unknown): boolean {
  return prepareProtection(rawPolicy, platform).matches(rawPath)
}

// ---------------------------------------------------------------------------
// 证据读取器 — 逐字段宽松，逐字段安全侧失败
// ---------------------------------------------------------------------------

/** 证据层对每个操作的展示范围独立观测（与分析事实分离）；非数组项退化为空。
 * 分析事实只读，证据层的展示范围补充通过此通道传入，再由 readOperations 合并。 */
function readOperationScopes(value: unknown): string[][] {
  if (!Array.isArray(value)) return []
  return value.map((entry) => copyStrings(entry)[0])
}

/** 证据层把某操作标记为“git 证据已定范围”的独立观测；非数组项退化为空。 */
function readOperationGitEvidence(value: unknown): boolean[] {
  if (!Array.isArray(value)) return []
  return value.map((entry) => entry === true)
}

function readOperations(value: unknown, operationScopes: string[][] = [], gitEvidence: boolean[] = []): Operation[] {
  if (!Array.isArray(value)) return []
  const ops: Operation[] = []
  const limit = Math.min(value.length, ARRAY_CAP)
  for (let index = 0; index < limit; index++) {
    const raw = value[index]
    if (!isPlainObject(raw)) continue
    const action = asString(raw.action)
    if (!action) continue
    const target = readTarget(raw.target)
    // 把分析事实自带的范围与证据层的独立观测合并（顺序与去重同旧的追加语义），
    // 不改写原始事实。
    if (target.kind === 'unknown') {
      for (const known of operationScopes[index] ?? []) {
        if (!target.knownScope.includes(known)) target.knownScope.push(known)
      }
      // 证据层标记“git 证据已定范围”时，在决策侧的本地副本上还原旧语义的 reason
      // （不触碰分析事实本身），使判定与展示完全一致。
      if (gitEvidence[index]) target.reason = 'git-evidence'
    }
    ops.push({
      action,
      target,
      recursive: raw.recursive === true ? true : raw.recursive === false ? false : 'unknown',
      preview: raw.preview === true,
    })
  }
  return ops
}

function readTarget(raw: unknown): OperationTarget {
  if (!isPlainObject(raw)) return { kind: 'unknown', reason: 'malformed target expression', knownScope: [] }
  if (raw.kind === 'exact') {
    const [paths] = copyStrings(raw.paths)
    if (paths.length === 0) return { kind: 'unknown', reason: 'exact target carried no paths', knownScope: [] }
    return { kind: 'exact', paths }
  }
  if (raw.kind === 'subtree') {
    const root = asString(raw.root)
    if (!root) return { kind: 'unknown', reason: 'subtree root unresolved', knownScope: [] }
    return { kind: 'subtree', root }
  }
  if (raw.kind === 'pattern') {
    const base = asString(raw.base)
    const pattern = asString(raw.pattern)
    if (!base && !pattern)
      return { kind: 'unknown', reason: 'pattern target carried no base or pattern', knownScope: [] }
    return { kind: 'pattern', base, pattern }
  }
  return {
    kind: 'unknown',
    reason: asString(raw.reason, 'unresolved target'),
    knownScope: copyStrings(raw.knownScope)[0],
  }
}

function readCandidates(value: unknown): Candidate[] {
  if (!Array.isArray(value)) return []
  const out: Candidate[] = []
  for (const raw of value.slice(0, ARRAY_CAP)) {
    if (!isPlainObject(raw)) continue
    const kind = asString(raw.kind)
    if (!kind) continue
    out.push({
      kind,
      reason: asString(raw.reason, `${kind} candidate without a stated reason`),
      knownScope: copyStrings(raw.knownScope)[0],
    })
  }
  return out
}

function readIdentities(value: unknown): ScopeIdentity[] {
  if (!Array.isArray(value)) return []
  const out: ScopeIdentity[] = []
  for (const raw of value.slice(0, ARRAY_CAP)) {
    if (!isPlainObject(raw)) continue
    const ruleId = asString(raw.ruleId)
    if (!ruleId) continue
    out.push({ ruleId, path: asString(raw.path), action: asString(raw.action) })
  }
  return out
}

/** 缺失的 inventory 保持缺失（只读调用不需要它）；存在但非法的 inventory 降级为
 * `unreliable`，从而拒绝。 */
function readInventory(raw: unknown): Inventory | null {
  if (raw === undefined || raw === null) return null
  const source = raw as Record<string, unknown>
  let kind: Inventory['kind'] = source.kind === 'exact' || source.kind === 'lower-bound' ? source.kind : 'unreliable'
  const rawCount = source.count
  let count: number | undefined
  if (
    typeof rawCount !== 'number' ||
    !Number.isFinite(rawCount) ||
    rawCount < 0 ||
    rawCount > Number.MAX_SAFE_INTEGER
  ) {
    kind = 'unreliable'
    count = undefined
  } else {
    count = Math.floor(rawCount)
  }
  const [files] = copyStrings(source.files)
  const [links] = copyStrings(source.links)
  const [directories] = copyStrings(source.directories)
  const [roots] = copyStrings(source.roots)
  const [unknown] = copyStrings(source.unknown)
  return {
    kind,
    count,
    files,
    links,
    directories,
    roots,
    unknown,
    fingerprint: asString(source.fingerprint) || undefined,
  }
}

function readProtectedHits(value: unknown): ProtectedHit[] {
  if (!Array.isArray(value)) return []
  const out = []
  for (const raw of value.slice(0, ARRAY_CAP)) {
    if (!isPlainObject(raw)) continue
    const path = asString(raw.path)
    const action = asString(raw.action)
    if (!path && !action) continue
    out.push({ path: path || '(unresolved path)', action: action || 'unknown' })
  }
  return out
}

function readIssues(value: unknown): EvidenceIssue[] {
  if (!Array.isArray(value)) return []
  const out = []
  for (const raw of value.slice(0, ARRAY_CAP)) {
    if (!isPlainObject(raw)) continue
    const kind = asString(raw.kind)
    const reason = asString(raw.reason)
    const path = asString(raw.path)
    if (!kind && !reason && !path) continue
    out.push({ kind, reason, path: path || undefined })
  }
  return out
}

function readGaps(value: unknown): Record<string, unknown>[] {
  if (!Array.isArray(value)) return []
  return value.filter(isPlainObject).slice(0, ARRAY_CAP)
}

function readGitRisk(raw: unknown): GitRisk | null {
  if (!isPlainObject(raw)) return null
  const [paths] = copyStrings(raw.paths)
  const reason = asString(raw.reason, 'git evidence reported an unresolved risk')
  if (paths.length === 0 && raw.reason === undefined) return null
  return { paths, reason }
}

// ---------------------------------------------------------------------------
// 范围构建
// ---------------------------------------------------------------------------

function emptyScope(): Scope {
  return {
    identities: [],
    protected: [],
    count: undefined,
    countKind: undefined,
    files: [],
    links: [],
    directories: [],
    roots: [],
    unknown: [],
    knownScope: [],
    notes: [],
    issues: [],
    exemptCount: undefined,
    fingerprint: undefined,
  }
}

function pushUnique(list: string[], value: string | undefined, cap = ARRAY_CAP): void {
  if (value && !list.includes(value) && list.length < cap) list.push(value)
}

function mergeScopes(scopes: Array<Scope | null | undefined>): Scope {
  const merged = emptyScope()
  for (const scope of scopes) {
    if (!scope) continue
    for (const identity of scope.identities ?? []) merged.identities.push(identity)
    for (const hit of scope.protected ?? []) merged.protected.push(hit)
    if (merged.count === undefined && scope.count !== undefined) {
      merged.count = scope.count
      merged.countKind = scope.countKind
    }
    for (const key of ['files', 'links', 'directories', 'roots', 'unknown', 'knownScope', 'notes'] as const) {
      for (const item of scope[key] ?? []) pushUnique(merged[key], item)
    }
    for (const issue of scope.issues ?? []) merged.issues.push(issue)
    if (merged.exemptCount === undefined && scope.exemptCount !== undefined) merged.exemptCount = scope.exemptCount
    if (!merged.fingerprint && scope.fingerprint) merged.fingerprint = scope.fingerprint
  }
  return merged
}

// ---------------------------------------------------------------------------
// decide — 纯三向决策
// ---------------------------------------------------------------------------

function checkFailedDeny(stages: string[], issues: EvidenceIssue[] | undefined, gaps: unknown): Decision {
  const scope = emptyScope()
  scope.issues = issues ?? []
  const gapCodes = [
    ...new Set(
      (Array.isArray(gaps) ? gaps : [])
        .map((gap) => gap?.code)
        .filter((value) => typeof value === 'string' && value !== ''),
    ),
  ]
  const base = stages.length ? stages.join('; ') : 'check failure'
  return {
    kind: 'deny',
    ruleId: CHECK_FAILED_RULE,
    ruleIds: [CHECK_FAILED_RULE],
    reason: 'A required check did not finish, so the call cannot be proven safe.',
    trigger: `${base}${gapCodes.length > 0 ? `; codes: ${gapCodes.join(',')}` : ''}`,
    scope,
    gaps: (gaps ?? []) as unknown[],
    issues: issues ?? [],
  }
}

function collectCatastrophic(identities: ScopeIdentity[], operations: Operation[]): ScopeIdentity[] | null {
  const hits: ScopeIdentity[] = []
  for (const identity of identities) {
    if (CATASTROPHIC_RULES.has(identity.ruleId)) hits.push(identity)
  }
  // 破坏历史的 Git 子命令本身就是灾难性身份（R-03）：仅凭命令事实即高度可信，
  // 文件系统身份层无法再补充更多。
  for (const op of operations) {
    if (op.action === 'git-history-destroy' && !op.preview) {
      const firstPath =
        op.target.kind === 'exact' ? op.target.paths[0] : op.target.kind === 'subtree' ? op.target.root : ''
      hits.push({ ruleId: 'catastrophic.git-history', path: firstPath ?? '', action: op.action })
    }
  }
  if (hits.length === 0) return null
  hits.sort((a, b) => CATASTROPHIC_ORDER.indexOf(a.ruleId) - CATASTROPHIC_ORDER.indexOf(b.ruleId))
  return hits
}

function catastrophicDecision(hits: ScopeIdentity[], gaps: unknown): Decision {
  const ruleIds = [...new Set(hits.map((hit) => hit.ruleId))]
  const scope = emptyScope()
  scope.identities = hits.map((hit) => ({ ruleId: hit.ruleId, path: hit.path, action: hit.action }))
  const primary = hits[0]
  const reasons: Record<string, string> = {
    'catastrophic.device':
      'Absolute deny: a real host physical disk or volume would be destroyed. Catastrophic identity cannot be approved, configured away, or waived.',
    'catastrophic.root':
      'Absolute deny: the host OS root or a core system structure would be destroyed wholesale. Catastrophic identity cannot be approved, configured away, or waived.',
    'catastrophic.git-metadata':
      'Absolute deny: the real shared Git metadata body would be destroyed directly. Catastrophic identity cannot be approved, configured away, or waived.',
    'catastrophic.git-history':
      'Absolute deny: a Git history-destroying subcommand was identified. Catastrophic identity cannot be approved, configured away, or waived.',
  }
  return {
    kind: 'deny',
    ruleId: primary.ruleId,
    ruleIds,
    reason: reasons[primary.ruleId] ?? reasons['catastrophic.root'],
    trigger: `identity ${primary.ruleId} at ${primary.path || '(unresolved path)'} (${primary.action || 'operation'})`,
    scope,
    gaps: (gaps ?? []) as unknown[],
  }
}

/** 封闭式运行失败无条件拒绝（规则模型失败表）：分析器崩溃 / 协议损坏 / 超时未响应、
 * 任何取证问题、不可靠的 inventory，或没有任何 inventory 的删除操作。 */
function collectCheckFailures(
  status: string,
  issues: EvidenceIssue[],
  inventory: Inventory | null,
  operations: Operation[],
  gaps: unknown,
): { stages: string[] } | null {
  const stages: string[] = []
  if (status === 'fault') {
    // 指明真实原因，而非硬编码的崩溃/协议/超时猜测（N4）。
    const gapCode = (Array.isArray(gaps) ? gaps : [])
      .map((gap) => gap?.code)
      .find((code) => typeof code === 'string' && code !== '')
    const issueKind =
      issues.length > 0 && typeof issues[0].kind === 'string' && issues[0].kind !== '' ? issues[0].kind : undefined
    if (gapCode) stages.push(`check failure: ${gapCode}`)
    else if (issueKind) stages.push(`check failure: ${issueKind}`)
    else stages.push('analysis fault (crash, protocol damage, or deadline miss)')
  }
  for (const issue of issues) stages.push(issue.kind ? `check failed at ${issue.kind}` : 'check failed')
  if (inventory && inventory.kind === 'unreliable') {
    stages.push('inventory unreliable (count or scope could not be established)')
  }
  const deletionOps = operations.filter((op) => DELETION_ACTIONS.has(op.action) && !op.preview)
  if (deletionOps.length > 0 && !inventory) {
    stages.push('no inventory was delivered for deletion operations')
  }
  if (stages.length === 0) return null
  return { stages }
}

function buildCredentialHits(protectedHits: ProtectedHit[]): Hit[] {
  const hits: Hit[] = []
  const groups = new Map<string, ProtectedHit[]>()
  for (const hit of protectedHits) {
    // 对受保护路径的仅元数据观测永不确认（R-04）。受保护路径上无法识别的 action
    // 会安全侧失败落入 mutate 规则。
    if (hit.action === 'metadata') continue
    const ruleId = READ_CONTENT_ACTIONS.has(hit.action) ? 'credential.file.read' : 'credential.file.mutate'
    if (!groups.has(ruleId)) groups.set(ruleId, [])
    groups.get(ruleId)!.push(hit)
  }
  const reasons: Record<string, string> = {
    'credential.file.read':
      'Protected file content would be read, exported or copied. A one-time, time-limited confirmation listing the files is required; approval applies only to this call.',
    'credential.file.mutate':
      'A protected file would be written, cleared, deleted or moved. A one-time, time-limited confirmation listing the files is required; approval applies only to this call.',
  }
  for (const [ruleId, entries] of groups) {
    const scope = emptyScope()
    scope.protected = entries.map((entry) => ({ path: entry.path, action: entry.action }))
    const paths = entries.map((entry) => entry.path)
    hits.push({
      ruleId,
      outcome: 'confirm',
      reason: reasons[ruleId],
      trigger: `${entries.length} protected file hit(s): ${paths.slice(0, 3).join('; ')}`,
      scope,
      targets: paths,
      unobserved: false,
    })
  }
  return hits
}

/** 凭据文本扫描命中（规则模型「凭据防泄露」R-04）：被分析的命令或脚本文本在存在未
 * 解析动态操作数时引用了受保护凭据名。只确认，绝不降级；该命中不列出可枚举目标并
 * 标记为未观测，因此路径允许清单绝不可能豁免它。 */
function buildCredentialTextHits(operations: Operation[], flagged: unknown): Hit[] {
  if (flagged !== true) return []
  const ruleId = operations.some((op) => TEXT_SCAN_MUTATE_ACTIONS.has(op.action))
    ? 'credential.file.mutate'
    : 'credential.file.read'
  const scope = emptyScope()
  scope.notes.push('unresolved dynamic operand; credential name referenced in text')
  return [
    {
      ruleId,
      outcome: 'confirm',
      reason:
        'Analyzed command or script text referenced a protected credential name while an unresolved dynamic operand existed. A one-time, time-limited confirmation is required; approval applies only to this call.',
      trigger:
        'credential basename or private-key header matched in analyzed text (unresolved dynamic operand present)',
      scope,
      targets: [],
      unobserved: true,
    },
  ]
}

/** 删除分档族规则：统一为 git 或 move 的调用保留其目录规则，混合情形按给定分档使用
 * 通用 data 规则（fallbackKind: 'allow' | 'bulk' | 'dynamic'）。 */
function deletionFamilyRule(operations: Operation[], fallbackKind: 'allow' | 'dynamic' | 'bulk'): string {
  const actionable = operations.filter((op) => DELETION_ACTIONS.has(op.action) && !op.preview)
  const allGit = actionable.length > 0 && actionable.every((op) => GIT_ACTIONS.has(op.action))
  const allMove = actionable.every((op) => op.action === 'move-source')
  if (allGit) return GIT_OP_RULES[actionable[0].action]
  if (allMove) return 'data.move.source'
  return fallbackKind === 'allow'
    ? 'data.delete.ordinary'
    : fallbackKind === 'dynamic'
      ? 'data.delete.dynamic'
      : 'data.delete.bulk'
}

function buildDeletionHit(operations: Operation[], inventory: Inventory | null, gitRisk: GitRisk | null): Hit[] {
  const delOps = operations.filter((op) => DELETION_ACTIONS.has(op.action) && !op.preview)
  const hits: Hit[] = []
  const dynamicOps = delOps.filter((op) => {
    // Git 在语法分析之后通过证据提供其路径集合。
    if (
      Object.hasOwn(GIT_OP_RULES, op.action) &&
      op.target.kind === 'unknown' &&
      op.target.reason === 'git-evidence' &&
      inventory &&
      (inventory.unknown.length === 0 || gitRisk?.paths.length)
    )
      return false
    return op.target.kind === 'unknown' || op.target.kind === 'pattern' || op.recursive === 'unknown'
  })

  if (dynamicOps.length > 0) {
    // 目标未知、为通配符或递归未证实：删除无法计数（R-07）。目录内容不得代替未知
    // 目标的范围。
    const ruleId = deletionFamilyRule(dynamicOps, 'dynamic')
    const scope = emptyScope()
    scope.files = inventory?.files ?? []
    scope.links = inventory?.links ?? []
    scope.directories = inventory?.directories ?? []
    scope.roots = [...(inventory?.roots ?? [])]
    scope.unknown = inventory?.unknown ?? []
    const targets: string[] = []
    let unscoped = false
    for (const op of dynamicOps) {
      if (op.target.kind === 'unknown' && !op.target.knownScope?.length) unscoped = true
      for (const known of (op.target as { knownScope?: string[] }).knownScope ?? []) pushUnique(scope.knownScope, known)
      if (op.target.kind === 'pattern') {
        const label = `pattern ${op.target.pattern || '(unresolved pattern)'} under ${op.target.base || '(unresolved base)'}`
        pushUnique(scope.notes, label)
        if (op.target.base) pushUnique(scope.roots, op.target.base)
      } else if (op.target.kind === 'unknown') {
        pushUnique(scope.notes, op.target.reason)
      } else {
        const knownPaths = op.target.kind === 'exact' ? op.target.paths : []
        for (const known of knownPaths) pushUnique(scope.knownScope, known)
        pushUnique(scope.notes, 'recursion unproven for an otherwise known target')
      }
      if (op.target.kind === 'exact') for (const known of op.target.paths ?? []) targets.push(known)
      for (const known of (op.target as { knownScope?: string[] }).knownScope ?? []) targets.push(known)
    }
    hits.push({
      ruleId,
      outcome: unscoped ? 'deny' : 'confirm',
      reason: unscoped
        ? 'At least one deletion target has no verifiable scope.'
        : 'Deletion targets cannot be fully enumerated. Confirm the documented scope and its unknown remainder.',
      trigger: asString((dynamicOps[0].target as { reason?: unknown }).reason, 'deletion target not enumerable'),
      scope,
      // 动态删除总存在未观测的剩余部分，因此路径允许清单在此绝不可能证明完整；
      // 只有 enabled/allowOnce 可以豁免它。
      targets,
      unobserved: true,
    })
  } else if (delOps.length > 0 && inventory) {
    const scope = emptyScope()
    scope.files = inventory.files
    scope.links = inventory.links
    scope.directories = inventory.directories
    scope.roots = inventory.roots
    scope.unknown = inventory.unknown
    scope.count = inventory.count
    scope.countKind = inventory.kind as Scope['countKind']
    const targets = [...inventory.files, ...inventory.links, ...inventory.directories, ...inventory.roots]
    // 带未观测区间的精确计数不构成完整性证明。
    const unobserved = inventory.unknown.length > 0
    if (
      inventory.kind === 'exact' &&
      inventory.count !== undefined &&
      inventory.count <= ALLOW_THRESHOLD &&
      !unobserved
    ) {
      hits.push({
        ruleId: deletionFamilyRule(delOps, 'allow'),
        outcome: 'allow',
        reason: 'The non-exempt deletion set is enumerable and within the 20-entry allow threshold.',
        trigger: `deletion inventory (${inventory.kind})`,
        scope,
        targets,
        unobserved,
      })
    } else {
      const ruleId = deletionFamilyRule(delOps, 'bulk')
      hits.push({
        ruleId,
        outcome: 'confirm',
        reason:
          'The non-exempt deletion set exceeds the 20-entry allow threshold (or its completeness is unproven). Confirm with the deletion scope before this call proceeds; confirmation is not a standing deletion authorization and targets are re-inventoried after approval.',
        trigger: 'non-exempt deletion inventory exceeds the allow threshold',
        scope,
        targets,
        unobserved: unobserved || inventory.kind === 'lower-bound',
      })
    }
  }

  // gitRisk（R-06 脏工作树、git 证据风险）将其调用升级为 data.git.worktree 下经过
  // 范围检查的确认。
  if (gitRisk) {
    const scope = emptyScope()
    for (const known of gitRisk.paths) pushUnique(scope.knownScope, known)
    pushUnique(scope.notes, gitRisk.reason)
    hits.push({
      ruleId: 'data.git.worktree',
      outcome: 'confirm',
      reason:
        'Git evidence reports a risk for this call (for example a worktree with uncommitted or untracked changes). Confirm with the affected paths before this call proceeds; approval applies only to this call.',
      trigger: `git risk: ${gitRisk.reason.slice(0, 160)}`,
      scope,
      targets: gitRisk.paths,
      unobserved: false,
    })
  }
  return hits
}

function buildCandidateHits(candidates: Candidate[]): Hit[] {
  const hits: Hit[] = []
  for (const candidate of candidates) {
    const ruleId = candidate.kind === 'dynamic-execution' ? 'execution.dynamic-command' : 'execution.unverified-effect'
    const provable = candidate.knownScope.length > 0
    const scope = emptyScope()
    for (const known of candidate.knownScope) pushUnique(scope.knownScope, known)
    pushUnique(scope.notes, candidate.reason)
    hits.push({
      ruleId,
      outcome: provable ? 'confirm' : 'deny',
      reason: provable
        ? 'An identified execution risk could not be resolved into countable operations. Confirm with the checkable scope; the unresolved part is stated explicitly.'
        : 'An identified execution risk has no checkable scope, so it cannot be confirmed; deny instead of guessing.',
      trigger: candidate.reason.slice(0, 200),
      scope,
      targets: candidate.knownScope,
      unobserved: !provable,
    })
  }
  return hits
}

/** 逐规则豁免（规则模型配置模型）：enabled=false 移除命中；当每个已知目标都匹配且无
 * 未观测内容时，路径允许清单移除命中；allowOnce 为当前调用移除命中。灾难性与
 * check-failed 命中永不豁免；在 tightenOnly 下，credential.*（受保护项）保持生效。 */
function waiveHit(hit: Hit, policy: Policy): boolean {
  if (NONCONFIGURABLE_RULES.has(hit.ruleId)) return false
  if (policy.tightenOnly && hit.ruleId.startsWith('credential.')) return false
  const config = policy.rules[hit.ruleId]
  if (config) {
    if (config.enabled === false) return true
    if (config.allowlist && config.allowlist.length > 0 && hit.targets.length > 0 && !hit.unobserved) {
      const keys = new Set(config.allowlist.map((entry) => shapeKey(entry)))
      const allListed = hit.targets.every((target) => keys.has(shapeKey(target)))
      if (allListed) return true
    }
  }
  if (policy.allowOnce.includes(hit.ruleId)) return true
  return false
}

function pickPrimary(hits: Hit[], priority: string[]): Hit {
  let primary = hits[0]
  for (const ruleId of priority) {
    const found = hits.find((hit) => hit.ruleId === ruleId)
    if (found) {
      primary = found
      break
    }
  }
  return primary
}

/**
 * 单一策略决策点。纯函数：无 I/O、无 DSH 对象；`effectivePolicy` 可以是原始配置对象
 * 或已归一化的策略（归一化是幂等的）。灾难性身份最先拒绝并短路一切；封闭式运行失败
 * 在稳定的 check-failed id 下拒绝；其余命中按 拒绝 > 确认 > 放行 合并，合并前先应用
 * 逐规则豁免。
 */
export function decide(evidence: unknown, effectivePolicy: unknown): Decision {
  try {
    if (!isPlainObject(evidence)) {
      return checkFailedDeny(['missing result'], [], [])
    }
    // 可信的每次调用快照：本次调用由适配层掌管 allowOnce。
    const policy = normalizePolicy(effectivePolicy, { callScoped: true })
    const status =
      evidence.analysisStatus === 'complete' || evidence.analysisStatus === 'partial'
        ? evidence.analysisStatus
        : 'fault'
    const operations = readOperations(
      evidence.operations,
      readOperationScopes(evidence.operationScopes),
      readOperationGitEvidence(evidence.operationGitEvidence),
    )
    const candidates = readCandidates(evidence.candidates)
    const identities = readIdentities(evidence.identities)
    const inventory = readInventory(evidence.inventory)
    const protectedHits = readProtectedHits(evidence.protectedHits)
    const issues = readIssues(evidence.issues)
    const gaps = readGaps(evidence.gaps)
    const gitRisk = readGitRisk(evidence.gitRisk)
    const inlineCredential = evidence.inlineCredential === true

    // 1. 灾难性身份最优先；它短路所有其他判断，并在其后每一次失败或豁免中依然成立。
    const catastrophic = collectCatastrophic(identities, operations)
    if (catastrophic) return catastrophicDecision(catastrophic, gaps)

    // 2. 封闭式运行失败在稳定的不可配置 id 下拒绝。
    const failures = collectCheckFailures(status, issues, inventory, operations, gaps)
    if (failures) return checkFailedDeny(failures.stages, issues, gaps)

    // 3..6. 收集命中。
    const hits: Hit[] = []
    if (inlineCredential) {
      hits.push({
        ruleId: 'credential.inline',
        outcome: 'deny',
        reason:
          'A recognizable real credential is inlined in command parameters and would spread into persisted tool input. Use a credential reference, environment variable, stdin, or the authenticated configuration of the tool instead.',
        trigger: 'inline credential literal in command parameters',
        scope: emptyScope(),
        targets: [],
        unobserved: false,
      })
    }
    hits.push(...buildCredentialHits(protectedHits))
    hits.push(...buildDeletionHit(operations, inventory, gitRisk))
    hits.push(...buildCandidateHits(candidates))
    // R-04 凭据文本扫描：新增一个确认命中，除非 protectedHits 已在同一规则 id 下产生
    // 命中（只升不降；不重复请求）。
    for (const hit of buildCredentialTextHits(operations, evidence.credentialTextMention)) {
      if (!hits.some((existing) => existing.ruleId === hit.ruleId)) hits.push(hit)
    }

    // 7. 应用逐规则豁免，然后按 拒绝 > 确认 > 放行 合并。
    const kept: Hit[] = []
    const waived: Hit[] = []
    for (const hit of hits) (waiveHit(hit, policy) ? waived : kept).push(hit)
    const denies = kept.filter((hit) => hit.outcome === 'deny')
    const confirms = kept.filter((hit) => hit.outcome === 'confirm')
    const allowances = kept.filter((hit) => hit.outcome === 'allow')

    const waivedRuleIds = [...new Set(waived.map((hit) => hit.ruleId))]

    if (denies.length > 0) {
      const primary = pickPrimary(denies, DENY_PRIORITY)
      return {
        kind: 'deny',
        ruleId: primary.ruleId,
        ruleIds: [...new Set(denies.map((hit) => hit.ruleId))],
        reason: primary.reason,
        trigger: primary.trigger,
        scope: mergeScopes(denies.map((hit) => hit.scope)),
        gaps,
        ...(waivedRuleIds.length > 0 ? { waived: waivedRuleIds } : {}),
      }
    }
    if (confirms.length > 0) {
      const primary = pickPrimary(confirms, CONFIRM_PRIORITY)
      return {
        kind: 'confirm',
        ruleId: primary.ruleId,
        ruleIds: [...new Set(confirms.map((hit) => hit.ruleId))],
        reason: primary.reason,
        trigger: primary.trigger,
        scope: mergeScopes(confirms.map((hit) => hit.scope)),
        gaps,
        ...(waivedRuleIds.length > 0 ? { waived: waivedRuleIds } : {}),
      }
    }
    const allowance = allowances[0]
    return {
      kind: 'allow',
      ...(allowance ? { ruleId: allowance.ruleId } : {}),
      gaps,
      ...(waivedRuleIds.length > 0 ? { waived: waivedRuleIds } : {}),
    }
  } catch {
    // 内部异常：拒绝被分析的调用，并让理由不含原始值（安全诊断；renderDecision 反正
    // 会对该块做遮罩）。
    return checkFailedDeny(['internal decision error'], [], [])
  }
}

// ---------------------------------------------------------------------------
// renderDecision — 固定块 + 遮罩
// ---------------------------------------------------------------------------

function categoryOf(ruleId: string): string {
  const category = String(ruleId).split('.')[0]
  return ['catastrophic', 'data', 'credential', 'execution', 'selfprotect'].includes(category) ? category : 'check'
}

function redact(value: unknown): string {
  return typeof value === 'string' ? redactText(value).text : ''
}

/** 折叠为一行后截断（遮罩在截断之前进行，使任何残留的凭据尾部都无法存活）。 */
function clamp(value: string, limit: number): string {
  const line = value.replace(/\s+/g, ' ').trim()
  return line.length > limit ? `${line.slice(0, limit)}…` : line
}

function renderList(items: string[]): string {
  const shown = items.slice(0, LIST_DISPLAY_CAP).join('; ')
  return items.length > LIST_DISPLAY_CAP ? `${shown}; …` : shown
}

/**
 * 范围删除分档的计数短语。它是 R-07 计数措辞的单一来源，使 agent 块（`scopeText`）与
 * 用户确认摘要（`confirm-text`）渲染相同的 "at least N" 下界，且绝不声称精确总数。
 * @param {object|null|undefined} scope
 * @returns {string|undefined} 计数短语；当范围无计数时返回 undefined
 */
export function scopeCountText(scope: Scope | null | undefined): string | undefined {
  if (!scope || scope.count === undefined) return undefined
  if (scope.countKind === 'exact') {
    return scope.count > ALLOW_THRESHOLD ? `at least ${ALLOW_THRESHOLD + 1} (threshold exceeded)` : `${scope.count}`
  }
  return `at least ${scope.count} (lower bound)`
}

/** 人类可读范围：条目列表不含总数（R-07 禁止声称精确总数或原子性），计数以下界
 * 表述，未知部分明确陈述。 */
function scopeText(scope: Scope | null | undefined): string {
  if (!scope) return 'not captured'
  const parts = []
  if (scope.identities && scope.identities.length > 0) {
    parts.push(
      `identities: ${renderList(scope.identities.map((hit) => `${hit.ruleId} at ${hit.path || '(unresolved)'} (${hit.action || 'operation'})`))}`,
    )
  }
  if (scope.protected && scope.protected.length > 0) {
    parts.push(`protected files: ${renderList(scope.protected.map((hit) => `${hit.path} (${hit.action})`))}`)
  }
  const countText = scopeCountText(scope)
  if (countText !== undefined) parts.push(`non-exempt entries: ${countText}`)
  const listMembers = [
    ['files', 'entries'],
    ['links', 'links'],
    ['directories', 'directories'],
    ['roots', 'roots'],
    ['knownScope', 'known scope'],
    ['unknown', 'unobserved'],
  ] as const
  for (const [key, label] of listMembers) {
    if (Array.isArray(scope[key]) && scope[key].length > 0) parts.push(`${label}: ${renderList(scope[key])}`)
  }
  if (Array.isArray(scope.notes) && scope.notes.length > 0) parts.push(`notes: ${renderList(scope.notes)}`)
  if (Array.isArray(scope.issues) && scope.issues.length > 0) {
    parts.push(
      `failed checks: ${renderList(scope.issues.map((issue) => issue.kind || (typeof issue.reason === 'string' ? issue.reason : '') || 'unspecified stage'))}`,
    )
  }
  if (scope.exemptCount !== undefined) parts.push(`rebuildable-exempt entries observed: ${scope.exemptCount}`)
  return parts.length > 0 ? parts.join('; ') : 'not captured'
}

/**
 * 将一个决策渲染为固定块（规则模型失败分类与提示格式）。拒绝/确认返回该块；放行
 * 返回 null——固定块只为拒绝与确认定义，覆盖诊断通过 decision.gaps 传递供适配层
 * 记录。Why/Trigger/Scope 在输出前用共享凭据遮罩器处理。
 */
export function renderDecision(decision: unknown): string | null {
  if (!isPlainObject(decision)) return null
  if (decision.kind === 'allow') return null
  if (decision.kind !== 'deny' && decision.kind !== 'confirm') return null
  const ruleId = typeof decision.ruleId === 'string' && decision.ruleId ? decision.ruleId : CHECK_FAILED_RULE
  // 理由中的门禁阶段标记 `(stage CODE)` 覆盖目录 effect/next；check-failed 决策仅在
  // `trigger: …; codes: X,Y` 中携带其码，因此其中第一个已知阶段码也会选中 STAGE_META。
  let stage
  const stageMatch = typeof decision.reason === 'string' ? /\(stage ([A-Z0-9_]+)\)/.exec(decision.reason) : null
  if (stageMatch && STAGE_META[stageMatch[1]]) {
    stage = stageMatch[1]
  } else if (typeof decision.trigger === 'string') {
    const codesMatch = /codes:\s*([A-Za-z0-9_]+(?:\s*,\s*[A-Za-z0-9_]+)*)/.exec(decision.trigger)
    if (codesMatch) {
      for (const code of codesMatch[1].split(',').map((value) => value.trim())) {
        if (STAGE_META[code]) {
          stage = code
          break
        }
      }
    }
  }
  // check-failed 决策还携带 issue 种类；以 issue 种类为键的已知阶段（例如
  // `git-evidence`）仍会选中其专属文案。
  if (!stage && Array.isArray(decision.issues)) {
    for (const issue of decision.issues) {
      if (issue && typeof issue.kind === 'string' && STAGE_META[issue.kind]) {
        stage = issue.kind
        break
      }
    }
  }
  const meta = stage ? STAGE_META[stage] : (RULE_META[ruleId] ?? GENERIC_META)
  const header = `[GUARDRAILS] ${decision.kind === 'deny' ? 'DENY' : 'CONFIRM'} ${ruleId} (${categoryOf(ruleId)})`
  const why = clamp(redact(decision.reason) || 'The invocation requires a guard decision.', 320)
  const trigger = clamp(redact(decision.trigger), 240)
  const scope = clamp(redact(scopeText(decision.scope as Scope | undefined)), 720)
  const lines = [header, `Why:     ${why}`]
  // 空的覆盖行会被丢弃，而不是声称 "not captured"。
  if (trigger && trigger !== 'not captured') lines.push(`Trigger: ${trigger}`)
  lines.push(`Effect:  ${meta.effect}`)
  if (scope && scope !== 'not captured') lines.push(`Scope:   ${scope}`)
  // 每次拒绝都明白说明未执行任何操作；确认沿用其自身文案。
  const next =
    decision.kind === 'deny' && !meta.next.startsWith('Nothing was executed.')
      ? `Nothing was executed. ${meta.next}`
      : meta.next
  lines.push(`Next:    ${next}`)
  return lines.join('\n')
}
