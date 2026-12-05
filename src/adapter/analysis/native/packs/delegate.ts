// 试点规则包的受信任代码处理器桥。声明式规则覆盖简单字面形态；其余/复杂形态
//（动态操作数、未枚举的标志组合、退出路径）委托给 commands-remote.js 中既有的
// 受信任处理器，而不是在此重新实现。这是复用，不是并行解析器：生产模块仍是那些
// 形态的唯一事实源。
//
// 本桥只捕获处理器的结构化输出（事实/发现）；绝不把结果变成决策，也绝不调用
// 执行工具。

import type { HandlerInput, HandlerResult, NativeFact, NativeFinding } from '../types.js'
import { resolveRemoteCommand } from '../../commands-remote.js'

interface CaptureOptions {
  readonly [key: string]: unknown
  readonly context: Readonly<Record<string, unknown>>
  readonly origin: Readonly<Record<string, unknown>>
  readonly condition: string
}

interface CaptureEnv {
  operation(action: string, target: unknown, options?: Record<string, unknown>): void
  candidate(kind: unknown, reason: unknown, knownScope?: unknown): void
  gap(kind: string): void
  child(): void
}

/** 为 `program` 运行既有的远程处理器，并返回其结构化事实/发现。domain、来源和
 * condition 来自请求信封。 */
export function delegateRemote(program: string, input: HandlerInput): HandlerResult {
  const facts: NativeFact[] = []
  const findings: NativeFinding[] = []
  const options: CaptureOptions = {
    context: { domain: input.domain, ...input.context },
    origin: input.origin,
    condition: input.condition,
  }
  const env: CaptureEnv = {
    operation(action, target, captured: Record<string, unknown> = {}) {
      facts.push({
        action,
        target: target as NativeFact['target'],
        recursive: (captured.recursive as boolean | 'unknown' | undefined) ?? false,
        preview: captured.preview === true,
        condition: ((captured.condition as string | undefined) ?? input.condition) as NativeFact['condition'],
        domain: input.domain,
        origin: input.origin,
        ...(captured.details !== undefined ? { details: captured.details as Readonly<Record<string, unknown>> } : {}),
      })
    },
    candidate(kind, reason, knownScope) {
      findings.push({
        kind: String(kind),
        reason: String(reason),
        ...(Array.isArray(knownScope) ? { knownScope: knownScope.map((value) => String(value)) } : {}),
      })
    },
    gap() {},
    child() {},
  }
  resolveRemoteCommand(program, [...input.args], options, env)
  return { facts, findings }
}
