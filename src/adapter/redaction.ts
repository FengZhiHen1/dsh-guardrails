// Cordis 决策后组合与独立的 PTC 持久日志拷贝。
// 仅当投影可被安全遮罩时才就地遮罩；任何其他可能携带凭据的值、meta、错误文本或上下文都会被扣留。

import { redactContent, redactText } from '../core/redaction.js'

// 有界遍历：恶意或意外巨大的值无法卡住钩子。
const MAX_DEPTH = 32
const MAX_ARRAY_ITEMS = 65536
const MAX_OBJECT_KEYS = 65536
const MAX_STRING_LENGTH = 8 * 1024 * 1024
const WITHHELD =
  '[Guardrails] This result was withheld: it contained a recognizable credential that could not be masked without breaking the tool output schema.'
const WITHHELD_ERROR = '[Guardrails] This error result was withheld: it contained a recognizable credential.'
const WITHHELD_CONTEXT =
  '[Guardrails] This result was withheld: its attached context could not be proven free of credentials.'
const LOG_WITHHELD_TEXT = '[Guardrails] log content withheld'
const LOG_BLOCK_TYPES = new Set(['text', 'reasoning', 'image', 'file', 'tool-call', 'tool-addition', 'tool-removal'])
const REDACTED_INFO = { name: 'Guardrails', code: 'REDACTED' }

/** 一个投影后的后执行决策/结果（结构化；字段为动态）。 */
type Projection = Record<string, unknown>
/** redactor 检查的工具投影输出契约子集。 */
interface ToolOutput {
  schema?: unknown
  render?: (...args: unknown[]) => unknown
  presentationMeta?: (...args: unknown[]) => unknown
}
/** 一个已解析的工具定义（结构化边界；仅包含此处读取的字段）。 */
interface ToolLike {
  output?: ToolOutput
  projectContent?: unknown
  finalizeContent?: unknown
}
/** 后执行钩子收到的执行对象（名称 + 位置参数）。 */
interface ExecLike {
  name: unknown
  agent: unknown
  toolSet: unknown
  arguments: unknown[]
}
/** 值扫描的三态结果。 */
type ScanState = 'hit' | 'clean' | 'unknown'
/** 一条日志节点遮罩结果：映射后的值以及是否有任何改变。 */
interface LogNodeResult {
  value: unknown
  changed: boolean
}

/** 遮罩钩子使用的 Cordis 插件上下文子集（结构化边界）。 */
interface RedactionCtx {
  effect(fn: () => () => void): unknown
  on(event: string, listener: (...args: never[]) => unknown, options?: { prepend?: boolean }): () => void
  tools: { executable(name: unknown, agent: unknown, toolSet: unknown): unknown }
}

function plainStringSchema(schema: unknown): boolean {
  const typed = schema as { type?: unknown } | null | undefined
  if (typed?.type !== 'string') return false
  // 仅允许注解与 type 并存：不得有 enum、const、组合或约束。
  return Object.keys(schema as object).every((key) =>
    ['type', 'description', 'title', 'default', 'examples'].includes(key),
  )
}

/** 检查一次就地字符串替换，每个投影器仅调用一次。 */
function safeStringReplacement(tool: ToolLike | undefined, exec: ExecLike, value: unknown): boolean {
  if (!tool || !plainStringSchema(tool.output?.schema)) return false
  if (tool.projectContent || tool.finalizeContent) return false
  try {
    const rendered = tool.output!.render!(exec.arguments, value)
    if (
      !Array.isArray(rendered) ||
      rendered.some(
        (block) =>
          (block as { type?: unknown } | null | undefined)?.type !== 'text' ||
          typeof (block as { text?: unknown }).text !== 'string',
      )
    )
      return false
    if (unsafe(rendered)) return false
    if (typeof tool.output!.presentationMeta === 'function') {
      if (scan(tool.output!.presentationMeta(exec.arguments, value)) !== 'clean') return false
    }
    return true
  } catch {
    // 被工具投影器拒绝的替换视为不受支持；保留其原值。
    // 绝不转发投影器的错误消息，它本身可能包含机密。
    return false
  }
}

/** 在同样的三态扫描下，候选投影的 meta 必须为 clean。 */
function candidateMetaSafe(tool: ToolLike | undefined, exec: ExecLike, value: unknown): boolean {
  if (typeof tool?.output?.presentationMeta !== 'function') return true
  try {
    return scan(tool.output.presentationMeta(exec.arguments, value)) === 'clean'
  } catch {
    return false
  }
}

function plainObject(value: object): boolean {
  const prototype = Object.getPrototypeOf(value)
  return prototype === Object.prototype || prototype === null
}

/** 三态有界扫描：'hit' 需遮罩，'clean' 安全，'unknown' 不安全。
 * 深度、大小以及非 JSON 对象种类无法被证明为 clean，因此一律扣留。
 */
function containsMaskable(value: unknown, depth: number, seen: Set<object>): ScanState {
  if (typeof value === 'string') {
    if (value.length > MAX_STRING_LENGTH) return 'unknown'
    return redactText(value).changed ? 'hit' : 'clean'
  }
  if (value === undefined || value === null) return 'clean'
  if (typeof value === 'number' || typeof value === 'boolean') return 'clean'
  if (typeof value !== 'object') return 'unknown'
  // 已在更浅深度到达的值已在彼处完整扫描。
  if (seen.has(value)) return 'clean'
  if (depth >= MAX_DEPTH) return 'unknown'
  seen.add(value)
  if (Array.isArray(value)) {
    if (value.length > MAX_ARRAY_ITEMS) return 'unknown'
    let result: ScanState = 'clean'
    for (let index = 0; index < value.length; index++) {
      const found = containsMaskable(value[index], depth + 1, seen)
      if (found === 'hit') return 'hit'
      if (found === 'unknown') result = 'unknown'
    }
    return result
  }
  if (!plainObject(value)) return 'unknown'
  const keys = Object.keys(value)
  if (keys.length > MAX_OBJECT_KEYS) return 'unknown'
  let result: ScanState = 'clean'
  for (const key of keys) {
    const found = containsMaskable((value as Record<string, unknown>)[key], depth + 1, seen)
    if (found === 'hit') return 'hit'
    if (found === 'unknown') result = 'unknown'
  }
  return result
}

function scan(value: unknown): ScanState {
  return containsMaskable(value, 0, new Set())
}

function unsafe(value: unknown): boolean {
  return scan(value) !== 'clean'
}

/** 用固定说明替换整个结果；原始值绝不回显。 */
function withheldDecision(text: string): Projection {
  return { kind: 'block', feedback: [{ type: 'text', text }] }
}

/** 遮罩一个内容投影，或在无法证明时报告，使调用方可以扣留。 */
function maskContent(content: unknown): unknown {
  let masked: unknown
  try {
    masked = redactContent(content)
  } catch {
    return undefined
  }
  return unsafe(masked) ? undefined : masked
}

/** 结果上下文由运行时合并且无法被替换，因此任何非 clean 的消息
 * （包括 source/summary 或非文本区块）都会触发扣留。
 */
function resultContextsSafe(result: Projection): boolean {
  const contexts = result.additionalContexts
  if (contexts === undefined) return true
  if (!Array.isArray(contexts)) return false
  return scan(contexts) === 'clean'
}

/** 保留 clean 的上下文消息；丢弃任何无法被证明为 clean 的消息。 */
function safeContexts(decision: Projection): Projection {
  if (!Object.hasOwn(decision, 'additionalContexts')) return decision
  const contexts = decision.additionalContexts
  if (!Array.isArray(contexts)) return { ...decision, additionalContexts: [] }
  let changed = false
  const kept: unknown[] = []
  for (const message of contexts) {
    if (scan(message) !== 'clean') {
      changed = true
      continue
    }
    kept.push(message)
  }
  return changed ? { ...decision, additionalContexts: kept } : decision
}

function logWithheldBlock(): unknown {
  return { type: 'text', text: LOG_WITHHELD_TEXT }
}

/** 遮罩一个日志节点中的每个字符串。任何非 JSON 值、环或超出边界
 * 都会使整个区块无法证明；`undefined` 表示“替换为占位符”。
 */
function redactLogNode(value: unknown, depth: number, seen: Set<object>): LogNodeResult | undefined {
  if (typeof value === 'string') {
    if (value.length > MAX_STRING_LENGTH) return undefined
    const redacted = redactText(value)
    return redacted.changed ? { value: redacted.text, changed: true } : { value, changed: false }
  }
  if (value === null) return { value, changed: false }
  if (typeof value === 'number') return Number.isFinite(value) ? { value, changed: false } : undefined
  if (typeof value === 'boolean') return { value, changed: false }
  if (typeof value !== 'object') return undefined
  if (seen.has(value)) return undefined
  if (depth >= MAX_DEPTH) return undefined
  seen.add(value)
  if (Array.isArray(value)) {
    if (value.length > MAX_ARRAY_ITEMS) return undefined
    const clone = new Array(value.length)
    let changed = false
    for (let index = 0; index < value.length; index++) {
      const item = redactLogNode(value[index], depth + 1, seen)
      if (item === undefined) return undefined
      clone[index] = item.value
      changed = changed || item.changed
    }
    seen.delete(value)
    return { value: changed ? clone : value, changed }
  }
  if (!plainObject(value)) return undefined
  const keys = Object.keys(value)
  if (keys.length > MAX_OBJECT_KEYS) return undefined
  const clone: Record<string, unknown> = Object.getPrototypeOf(value) === null ? Object.create(null) : {}
  let changed = false
  for (const key of keys) {
    const item = redactLogNode((value as Record<string, unknown>)[key], depth + 1, seen)
    if (item === undefined) return undefined
    clone[key] = item.value
    changed = changed || item.changed
  }
  seen.delete(value)
  return { value: changed ? clone : value, changed }
}

/** 遮罩一个日志区块；未知区块种类与无法证明的形状变为占位符。 */
function redactLogBlock(block: unknown): unknown {
  try {
    if (!block || typeof block !== 'object' || Array.isArray(block)) return logWithheldBlock()
    const typed = block as { type?: unknown }
    if (typeof typed.type !== 'string' || !LOG_BLOCK_TYPES.has(typed.type)) return logWithheldBlock()
    const redacted = redactLogNode(block, 0, new Set())
    return redacted === undefined ? logWithheldBlock() : redacted.value
  } catch {
    return logWithheldBlock()
  }
}

/** 深度遮罩一个持久 PTC 日志投影；契约要求返回 ContentBlock[]。 */
function redactLogContent(content: unknown): unknown[] {
  if (!Array.isArray(content)) return [logWithheldBlock()]
  try {
    return content.map(redactLogBlock)
  } catch {
    return [logWithheldBlock()]
  }
}

/** 仅在遮罩后仍满足 schema 时才就地遮罩某个值；否则扣留它。
 * 工具解析器是惰性的：未改变的值绝不接触注册表。
 */
function resolveValue(
  decision: Projection,
  value: unknown,
  exec: ExecLike,
  executable: () => ToolLike | undefined,
): Projection {
  if (typeof value === 'string') {
    const replacement = redactText(value)
    if (!replacement.changed) return decision
    return safeStringReplacement(executable(), exec, replacement.text)
      ? { ...decision, value: replacement.text }
      : withheldDecision(WITHHELD)
  }
  return scan(value) === 'clean' ? decision : withheldDecision(WITHHELD)
}

/** 安装由 effect 拥有的结果后遮罩与 PTC 日志遮罩；返回确切的 disposer。 */
export function installRedaction(ctx: RedactionCtx): unknown {
  return ctx.effect(() => {
    const post = ctx.on(
      'tools/post-execute',
      async (exec: ExecLike, result: Projection, next: () => Promise<Projection>): Promise<Projection> => {
        const decision = await next()
        const executable = (): ToolLike | undefined =>
          ctx.tools.executable(exec.name, exec.agent, exec.toolSet) as ToolLike | undefined

        // 另一个钩子的 block 决策会成为错误结果：只有它自身的
        // feedback、info 与 contexts 可能泄漏。
        if (decision.kind === 'block') {
          let resolved = decision
          const feedback = maskContent(decision.feedback)
          if (feedback === undefined) resolved = { ...resolved, feedback: [{ type: 'text', text: WITHHELD }] }
          else if (feedback !== decision.feedback) resolved = { ...resolved, feedback }
          if (resolved.info !== undefined && unsafe(resolved.info)) resolved = { ...resolved, info: REDACTED_INFO }
          return safeContexts(resolved)
        }

        // 工具提供的上下文会合并进最终结果，且无法通过后执行决策替换，
        // 因此任何无法证明的内容都会触发扣留。
        if (!resultContextsSafe(result)) return withheldDecision(WITHHELD_CONTEXT)

        // 失败结果会持久保留其错误文本（PTC 与 UI），因此不安全的错误文本或 info
        // 会扣留整个结果，而不是改写错误。
        if (result.isError) {
          const error = result.error as { message?: unknown; info?: unknown } | null | undefined
          if (unsafe(error?.message) || unsafe(error?.info) || unsafe(result.meta)) {
            return withheldDecision(WITHHELD_ERROR)
          }
          // 纵深防御：失败结果绝不能携带含凭据的值。当前运行时会拒绝这样的替换，
          // 但上游钩子或未来的运行时绝不能泄漏它。
          if (Object.hasOwn(result, 'value') && unsafe(result.value)) return withheldDecision(WITHHELD_ERROR)
          if (Object.hasOwn(decision, 'value') && unsafe(decision.value)) return withheldDecision(WITHHELD_ERROR)
          if (Object.hasOwn(decision, 'value')) {
            // clean 的替换交由运行时处理，当前运行时会拒绝它。
            return decision
          }
          const source = Object.hasOwn(decision, 'content') ? decision.content : result.content
          const masked = maskContent(source)
          if (masked === undefined) return withheldDecision(WITHHELD_ERROR)
          return safeContexts(masked === source ? decision : { ...decision, content: masked })
        }

        if (Object.hasOwn(decision, 'value')) {
          const resolved = resolveValue(decision, decision.value, exec, executable)
          if (resolved !== decision) return resolved
          // 运行时会从此值重新推导投影，因此在其候选 meta 也被证明为 clean 之前，
          // 该值不会被原样接受。
          if (!candidateMetaSafe(executable(), exec, decision.value)) return withheldDecision(WITHHELD)
          return safeContexts(decision)
        }

        // 仅内容替换仍会把 result.value 暴露给 PTC 程序。
        if (Object.hasOwn(decision, 'content')) {
          if (unsafe(decision.value) || unsafe(result.value) || unsafe(result.meta)) {
            return withheldDecision(WITHHELD)
          }
          const masked = maskContent(decision.content)
          if (masked === undefined) return withheldDecision(WITHHELD)
          return safeContexts(masked === decision.content ? decision : { ...decision, content: masked })
        }

        const resolved = resolveValue(decision, result.value, exec, executable)
        if (resolved !== decision) return resolved
        if (unsafe(result.meta)) return withheldDecision(WITHHELD)
        const masked = maskContent(result.content)
        if (masked === undefined) return withheldDecision(WITHHELD)
        return safeContexts(masked === result.content ? decision : { ...decision, content: masked })
      },
      { prepend: true },
    )
    const log = ctx.on(
      'tools/ptc-dispatch-log',
      async (_dispatch: unknown, next: () => Promise<unknown>): Promise<unknown> => {
        let content: unknown
        try {
          content = await next()
        } catch {
          // 否则运行时会退回到记录原始内容。
          return [logWithheldBlock()]
        }
        return redactLogContent(content)
      },
      { prepend: true },
    )
    return () => {
      log()
      post()
    }
  })
}
