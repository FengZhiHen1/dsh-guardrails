// 受信任代码处理器的直连捕获。声明式规则覆盖简单字面形态；其余/复杂形态（动态操作数、
// 未枚举的标志组合、退出路径、裸 `--`）由注册表内的语义分析器调用 commands-remote.ts 的
// 对应处理器运行，捕获其结构化事实/发现后交由注册表统一处理——这是复用同一处理器逻辑，
// 不是并行解析器。处理器只发出 operation/candidate，绝不把结果变成决策，也不调用执行工具。

import type { HandlerInput, HandlerResult, NativeFact, NativeFinding } from '../types.js'
import type { RemoteCommandEnv } from '../../command-types.js'
import type { Argv, CommandOptions } from '../../command-types.js'

/** 受信任处理器签名：argv 加 options 与 env，返回是否已发出事实。 */
type TrustedHandler = (args: Argv, options: CommandOptions, env: RemoteCommandEnv) => unknown

interface CaptureOptions {
  readonly [key: string]: unknown
  readonly context: Readonly<Record<string, unknown>>
  readonly origin: Readonly<Record<string, unknown>>
  readonly condition: string
}

/** 运行一个受信任处理器并返回其结构化事实/发现。domain、来源与 condition 来自请求信封。 */
export function runTrustedHandler(handler: TrustedHandler, input: HandlerInput): HandlerResult {
  const facts: NativeFact[] = []
  const findings: NativeFinding[] = []
  const options: CaptureOptions = {
    context: { domain: input.domain, ...input.context },
    origin: input.origin,
    condition: input.condition,
  }
  const env: RemoteCommandEnv = {
    operation(action, target, captured: Record<string, unknown> = {}) {
      facts.push({
        action,
        target,
        recursive: (captured.recursive as boolean | 'unknown' | undefined) ?? false,
        preview: captured.preview === true,
        condition: input.condition,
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
  }
  handler([...input.args], options, env)
  return { facts, findings }
}
