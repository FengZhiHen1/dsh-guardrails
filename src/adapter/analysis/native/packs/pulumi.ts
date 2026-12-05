// Pulumi pilot pack (Issue #6 stage 1). `pulumi stack rm [stack]` is expressed
// declaratively; the same flag tables as the current `pulumiCommand` are declared
// so operand roles match the existing behaviour. Dynamic operands and unmodeled
// flags defer to the existing trusted handler via `createPulumiAnalyzer`.
//
// As of Issue #6 stage 2 this pack is the production front door for pulumi;
// non-hit forms fall back to the handler.

import type { CommandRule, Pack, PolicyRule, SemanticAnalyzer } from '../types.js'
import { delegateRemote } from './delegate.js'

const DIALECTS = ['posix', 'powershell', 'cmd', 'unknown'] as const
// Copied verbatim from commands-remote.js so the declarative operand walk agrees
// with `skipGlobalFlags`/`collectNames` for the same argv.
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
      // Flags are compared case-SENSITIVELY to mirror the legacy `collectNames`
      // (its `flagName` lower-cases only long `--flag` spellings, so an uppercase
      // SHORT flag such as `-Y` is an unknown option there). An uppercase flag is
      // therefore left to the delegated handler, which reproduces the legacy
      // silence — never a divergent declarative hit.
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

/** Complex pulumi forms stay with the existing trusted handler. */
export function createPulumiAnalyzer(): SemanticAnalyzer {
  return {
    category: 'semantic-analyzer',
    id: 'native.pulumi.handler',
    description: 'Delegates complex pulumi forms to the existing commands-remote handler.',
    program: 'pulumi',
    analyze: (input) => delegateRemote('pulumi', input),
  }
}
