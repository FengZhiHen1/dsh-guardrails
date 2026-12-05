// presets — 保护预设模型的纯配置解析。本模块不含任何运行时接线与副作用：
// 它把一个原始的 Profile 配置对象解析成单个有效配置快照，并把引入预设之前的
//（“legacy”）扁平配置迁移到该模型。
//
// 设计契约（docs/technical-details/规则包配置设计.md）：
//   预设只是基于稳定规则 id 与可选领域包的具名规则启用组合。它不引入第二套引擎，
//   也不定义第二套默认值：每个策略默认值和每条校验规则都委托给 ./decision.js 中
//   的 `normalizePolicy`——唯一的权威来源。因此预设不可能凭空造出一个
//   normalizePolicy 尚未拥有的值。
//
// 三类保护：
//   1. 强制安全机制 — catastrophic.* 拒绝、execution.check-failed，以及受保护的
//      凭据项（credential.* 由 tightenOnly 锁定）。任何预设与用户覆盖都不得停用、
//      列入允许清单或放松这些项。无论预设或覆盖如何要求，它们都会在 `forcedRules`
//      中报告；决策引擎执行同一把锁（waiveHit 拒绝豁免它们）。
//   2. 可配置策略 — 其余可配置的规则开关（data.* 检测与
//      execution.unverified-effect/dynamic-command 规则）加上顶层策略字段。预设
//      选择一种组合；用户的 `rules` 覆盖在其上细化。这些可以关闭，但只能在既有
//      配置契约内。
//   3. 可选领域识别 — 可选的领域识别包（当前为 native.terraform、native.pulumi）。
//      选择预设即选定哪些包生效；停用一个包绝不停用其他规则或任何强制保护。
//
// 边界：仅纯函数。导入仅限于同级 core 模块 ./decision.js（唯一的策略/默认值权威
// 来源）与 node 内置模块。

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
// 公共类型
// ---------------------------------------------------------------------------

/** 随附的三个预设。名称可随产品调整；下面的语义（叠加关系：minimal ⊂ standard ⊂ extended）
 * 才是契约。 */
export type PresetName = 'minimal' | 'standard' | 'extended'

/** 有序列出的预设名，用于稳定迭代与校验。 */
export const PRESET_NAMES: readonly PresetName[] = ['minimal', 'standard', 'extended']

/** 预设可选择的可选领域识别包。它们对应原生规则注册表中的稳定包 id。
 * 该值在此重复，是因为 src/core/ 不得导入 src/adapter/（分层约束）；有测试断言
 * 两个列表保持同步，跨模块收敛是后续跟踪项。 */
export const KNOWN_DOMAIN_PACKS: readonly string[] = ['native.terraform', 'native.pulumi']

/** 一个预设：具名的规则启用组合。`disabledRules` 列出该预设关闭的可配置检测规则
 * id；为空表示“让每条可配置规则保持默认（启用）”。它绝不能引用强制 id——构造期
 * 会断言这一点，resolveEffectiveConfig 也会忽略这类条目。 */
export interface PresetDefinition {
  readonly name: PresetName
  readonly description: string
  readonly disabledRules: readonly string[]
  readonly domainPacks: readonly string[]
}

/** 单个已解析的配置问题，对应 normalizePolicy 的稳定错误码。 */
export type EffectiveDiagnostic = ConfigIssue

/** 调用方可消费或展示的单一有效配置快照。 */
export interface EffectiveConfig {
  /** 生成本快照的预设。 */
  readonly preset: PresetName
  /** 归一化后的策略快照（单一权威默认值 + 校验）。 */
  readonly policy: Policy
  /** 实际生效的可配置检测规则（有序、确定性）。 */
  readonly enabledRules: readonly string[]
  /** 实际关闭的可配置检测规则（有序、确定性）。 */
  readonly disabledRules: readonly string[]
  /** 始终强制生效的安全规则，不受预设/覆盖影响（有序）。 */
  readonly forcedRules: readonly string[]
  /** 实际生效的可选领域识别包（有序、去重）。 */
  readonly domainPacks: readonly string[]
  /** 预设级诊断，已与策略自身的 configIssues 合并。 */
  readonly diagnostics: readonly EffectiveDiagnostic[]
}

/** 把可能为 legacy 的配置迁移到预设模型的结果。 */
export interface MigrationResult {
  readonly effective: EffectiveConfig
  /** 当原始配置为 legacy（引入预设前）的扁平形状时为 true。 */
  readonly migrated: boolean
  /** 仅限迁移的诊断（例如已退役的类别键）。 */
  readonly diagnostics: readonly EffectiveDiagnostic[]
}

// ---------------------------------------------------------------------------
// 规则划分 — 从 decision.js 的权威目录派生
// ---------------------------------------------------------------------------

/** 受保护的凭据项。它们在 CONFIGURABLE_RULES 中（因此配置契约仍接受其条目），
 * 但 tightenOnly 拒绝豁免任何 `credential.*` 命中，所以实质上是被强制的。显式
 * 列出以便该不变量可检查、可测试。 */
export const PROTECTED_CREDENTIAL_RULES: readonly string[] = [
  'credential.file.read',
  'credential.file.mutate',
  'credential.inline',
]

/** 不可配置的强制安全规则：灾难性身份 + 封闭式检查故障。它们从不出现在
 * `policy.rules` 中（normalizePolicy 会拒绝它们）。 */
export const FORCED_SAFETY_RULES: readonly string[] = [...CATASTROPHIC_RULES, CHECK_FAILED_RULE].sort()

/** 不可配置的自我保护规则。它们为 `plugin_manager` 工具面把关（削弱 / 停用 / 移除 /
 * 替换 dsh-guardrails），并且独立于预设/覆盖模型执行。它们属于强制保护面：任何预设、
 * `rules.<id>`、`allowOnce` 覆盖或 `tightenOnly=false` 都无法放松它们，第三方规则包
 * 也不能豁免它们。与 `forcedRules`（面向预设的检测列表）分开保留，使既有行为的
 * 有效配置展示契约保持不变。 */
export const SELFPROTECT_FORCED_RULES: readonly string[] = [...SELFPROTECT_RULES].sort()

/** 预设/覆盖实际可以切换的可配置规则：CONFIGURABLE_RULES 中所有未被锁定的凭据项。 */
export const CONFIGURABLE_DETECTION_RULES: readonly string[] = [...CONFIGURABLE_RULES]
  .filter((id) => !PROTECTED_CREDENTIAL_RULES.includes(id))
  .sort()

// ---------------------------------------------------------------------------
// 预设定义
// ---------------------------------------------------------------------------

/** Minimal：仅强制安全。所有可选的可配置检测规则关闭，且无领域包生效，因此只剩
 * 灾难性阻断、检查故障拒绝以及受保护凭据的确认/拒绝。这是低摩擦的可选层级；设计
 * 文档明确记录了其残余风险。 */
const MINIMAL: PresetDefinition = {
  name: 'minimal',
  description:
    'Forced safety only: catastrophic identity, closed check failures and protected credential items stay on; optional detection rules and domain packs are off.',
  disabledRules: CONFIGURABLE_DETECTION_RULES,
  domainPacks: [],
}

/** Standard：当前生产默认。每条可配置规则保持默认（启用）状态，且无可选领域包
 * 生效，因此该预设的解析结果恰为 `normalizePolicy(<用户覆盖>)`。 */
const STANDARD: PresetDefinition = {
  name: 'standard',
  description: 'Current default: every configurable rule enabled; no optional domain pack.',
  disabledRules: [],
  domainPacks: [],
}

/** Extended：Standard 加上全部可选领域识别包。 */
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

// 构造守卫：预设绝不能把强制 id 编码为禁用（纵深防御——resolveEffectiveConfig 也会
// 过滤）。在模块加载时直接报错，使将来的修改无法悄悄削弱某项强制保护。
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
// 小型纯辅助函数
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

/** 归一化策略快照携带、但并非原始配置输入的键。它们会被识别但忽略（诊断会重新
 * 计算），因此把有效策略再次输入仍保持幂等，而不会报告莫须有的未知键。 */
const IGNORED_KEYS = ['configIssues'] as const

const RETIRED_CATEGORY_KEYS = ['env', 'git', 'credentials', 'system', 'destructive', 'unverifiable'] as const

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value)
}

function clampDetail(value: unknown): string {
  const text = typeof value === 'string' ? value : String(value ?? '')
  return text.length > DETAIL_MAX ? `${text.slice(0, DETAIL_MAX)}…` : text
}

/** 合并两个诊断列表，按 (code, detail) 键累加计数。只用稳定错误码；原始配置值只
 * 以 `detail` 中限长的标识符出现，绝不以其他形式出现。 */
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
// resolveEffectiveConfig — 预设 + 用户覆盖 → 有效配置
// ---------------------------------------------------------------------------

/**
 * 把一个原始 Profile 配置解析为单个有效配置快照。
 * 接受的输入（所有字段均可选）：
 *   - preset:        'minimal' | 'standard' | 'extended'（默认 'standard'）
 *   - domainPacks:   可选领域识别包 id 的 string[]（覆盖预设的默认集合；未知 id 会
 *                    被丢弃并产生诊断）
 *   - rules:         Record<ruleId, { enabled?: boolean; allowlist?: string[] }>
 *                    叠加在预设组合之上的用户覆盖
 *   - sensitiveFiles、builtinSensitiveAsk、alwaysAsk、askTimeoutMs、allowOnce、
 *     tightenOnly：原样透传给 normalizePolicy。
 *
 * 未知顶层键、未知/重复的领域包、未知预设名，以及每个策略级非法值都会记录在
 * `diagnostics` 中（保护性跳过）——从不抛出。默认值与校验只存在于 normalizePolicy，
 * 因此只有单一权威默认值来源。将输出策略作为配置再输回时，对其自身输出幂等
 *（normalizePolicy 幂等）。
 */
export function resolveEffectiveConfig(raw: unknown): EffectiveConfig {
  const diagnostics: ConfigIssue[] = []
  const source = isPlainObject(raw) ? raw : {}
  if (raw !== undefined && raw !== null && !isPlainObject(raw)) {
    // normalizePolicy 拥有权威的 `config-not-object` 码；只报告一次。
    diagnostics.push({ code: 'config-not-object', count: 1 })
  }

  // 预设选择（未知名称保留保护性默认：standard）。
  let preset: PresetName = 'standard'
  if (source.preset !== undefined) {
    if (isPresetName(source.preset)) preset = source.preset
    else diagnostics.push({ code: 'preset-unknown', count: 1, detail: clampDetail(source.preset) })
  }
  const presetDef = PRESETS[preset]

  // 领域包选择（未知/非字符串/重复条目都会安全处理）。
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

  // 组合策略级配置：透传已知标量字段，再把预设的规则组合与用户的 `rules` 覆盖合并
  //（按 id 用户优先）。
  const composed: Record<string, unknown> = {}
  for (const key of POLICY_PASSTHROUGH_KEYS) {
    if (Object.hasOwn(source, key)) composed[key] = source[key]
  }
  // Map + Object.fromEntries 让恶意的 `__proto__` 键成为普通的自有属性，使
  // normalizePolicy 能报告它而不是让其消失。
  const mergedRules = new Map<string, unknown>()
  for (const id of presetDef.disabledRules) mergedRules.set(id, { enabled: false })
  if (source.rules !== undefined) {
    if (isPlainObject(source.rules)) {
      for (const [id, value] of Object.entries(source.rules)) mergedRules.set(id, value)
    } else {
      // 在此报告；预设默认值仍生效，因此保护不会被削弱。
      diagnostics.push({ code: 'rules-not-object', count: 1 })
    }
  }
  if (mergedRules.size > 0) composed.rules = Object.fromEntries(mergedRules)

  // 未知顶层键（保护性跳过 + 报告）。`preset`、`domainPacks` 和 `rules` 已在上面
  // 处理；IGNORED_KEYS 属于策略快照。
  for (const key of Object.keys(source)) {
    if (key === 'preset' || key === 'domainPacks' || key === 'rules') continue
    if ((IGNORED_KEYS as readonly string[]).includes(key)) continue
    if (!(POLICY_PASSTHROUGH_KEYS as readonly string[]).includes(key)) {
      diagnostics.push({ code: 'unknown-config-key', count: 1, detail: clampDetail(key) })
    }
  }

  // 单一权威校验 + 默认值。
  const policy = normalizePolicy(composed)

  const enabledRules: string[] = []
  const disabledRules: string[] = []
  for (const id of CONFIGURABLE_DETECTION_RULES) {
    if (policy.rules[id]?.enabled === false) disabledRules.push(id)
    else enabledRules.push(id)
  }

  // 强制规则从权威集合生成，绝不从输入生成，因此试图禁用它们的覆盖无法把它们从
  // 本列表中移除。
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
// migrateLegacyConfig — 引入预设前的扁平配置 → 有效配置
// ---------------------------------------------------------------------------

/**
 * 把早于预设模型的配置迁移进 {@link resolveEffectiveConfig}。
 *
 * Legacy = 不带 `preset` 字段的扁平配置对象（当前发布的形状）。迁移会加入
 * `standard` 预设，并精确保留每一处显式选择：`rules` 覆盖、`sensitiveFiles`、
 * `builtinSensitiveAsk`、`alwaysAsk`、`askTimeoutMs`、`tightenOnly` 和 `allowOnce`
 * 均保持不变。由于 `standard` 不编码任何规则覆盖，
 * `migrateLegacyConfig(L).effective.policy` 与 `normalizePolicy(L)` 深度相等——
 * 升级无法悄悄改变用户的风险结果。
 *
 * DSR-015 之前的类别键（`env`、`git`、`credentials`、`system`、`destructive`、
 * `unverifiable`）已从配置契约中退役。它们会被报告（绝不静默接受）并跳过，因此
 * 保护性默认值保持开启：这只会收紧保护，绝不放松。退役键绝不映射到强制保护之上。
 *
 * 已带 `preset` 的配置按新形状处理，只做解析（migrated=false）。
 */
export function migrateLegacyConfig(raw: unknown): MigrationResult {
  const diagnostics: ConfigIssue[] = []
  if (!isPlainObject(raw) || Object.hasOwn(raw, 'preset')) {
    // 不是 legacy 对象：无需迁移。非对象输入由 resolveEffectiveConfig 自行报告。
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
