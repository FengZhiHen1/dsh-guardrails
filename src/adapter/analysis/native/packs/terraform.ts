// Terraform pilot pack (Issue #6 stage 1). The simple destructive subcommands
// are expressed declaratively (JSON-serialisable match specs + fact templates).
// Anything the declarative rules cannot decide — dynamic operands, unenumerated
// flags, subcommands not modeled here — is delegated to the existing trusted
// handler in commands-remote.js through `createTerraformAnalyzer`.
//
// Scope strings are copied from `terraformCommand` behaviour so the declarative
// hits are fact-for-fact equivalent. As of Issue #6 stage 2 this pack is the
// production front door for terraform; non-hit forms fall back to the handler.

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

/** Complex terraform forms stay with the existing trusted handler. */
export function createTerraformAnalyzer(): SemanticAnalyzer {
  return {
    category: 'semantic-analyzer',
    id: 'native.terraform.handler',
    description: 'Delegates complex terraform forms to the existing commands-remote handler.',
    program: 'terraform',
    analyze: (input) => delegateRemote('terraform', input),
  }
}
