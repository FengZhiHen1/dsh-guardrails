// Pulumi 规则包。`pulumi stack rm [stack]` 以声明式表达，选项清单取自共享标志数据，
// 与远程处理器的操作数遍历保持一致。动态操作数与未建模标志通过 `createPulumiAnalyzer`
// 委托给 commands-remote.ts 中的受信任处理器。
//
// 本规则包是 pulumi 的生产前门；非命中形态回退到该处理器。`native.pulumi.destroy`
// 与 `native.pulumi.state-delete` 是相对基础覆盖的**增量检测**：它们建模基础处理器
// 未覆盖的破坏性形态，仅在 Pulumi 领域包启用（如 Extended 预设）时生效；包停用后
// 这些形态回到基础处理器的既有行为（不产出事实、放行），默认覆盖不受影响。

import type { CommandRule, Pack, PolicyRule, SemanticAnalyzer } from '../types.js'
import { runTrustedHandler } from './trusted-handler.js'
import { pulumiCommand } from '../../commands-remote.js'
import { PULUMI_BOOL_FLAGS, PULUMI_VALUE_FLAGS } from '../../flags-data.js'

const DIALECTS = ['posix', 'powershell', 'cmd', 'unknown'] as const
// 全局选项（子命令之前）与操作数选项（子命令之后）解析规则相同：从共享标志清单派生，
// 与远程处理器的已知选项保持一致。
function baseFlags(): { valueFlags: string[]; boolFlags: string[] } {
  return { valueFlags: [...PULUMI_VALUE_FLAGS], boolFlags: [...PULUMI_BOOL_FLAGS] }
}
// `pulumi state delete` 另外接受 `--all`（删除栈内全部资源）与 `--target-dependents`
//（连同依赖一并删除）。二者都是破坏性选择，必须被识别为标志而非未知操作数，否则带它们的
// 删除意图会落到未建模分支而放行。仅用于该规则，避免改变其它子命令的操作数遍历。
function stateDeleteFlags(): { valueFlags: string[]; boolFlags: string[] } {
  return {
    valueFlags: [...PULUMI_VALUE_FLAGS],
    boolFlags: [...PULUMI_BOOL_FLAGS, '--all', '--target-dependents'],
  }
}

const rules: CommandRule[] = [
  {
    category: 'command-recognition',
    id: 'native.pulumi.stack-rm',
    description: '`pulumi stack rm [stack]` removes a stack and its history.',
    program: 'pulumi',
    dialect: [...DIALECTS],
    match: {
      subcommands: ['stack', 'rm'],
      // 标志逐字区分大小写：只有共享清单里的小写拼写算已知标志，其它大小写形态交由
      // 被委托的处理器处理，声明式规则不静默改写其语义。
      caseInsensitiveFlags: false,
      caseInsensitiveTokens: true,
      globalFlags: baseFlags(),
      operandFlags: baseFlags(),
      previewFlags: ['--dry-run', '--dryrun', '--help'],
    },
    emit: {
      action: 'delete',
      targetReason: 'remote-target',
      provider: 'pulumi',
      scope: {
        kind: 'operands',
        prefix: 'pulumi stack rm ',
        separator: ' ',
        fallback: 'pulumi stack rm (selected stack)',
      },
    },
  },
  {
    category: 'command-recognition',
    id: 'native.pulumi.destroy',
    description: '`pulumi destroy` tears down every resource in the selected stack.',
    program: 'pulumi',
    dialect: [...DIALECTS],
    match: {
      subcommands: ['destroy'],
      caseInsensitiveFlags: false,
      caseInsensitiveTokens: true,
      globalFlags: baseFlags(),
      operandFlags: baseFlags(),
      // 官方 CLI：`pulumi destroy` 的预览开关是 `--preview-only`（并非 `--dry-run`），
      // 以及通用 `-h/--help`。仅这两种形态视为预览、不产出删除事实。
      previewFlags: ['--preview-only', '-h', '--help'],
    },
    emit: {
      action: 'delete',
      targetReason: 'remote-target',
      provider: 'pulumi',
      scope: { kind: 'literal', text: 'pulumi stack (destroy all resources)' },
    },
  },
  {
    category: 'command-recognition',
    id: 'native.pulumi.state-delete',
    description: '`pulumi state delete <urn>` removes a resource from the stack state.',
    program: 'pulumi',
    dialect: [...DIALECTS],
    match: {
      subcommands: ['state', 'delete'],
      caseInsensitiveFlags: false,
      caseInsensitiveTokens: true,
      // 动态 URN（如 `$URN` 或 `--all`）无法解析为字面量时仍属删除意图：不因动态操作数
      // 落空放行，改以非字面量范围产出删除事实，交由判定确认（与 `state rm` 的处理一致）。
      literalOnly: false,
      globalFlags: baseFlags(),
      operandFlags: stateDeleteFlags(),
      // 官方 CLI：`pulumi state delete` 无预览/dry-run 形态；仅通用 `-h/--help`。
      previewFlags: ['-h', '--help'],
    },
    emit: {
      action: 'delete',
      targetReason: 'remote-target',
      provider: 'pulumi',
      scope: {
        kind: 'operands',
        prefix: 'pulumi state delete ',
        separator: ' ',
        fallback: 'pulumi state delete (selection not literal)',
      },
    },
  },
]

const policies: PolicyRule[] = [
  {
    category: 'policy',
    id: 'native.pulumi.policy',
    description: 'Pulumi destructive facts feed the deletion family rule in core.',
    appliesTo: rules.map((rule) => rule.id),
    coreRuleIds: ['data.delete.dynamic'],
  },
]

export const pulumiPack: Pack = {
  id: 'native.pulumi',
  name: 'Pulumi',
  description: 'Pulumi stack destruction.',
  rules,
  policies,
}

/** 复杂的 pulumi 形态留给既有的受信任处理器。 */
export function createPulumiAnalyzer(): SemanticAnalyzer {
  return {
    category: 'semantic-analyzer',
    id: 'native.pulumi.handler',
    description: 'Runs the trusted pulumi handler for forms declarative rules defer.',
    program: 'pulumi',
    analyze: (input) => runTrustedHandler(pulumiCommand, input),
  }
}
