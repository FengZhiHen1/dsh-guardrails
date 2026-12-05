// Pulumi 试点规则包（Issue #6 阶段 1）。`pulumi stack rm [stack]` 以声明式表达；
// 声明与当前 `pulumiCommand` 相同的标志表，使操作数角色与既有行为一致。动态操作数
// 和未建模标志通过 `createPulumiAnalyzer` 委托给既有的受信任处理器。
//
// 自 Issue #6 阶段 2 起，本规则包是 pulumi 的生产前门；非命中形态回退到该处理器。

import type { CommandRule, Pack, PolicyRule, SemanticAnalyzer } from '../types.js'
import { delegateRemote } from './delegate.js'

const DIALECTS = ['posix', 'powershell', 'cmd', 'unknown'] as const
// 逐字照抄自 commands-remote.js，使声明式操作数遍历对同一 argv 与
// `skipGlobalFlags`/`collectNames` 一致。
const PULUMI_VALUE_FLAGS = [
  '-s',
  '--stack',
  '--cwd',
  '-C',
  '--color',
  '--logfile',
  '--logflow',
  '--logtostderr',
  '--logverbose',
  '--profiling',
  '--otel',
  '--tracing',
] as const
const PULUMI_BOOL_FLAGS = [
  '-y',
  '--yes',
  '-f',
  '--force',
  '--preserve-config',
  '--remove',
  '--non-interactive',
  '--json',
  '-v',
  '--verbose',
  '-d',
  '--debug',
  '-t',
  '--trace',
  '-h',
  '--help',
] as const

const rules: CommandRule[] = [
  {
    category: 'command-recognition',
    id: 'native.pulumi.stack-rm',
    description: '`pulumi stack rm [stack]` removes a stack and its history.',
    program: 'pulumi',
    dialect: [...DIALECTS],
    match: {
      subcommands: ['stack', 'rm'],
      // 标志区分大小写比较，以镜像遗留 `collectNames`（其 `flagName` 只对长
      // `--flag` 拼写做小写化，因此像 `-Y` 这样的大写短标志在那里是未知选项）。
      // 因此大写标志留给被委托的处理器，它复现遗留的静默——绝不产生有分歧的
      // 声明式命中。
      caseInsensitiveFlags: false,
      caseInsensitiveTokens: true,
      globalFlags: { valueFlags: [...PULUMI_VALUE_FLAGS], boolFlags: [...PULUMI_BOOL_FLAGS] },
      operandFlags: { valueFlags: [...PULUMI_VALUE_FLAGS], boolFlags: [...PULUMI_BOOL_FLAGS] },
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
    description: 'Delegates complex pulumi forms to the existing commands-remote handler.',
    program: 'pulumi',
    analyze: (input) => delegateRemote('pulumi', input),
  }
}
