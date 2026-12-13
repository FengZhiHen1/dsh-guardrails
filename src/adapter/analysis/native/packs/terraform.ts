// Terraform 规则包。简单的破坏性子命令以声明式表达（可 JSON 序列化的匹配规格 +
// 事实模板）。声明式规则无法决定的一切——动态操作数、未枚举的标志、此处未建模的
// 子命令——通过 `createTerraformAnalyzer` 委托给 commands-remote.ts 中的受信任处理器。
//
// 范围字符串与 `terraformCommand` 保持一致，使声明式命中逐事实等价。本规则包是
// terraform 的生产前门；非命中形态回退到该处理器。`native.terraform.state-push`
// 是相对基础覆盖的**增量检测**：它建模基础处理器未覆盖的远端状态覆盖形态，仅在
// Terraform 领域包启用（如 Extended 预设）时生效；包停用后回到基础处理器的既有
// 行为（不产出事实、放行），默认覆盖不受影响。

import type { CommandRule, Pack, PolicyRule, SemanticAnalyzer } from '../types.js'
import { runTrustedHandler } from './trusted-handler.js'
import { terraformCommand } from '../../commands-remote.js'
import { TERRAFORM_HELP_VERSION_FLAGS as HELP_VERSION } from '../../flags-data.js'

const DIALECTS = ['posix', 'powershell', 'cmd', 'unknown'] as const

const rules: CommandRule[] = [
  {
    category: 'command-recognition',
    id: 'native.terraform.destroy',
    description: '`terraform destroy` removes all managed infrastructure state.',
    program: 'terraform',
    dialect: [...DIALECTS],
    match: {
      subcommands: ['destroy'],
      caseInsensitiveTokens: true,
      globalFlags: { skipAssigned: true },
      previewFlags: [...HELP_VERSION],
    },
    emit: {
      action: 'delete',
      targetReason: 'remote-target',
      provider: 'terraform',
      scope: { kind: 'literal', text: 'terraform state (destroy)' },
    },
  },
  {
    category: 'command-recognition',
    id: 'native.terraform.apply-destroy',
    description: '`terraform apply -destroy` destroys managed infrastructure.',
    program: 'terraform',
    dialect: [...DIALECTS],
    match: {
      subcommands: ['apply'],
      requireAnyFlags: ['-destroy'],
      caseInsensitiveFlags: true,
      caseInsensitiveTokens: true,
      globalFlags: { skipAssigned: true },
      previewFlags: [...HELP_VERSION],
    },
    emit: {
      action: 'delete',
      targetReason: 'remote-target',
      provider: 'terraform',
      scope: { kind: 'literal', text: 'terraform state (destroy via apply)' },
    },
  },
  {
    category: 'command-recognition',
    id: 'native.terraform.state-rm',
    description: '`terraform state rm <addresses>` removes addresses from state.',
    program: 'terraform',
    dialect: [...DIALECTS],
    match: {
      subcommands: ['state', 'rm'],
      caseInsensitiveTokens: true,
      globalFlags: { skipAssigned: true },
      previewFlags: [...HELP_VERSION],
    },
    emit: {
      action: 'delete',
      targetReason: 'remote-target',
      provider: 'terraform',
      scope: { kind: 'operands', prefix: 'terraform state rm ', separator: ' ' },
    },
  },
  {
    category: 'command-recognition',
    id: 'native.terraform.workspace-delete',
    description: '`terraform workspace delete <name>` deletes a workspace.',
    program: 'terraform',
    dialect: [...DIALECTS],
    match: {
      subcommands: ['workspace', 'delete'],
      caseInsensitiveTokens: true,
      globalFlags: { skipAssigned: true },
      previewFlags: [...HELP_VERSION],
    },
    emit: {
      action: 'delete',
      targetReason: 'remote-target',
      provider: 'terraform',
      scope: {
        kind: 'firstOperand',
        prefix: 'terraform workspace delete ',
        fallback: 'terraform workspace delete (current workspace)',
      },
    },
  },
  {
    category: 'command-recognition',
    id: 'native.terraform.state-push',
    description: '`terraform state push <file>` overwrites the remote state with a local file.',
    program: 'terraform',
    dialect: [...DIALECTS],
    match: {
      subcommands: ['state', 'push'],
      caseInsensitiveTokens: true,
      // 动态/未知来源的本地 state（如 `$FILE` 或 `-` 之外无法解析的 token）仍属覆盖远端
      // 状态的删除意图：不因动态操作数落空放行，改以非字面量范围产出删除事实交由判定确认。
      literalOnly: false,
      globalFlags: { skipAssigned: true },
      // 官方 CLI：`terraform state push [options] PATH` 接受 `-force`、`-var`、`-var-file`、
      // `-ignore-remote-version` 以及后端通用 `-lock`/`-lock-timeout`。
      operandFlags: {
        valueFlags: ['-lock', '-lock-timeout', '-var', '-var-file'],
        boolFlags: ['-force', '-ignore-remote-version'],
      },
      previewFlags: [...HELP_VERSION],
    },
    emit: {
      action: 'delete',
      targetReason: 'remote-target',
      provider: 'terraform',
      scope: {
        kind: 'operands',
        prefix: 'terraform state push ',
        separator: ' ',
        fallback: 'terraform state push (state not literal)',
      },
    },
  },
]

const policies: PolicyRule[] = [
  {
    category: 'policy',
    id: 'native.terraform.policy',
    description: 'Terraform destructive facts feed the deletion family rule in core.',
    appliesTo: rules.map((rule) => rule.id),
    coreRuleIds: ['data.delete.dynamic'],
  },
]

export const terraformPack: Pack = {
  id: 'native.terraform',
  name: 'Terraform',
  description: 'Terraform state/infrastructure destruction.',
  rules,
  policies,
}

/** 复杂的 terraform 形态留给既有的受信任处理器。 */
export function createTerraformAnalyzer(): SemanticAnalyzer {
  return {
    category: 'semantic-analyzer',
    id: 'native.terraform.handler',
    description: 'Runs the trusted terraform handler for forms declarative rules defer.',
    program: 'terraform',
    analyze: (input) => runTrustedHandler(terraformCommand, input),
  }
}
