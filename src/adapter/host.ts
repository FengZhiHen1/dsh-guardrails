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

// 将易变字段保持在固定的对象路径上。宽松校验在每次调用的策略校验快照之前，对格式错误的字段
// 使用保护性默认值。`preset` 选择一个命名的规则启用组合（默认 'standard' = 随附默认值），
// `domainPacks` 是叠加在该 preset 自身默认 pack 集合之上的逐 pack 布尔开关映射。二者均由
// `resolveEffectiveConfig`（唯一的 preset 权威）解析；`normalizePolicy` 仍是其产出的有效策略的
// 唯一默认值与校验来源。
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
 * 将 profile Config 形态（一个 `preset` 加一个 `domainPacks` 布尔映射）转换为
 * `resolveEffectiveConfig` 接受的输入，其 `domainPacks` 字段为显式的已选 id 列表。开关映射叠加在
 * preset 自身的默认 pack 集合之上（true 启用，false 禁用），因此空/缺失的映射保留 preset 默认值，
 * Extended 仍会启用其 pack。非对象输入原样透传，以便 `resolveEffectiveConfig` 自行报告。
 */
function toEffectiveInput(raw: unknown): unknown {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return raw
  const source = raw as Record<string, unknown>
  const input: Record<string, unknown> = { ...source }
  const toggles = source.domainPacks
  if (toggles && typeof toggles === 'object' && !Array.isArray(toggles)) {
    const entries = Object.entries(toggles as Record<string, unknown>)
    if (entries.length === 0) {
      // 没有显式选择：让 preset 提供其自身的默认 pack 集合。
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
 * 将 profile `config`（绑定的 Config 实例或普通对象）解析为一份有效配置快照。这是门禁实时策略
 * 读取所用的唯一缝隙，因此测试无需运行中的 Host 即可执行完全相同的 preset/覆盖解析。
 * `allowOnce` 授权在此被丢弃：按调用授予的授权来自 ApprovalService，从持久 profile 读取授权
 * 会使其可被复用。
 */
export function resolveProfileConfig(config: unknown) {
  const snapshot = snapshotConfig(config)
  if (snapshot && typeof snapshot === 'object') delete (snapshot as { allowOnce?: unknown }).allowOnce
  return resolveEffectiveConfig(toEffectiveInput(snapshot))
}

/** 本入口使用的 logger 形状（结构化；Cordis logger 的子集）。 */
interface Logger {
  warn?: (message: string) => void
  debug?: (...args: unknown[]) => void
}

/** Cordis logger 既可调用（返回具名 logger），本身也是一个 logger。 */
interface LoggerFactory extends Logger {
  (name: string): Logger
}

/** warner 消费的配置问题策略快照形状。 */
interface IssuePolicy {
  configIssues?: { code?: unknown }[]
}

/**
 * 去重的配置问题告警：每组不同的 issue code 只输出一行，使每次调用的易变配置读取不会重复同一告警。
 * 配置变化（新签名）会再次告警；只打印 code，绝不打印值。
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

/** 本入口使用的最小 cordis 类宿主上下文（结构化边界）。 */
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
  // 解析一次当前 profile 配置为有效配置快照：策略（唯一默认/校验来源）与可选领域包
  // 集合来自同一次解析，避免两次读取之间配置热更新导致策略与分析不一致。
  const readEffective = () => {
    const effective = resolveProfileConfig(config)
    warnConfigIssues({ configIssues: [...effective.diagnostics] })
    return effective
  }
  installGate(ctx, {
    analyzer,
    collectEvidence,
    decide,
    isProtectedPath,
    parsePatch,
    renderDecision,
    readPolicy() {
      // 将 preset + 覆盖解析为一份有效配置；由此得到的归一化策略（唯一默认/校验来源）
      // 即门禁所消费的内容。
      return readEffective().policy
    },
    readEffectiveConfig() {
      // 调用级有效配置快照：策略与可选领域包集合一并交给门禁，使领域包启停真正
      // 改变分析（原生注册表只查询已启用的包）并贯通到判定；审批后复查再次读取。
      const effective = readEffective()
      return { policy: effective.policy, domainPacks: effective.domainPacks }
    },
    diagnose(gaps: unknown[]) {
      // 日志只标识缺失的能力，不重复已提交的源码或路径。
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
