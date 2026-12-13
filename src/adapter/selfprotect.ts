// selfprotect — 归类一个会削弱、禁用、移除或替换 dsh-guardrails 自身的 `plugin_manager` 工具调用
// （Issue #9 阶段 B：最小自保护）。
//
// 范围刻意保持狭窄且纯粹：本模块只判定一个 `plugin_manager` 调用是否为削弱 GUARDRAILS 的操作，
// 并对其加以描述。它不执行 I/O、不读取配置，也不持有 DSH 运行时对象，因此可直接进行单元测试，
// 且不会被 preset、`rules.<id>`、`allowOnce` 或 `tightenOnly=false` 放松——无论如何，门禁都会强制执行该规则。
//
// Guardrails 身份（来自本 bundle 自身的 manifest / cordis patch）：
//   - cordis 插件条目 id：`guardrails`（plugin_manager `set_plugin` 的目标）
//   - bundle / 包名：`dsh-guardrails`（plugin_manager `set_bundle` /
//                              `remove_bundle` / `install_bundle` 的目标）
//
// 已处理的削弱动作（依据 plugin_manager 工具 schema）：
//   - 目标为 guardrails 且 enabled === false 的 set_plugin / set_bundle
//   - 目标为 guardrails 的 remove_bundle
//   - 解析出的包名为 dsh-guardrails 的 install_bundle。对运行中 bundle 的安装属于替换/降级，
//     其确切版本与来源无法从工具契约中得到证实，因此保守纳入：它需要一次有界的一次性人工确认
//     （绝不自动放行）。“不拦截启用（enabled !== false）”规则适用于启用*开关*（set_plugin /
//     set_bundle），这些已在上方处理；单独的 `install_bundle` 是安装而非开关，因此保留在确认路径中。
//
// 明确不属于削弱（沿用既有行为，不做改动）：
//   - 所有只读动作：list_plugins / list_bundles / list_version_exemptions
//   - 启用开关：enabled !== false 的 set_plugin / set_bundle
//   - 目标为无关插件 / bundle 的任何操作
//   - set_version_exemption（本最小阶段不在范围内）

import { SELFPROTECT_RULE_ID, type Scope } from '../core/decision.js'

/** 一个已检测到的削弱 guardrails 的调用，供门禁确认或拒绝。 */
export interface SelfProtectHit {
  /** 不可配置的自保护规则 id。 */
  ruleId: string
  /** 触发命中的 plugin_manager 动作。 */
  action: string
  /** 该调用的原始 target 字符串。 */
  target: string
  /** 对削弱意图的人类可读单行描述。 */
  note: string
  /** 面向模型/审计的理由（渲染进固定区块）。 */
  reason: string
  /** 面向模型/审计的触发项（具体的动作/目标）。 */
  trigger: string
  /** 结构化确认范围（一种仅含 notes 的 Scope，由卡片直接渲染）。 */
  scope: Scope
}

/** 本 bundle 插入的 cordis 插件条目 id（cordis.patch.yml `id: guardrails`）。 */
const GUARDRAILS_ENTRY_ID = 'guardrails'
/** 本插件发布所用的 bundle / 包名。 */
const GUARDRAILS_BUNDLE_NAME = 'dsh-guardrails'

function normalizeTarget(value: unknown): string {
  return typeof value === 'string' ? value.trim() : ''
}

function equalsIgnoreCase(a: string, b: string): boolean {
  return a.toLowerCase() === b.toLowerCase()
}

/** 以 `/` 分隔名称的最后一段路径（保留带 scope 的包的裸名）。 */
function bareName(value: string): string {
  const parts = value.split('/')
  return parts[parts.length - 1] ?? ''
}

/** 当 `target` 指向 guardrails 的 cordis 条目 id 时为 true。大小写不敏感、精确匹配。 */
export function isGuardrailsEntryId(target: unknown): boolean {
  const value = normalizeTarget(target)
  return value !== '' && equalsIgnoreCase(value, GUARDRAILS_ENTRY_ID)
}

/** 当 `target` 指向 guardrails 的 bundle/包时为 true。接受确切的 bundle 名或其带 scope 的别名
 * （`@scope/dsh-guardrails`）；仅包含该子串的无关名称（例如 `dsh-guardrails-lite`）不匹配。 */
export function isGuardrailsBundle(target: unknown): boolean {
  const value = normalizeTarget(target)
  if (value === '') return false
  if (equalsIgnoreCase(value, GUARDRAILS_BUNDLE_NAME)) return true
  return equalsIgnoreCase(bareName(value), GUARDRAILS_BUNDLE_NAME)
}

/**
 * 从一个 plugin_manager `install_bundle` 目标 spec 中提取包名，
 * 覆盖工具接受的 spec 形式（npm 名/版本、带 scope 的 npm 名、
 * `npm:` 别名、`github:`/git URL，以及 `file:`/`link:`/`workspace:` 路径）。
 * 尽力而为且不抛错；无法识别的 spec 返回 ''。
 */
export function installSpecPackageName(spec: unknown): string {
  const value = normalizeTarget(spec)
  if (value === '') return ''
  // npm 别名：npm:<name>[@version]
  if (/^npm:/i.test(value)) return npmName(value.slice(4))
  // 本地路径形式：file:/link:/workspace:/portal: → 路径的 basename
  if (/^(?:file|link|workspace|portal):/i.test(value)) {
    const path = value.replace(/^[a-z]+:/i, '').replace(/[\\/]+$/, '')
    return bareName(path.replace(/\\/g, '/'))
  }
  // 托管 git 简写：github:/gitlab:/bitbucket:/gist: owner/repo(#ref) → repo
  if (/^(?:github|gitlab|bitbucket|gist):/i.test(value)) {
    const rest = value.replace(/^[a-z]+:/i, '').split('#')[0]
    return bareName(rest.replace(/\.git$/i, ''))
  }
  // 原始 git / http(s) / ssh URL：取任何 #ref 之前的最后一段路径
  if (/^(?:git\+|git:|https?:|ssh:)/i.test(value)) {
    const rest = value
      .split('#')[0]
      .replace(/\.git$/i, '')
      .replace(/\/+$/, '')
    return bareName(rest)
  }
  return npmName(value)
}

/** 普通 npm spec 的裸包名（`name`、`name@version`、`@scope/name@version`）。 */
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

/** 当 `install_bundle` spec 解析为 guardrails 包时为 true。 */
export function isGuardrailsInstallSpec(spec: unknown): boolean {
  const name = installSpecPackageName(spec)
  if (name === '') return false
  if (equalsIgnoreCase(name, GUARDRAILS_BUNDLE_NAME)) return true
  return equalsIgnoreCase(bareName(name), GUARDRAILS_BUNDLE_NAME)
}

/** 一种仅含 notes 的结构化 Scope，使共享确认卡片能渲染本操作，
 * 而无需另造一套拷贝系统。 */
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
 * 归类一个 `plugin_manager` 调用。仅当该调用会削弱、禁用、移除或替换 dsh-guardrails 自身时，
 * 返回 {@link SelfProtectHit}；其他所有调用（只读、启用、无关目标、其他动作）返回 null，
 * 使门禁保持既有行为不变。
 */
export function classifyPluginManagerCall(args: unknown): SelfProtectHit | null {
  if (!args || typeof args !== 'object' || Array.isArray(args)) return null
  const record = args as Record<string, unknown>
  const action = typeof record.action === 'string' ? record.action : ''
  const target = normalizeTarget(record.target)
  const enabled = record.enabled

  switch (action) {
    case 'set_plugin':
      // set_plugin 以 cordis 条目 id 为目标；防御性地也接受 bundle 名。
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

/** 从 npm 风格 spec 拆出（name, version？）；非 npm 形式返回 name 为整串、version 为空。 */
function npmNameAndVersion(spec: string): { name: string; version: string } {
  const value = spec.trim()
  if (value.startsWith('@')) {
    const slash = value.indexOf('/')
    if (slash < 0) return { name: value, version: '' }
    const versionAt = value.indexOf('@', slash)
    return versionAt < 0
      ? { name: value, version: '' }
      : { name: value.slice(0, versionAt), version: value.slice(versionAt + 1) }
  }
  const at = value.indexOf('@')
  return at < 0 ? { name: value, version: '' } : { name: value.slice(0, at), version: value.slice(at + 1) }
}

/**
 * 一次削弱调用的语义身份快照：动作、真实目标（条目 id / 包名）与（可解析时的）版本/启用标记。
 * 只取自动作与语义目标，绝不包含展示文案（note/trigger），使最终守卫与预执行批准按真实调用
 * 语义绑定：目标或版本被改写即视为不同身份。非削弱调用返回 null。
 */
export function selfProtectIdentity(args: unknown): string | null {
  if (!args || typeof args !== 'object' || Array.isArray(args)) return null
  const record = args as Record<string, unknown>
  const action = typeof record.action === 'string' ? record.action : ''
  const target = normalizeTarget(record.target)
  const enabled = record.enabled
  switch (action) {
    case 'set_plugin':
      if (enabled === false && target !== '' && (isGuardrailsEntryId(target) || isGuardrailsBundle(target)))
        return `set_plugin|${isGuardrailsEntryId(target) ? 'entry' : 'bundle'}:${bareName(target)}|enabled=false`
      return null
    case 'set_bundle':
      if (enabled === false && target !== '' && isGuardrailsBundle(target))
        return `set_bundle|bundle:${bareName(target)}|enabled=false`
      return null
    case 'remove_bundle':
      if (target !== '' && isGuardrailsBundle(target)) return `remove_bundle|bundle:${bareName(target)}`
      return null
    case 'install_bundle': {
      if (target === '' || !isGuardrailsInstallSpec(target)) return null
      // install_bundle 的 spec 可能带版本/来源；用解析出的包名 + 版本（若可解析）作为身份。
      const isNpm =
        !/^(?:npm:|file:|link:|workspace:|portal:|github:|gitlab:|bitbucket:|gist:|git\+|git:|https?:|ssh:)/i.test(
          target,
        )
      const npmSpec = /^npm:/i.test(target) ? target.slice(4) : target
      const { name, version } = isNpm
        ? npmNameAndVersion(npmSpec)
        : { name: installSpecPackageName(target), version: '' }
      return `install_bundle|pkg:${bareName(name)}|version:${version}`
    }
    default:
      return null
  }
}
