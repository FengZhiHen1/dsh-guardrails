import type { NativeRegistry } from './registry.js'
import type { Dialect, ExecutionDomain, NativeDispatchOutcome } from './types.js'

// 外部提供者可能传入未知执行域，不能将其当作宿主域。
function executionDomain(value?: string): ExecutionDomain | undefined {
  switch (value) {
    case undefined:
    case 'host':
    case 'wsl':
    case 'ssh':
    case 'container':
    case 'remote':
      return value
    default:
      return 'unknown'
  }
}

export interface NativeMatchInput {
  registry: NativeRegistry
  program: string
  args: readonly (string | null)[]
  dialect?: Dialect
  domain?: string
  context?: Readonly<Record<string, unknown>>
  origin?: Readonly<Record<string, unknown>>
  condition?: string
}

/** 只有未接管的命令才能回退到远程命令目录。处理器故障须由分析入口统一报告。 */
export function matchNativeCommand(input: NativeMatchInput): NativeDispatchOutcome {
  const { registry, condition } = input
  const program = input.program.toLowerCase()
  // 不同工具对裸 `--` 后的操作数有不同解释，交给对应的语义处理器。
  if (!registry.handlesProgram(program) || input.args.includes('--')) return { kind: 'unhandled' }
  let outcome
  try {
    outcome = registry.match({
      program,
      args: input.args,
      dialect: input.dialect,
      domain: executionDomain(input.domain),
      context: input.context,
      origin: input.origin,
      condition: condition === undefined || condition === 'certain' || condition === 'possible' ? condition : 'unknown',
    })
  } catch (error) {
    return { kind: 'fault', error }
  }
  switch (outcome.status) {
    case 'hit':
      return { kind: 'hit', ruleId: outcome.ruleId, facts: outcome.facts, findings: outcome.findings }
    case 'preview':
    case 'recognized-no-risk':
      return { kind: 'no-risk', status: outcome.status, ruleId: outcome.ruleId }
    case 'deferred':
    case 'unmodeled':
      return { kind: 'unmodeled', status: outcome.status, reason: outcome.reason }
    case 'no-match':
      return { kind: 'unhandled' }
  }
}
