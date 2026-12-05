// Terraform 规则包。简单的破坏性子命令以声明式表达（可 JSON 序列化的匹配规格 +
// 事实模板）。声明式规则无法决定的一切——动态操作数、未枚举的标志、此处未建模的
// 子命令——通过 `createTerraformAnalyzer` 委托给 commands-remote.ts 中既有的受信任
// 处理器。
//
// 范围字符串照抄 `terraformCommand` 的行为，使声明式命中逐事实等价。本规则包是
// terraform 的生产前门；非命中形态回退到该处理器。`native.terraform.state-push`
// 是相对基础覆盖的**增量检测**：它建模既有处理器未覆盖的远端状态覆盖形态，仅在
// Terraform 领域包启用（如 Extended 预设）时生效；包停用后回到基础处理器的既有
// 行为（不产出事实、放行），默认覆盖不受影响。

import type { CommandRule, Pack, PolicyRule, SemanticAnalyzer } from '../types.js'
import { delegateRemote } from './delegate.js'

const DIALECTS = ['posix', 'powershell', 'cmd', 'unknown'] as const
const HELP_VERSION = ['--help', '-help', '-h', '--version', '-version', '-v'] as const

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
      globalFlags: { skipAssigned: true },
      operandFlags: { valueFlags: ['-lock', '-lock-timeout'], boolFlags: ['-force'] },
      previewFlags: [...HELP_VERSION],
    },
    emit: {
      action: 'delete',
      targetReason: 'remote-target',
      provider: 'terraform',
      scope: { kind: 'operands', prefix: 'terraform state push ', separator: ' ' },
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
    description: 'Delegates complex terraform forms to the existing commands-remote handler.',
    program: 'terraform',
    analyze: (input) => delegateRemote('terraform', input),
  }
}
