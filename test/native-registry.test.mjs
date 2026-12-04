// Native rule-pack infrastructure (Issue #6 stage 1): registry validation,
// declarative matching positive/negative cases, and the three-responsibility
// contract. Additive only — nothing here touches the production dispatcher.

import assert from 'node:assert/strict'
import test from 'node:test'
import {
  NativeRegistry,
  RuleValidationError,
  isStableId,
  loadCommandRule,
  loadDeclarativePack,
  matchDeclarative,
  terraformPack,
  pulumiPack,
  createPilotRegistry,
} from '../dist/src/adapter/analysis/native/index.js'

const DIALECTS = ['posix', 'powershell', 'cmd', 'unknown']

function declarativeOnly(pack) {
  return new NativeRegistry({ packs: [pack] })
}

function assertThrowsCode(fn, code) {
  assert.throws(fn, (error) => {
    assert.ok(error instanceof RuleValidationError, `expected RuleValidationError, got ${error}`)
    assert.equal(error.code, code)
    return true
  })
}

function scopeOf(outcome) {
  assert.equal(outcome.status, 'hit', `expected hit, got ${outcome.status}`)
  assert.equal(outcome.facts.length, 1)
  return outcome.facts[0].target.knownScope[0]
}

// --- stable ids ------------------------------------------------------------

test('stable ids accept <pack>.<rule> and reject malformed ids', () => {
  assert.equal(isStableId('native.terraform.destroy'), true)
  assert.equal(isStableId('a.b'), true)
  assert.equal(isStableId('terraform'), false, 'single segment is not a stable id')
  assert.equal(isStableId('Native.Terraform'), false, 'uppercase is rejected')
  assert.equal(isStableId('native..destroy'), false, 'empty segment is rejected')
  assert.equal(isStableId(42), false)
})

// --- registry: pilots register cleanly ------------------------------------

test('the pilot registry registers the Terraform and Pulumi packs', () => {
  const registry = createPilotRegistry()
  assert.equal(registry.list().length, 2)
  const ids = registry.ids()
  assert.ok(ids.includes('native.terraform.destroy'))
  assert.ok(ids.includes('native.terraform.state-rm'))
  assert.ok(ids.includes('native.terraform.workspace-delete'))
  assert.ok(ids.includes('native.terraform.apply-destroy'))
  assert.ok(ids.includes('native.terraform.handler'))
  assert.ok(ids.includes('native.pulumi.stack-rm'))
  assert.ok(ids.includes('native.pulumi.handler'))
  assert.equal(registry.get('native.terraform.destroy')?.category, 'command-recognition')
  assert.equal(registry.get('native.terraform.handler')?.category, 'semantic-analyzer')
  assert.equal(registry.get('native.terraform.policy')?.category, 'policy')
})

// --- registry validation: fail loudly on illegal items --------------------

test('duplicate rule ids are rejected across packs', () => {
  const registry = new NativeRegistry({ packs: [terraformPack] })
  assertThrowsCode(
    () => registry.register({ ...terraformPack, id: 'native.terraform-copy', name: 'copy' }),
    'duplicate-id',
  )
})

test('malformed stable ids are rejected', () => {
  assertThrowsCode(
    () => new NativeRegistry({ packs: [{ ...terraformPack, id: 'Terraform' }] }),
    'invalid-pack',
  )
})

test('unknown fields are rejected (a rule cannot smuggle extra fields)', () => {
  const rule = {
    category: 'command-recognition',
    id: 'native.example.rule',
    description: 'example',
    program: 'example',
    dialect: DIALECTS,
    match: { subcommands: ['rm'] },
    emit: { action: 'delete', targetReason: 'remote-target', provider: 'x', scope: { kind: 'literal', text: 's' } },
    effect: 'allow',
  }
  assertThrowsCode(() => loadCommandRule(rule), 'invalid-rule')
})

test('a fact action cannot be an authorisation verdict', () => {
  const rule = {
    category: 'command-recognition',
    id: 'native.example.rule',
    description: 'example',
    program: 'example',
    dialect: DIALECTS,
    match: { subcommands: ['rm'] },
    emit: { action: 'allow', targetReason: 'remote-target', provider: 'x', scope: { kind: 'literal', text: 's' } },
  }
  assertThrowsCode(() => loadCommandRule(rule), 'invalid-rule')
})

test('unknown dialects are rejected', () => {
  const rule = {
    category: 'command-recognition',
    id: 'native.example.rule',
    description: 'example',
    program: 'example',
    dialect: ['bash'],
    match: { subcommands: ['rm'] },
    emit: { action: 'delete', targetReason: 'remote-target', provider: 'x', scope: { kind: 'literal', text: 's' } },
  }
  assertThrowsCode(() => loadCommandRule(rule), 'invalid-rule')
})

test('a policy referencing an unknown rule id is rejected', () => {
  const broken = {
    ...pulumiPack,
    id: 'native.pulumi-broken',
    policies: [
      {
        category: 'policy',
        id: 'native.pulumi-broken.policy',
        description: 'broken reference',
        appliesTo: ['native.pulumi.nonexistent'],
        coreRuleIds: ['data.delete.dynamic'],
      },
    ],
  }
  assertThrowsCode(() => new NativeRegistry({ packs: [broken] }), 'invalid-pack')
})

test('a declarative pack loads from JSON and rejects unknown keys', () => {
  const json = JSON.parse(JSON.stringify(terraformPack))
  const loaded = loadDeclarativePack(json)
  assert.equal(loaded.id, 'native.terraform')
  assert.equal(loaded.rules.length, terraformPack.rules.length)
  json.rules[0].match.bogus = true
  assertThrowsCode(() => loadDeclarativePack(json), 'invalid-rule')
})

// --- declarative matching: Terraform positive/negative -------------------

test('terraform declarative rules produce the expected scope strings', () => {
  const registry = declarativeOnly(terraformPack)
  assert.equal(scopeOf(registry.match({ program: 'terraform', args: ['destroy'], dialect: 'posix' })),
    'terraform state (destroy)')
  assert.equal(scopeOf(registry.match({ program: 'terraform', args: ['destroy', '-auto-approve'], dialect: 'posix' })),
    'terraform state (destroy)')
  assert.equal(scopeOf(registry.match({ program: 'terraform', args: ['apply', '-destroy'], dialect: 'posix' })),
    'terraform state (destroy via apply)')
  assert.equal(scopeOf(registry.match({ program: 'terraform', args: ['state', 'rm', 'a', 'b'], dialect: 'posix' })),
    'terraform state rm a b')
  assert.equal(scopeOf(registry.match({ program: 'terraform', args: ['workspace', 'delete', 'prod'], dialect: 'posix' })),
    'terraform workspace delete prod')
  assert.equal(scopeOf(registry.match({ program: 'terraform', args: ['workspace', 'delete'], dialect: 'posix' })),
    'terraform workspace delete (current workspace)')
})

test('terraform declarative rules match case-insensitively and skip -chdir=', () => {
  const registry = declarativeOnly(terraformPack)
  assert.equal(scopeOf(registry.match({ program: 'terraform', args: ['DESTROY'], dialect: 'posix' })),
    'terraform state (destroy)')
  assert.equal(scopeOf(registry.match({ program: 'terraform', args: ['-chdir=./env', 'destroy'], dialect: 'posix' })),
    'terraform state (destroy)')
})

test('terraform preview/help and unmodeled forms produce no fact', () => {
  const registry = declarativeOnly(terraformPack)
  assert.equal(registry.match({ program: 'terraform', args: ['destroy', '-help'], dialect: 'posix' }).status, 'preview')
  assert.equal(registry.match({ program: 'terraform', args: ['--version'], dialect: 'posix' }).status, 'preview')
  assert.equal(registry.match({ program: 'terraform', args: ['plan'], dialect: 'posix' }).status, 'unmodeled')
  assert.equal(registry.match({ program: 'terraform', args: ['apply'], dialect: 'posix' }).status, 'unmodeled')
  // A dynamic operand is deferred to the code handler, not silently dropped.
  assert.equal(registry.match({ program: 'terraform', args: ['state', 'rm', null], dialect: 'posix' }).status, 'deferred')
})

// --- declarative matching: Pulumi positive/negative ----------------------

test('pulumi declarative rule collects literal stack names and skips its flags', () => {
  const registry = declarativeOnly(pulumiPack)
  assert.equal(scopeOf(registry.match({ program: 'pulumi', args: ['stack', 'rm', 'prod-old'], dialect: 'posix' })),
    'pulumi stack rm prod-old')
  assert.equal(scopeOf(registry.match({
    program: 'pulumi', args: ['--cwd', './prod', 'stack', 'rm', 'prod-old', '--yes'], dialect: 'posix',
  })), 'pulumi stack rm prod-old')
  assert.equal(scopeOf(registry.match({ program: 'pulumi', args: ['stack', 'rm'], dialect: 'posix' })),
    'pulumi stack rm (selected stack)')
})

test('pulumi read-only and preview forms produce no fact', () => {
  const registry = declarativeOnly(pulumiPack)
  assert.equal(registry.match({ program: 'pulumi', args: ['stack', 'ls'], dialect: 'posix' }).status, 'unmodeled')
  assert.equal(registry.match({ program: 'pulumi', args: ['preview'], dialect: 'posix' }).status, 'unmodeled')
  assert.equal(registry.match({ program: 'pulumi', args: ['stack', 'rm', '--help'], dialect: 'posix' }).status, 'preview')
})

// --- direct matcher: program / dialect gates -----------------------------

test('matchDeclarative returns no-match for a different program or excluded dialect', () => {
  const rule = terraformPack.rules[0]
  assert.equal(matchDeclarative(rule, { program: 'tofu', args: ['destroy'], dialect: 'posix' }).status, 'no-match')
  assert.equal(matchDeclarative(rule, { program: 'terraform', args: ['destroy'] }).status, 'hit')
})

// --- semantic-analyzer category is usable independently ------------------

test('a semantic analyzer can be registered and drives the deferred path', () => {
  const analyzer = {
    category: 'semantic-analyzer',
    id: 'native.widget.handler',
    description: 'widget analyzer',
    program: 'widget',
    analyze: () => ({
      facts: [{
        action: 'delete',
        target: { kind: 'unknown', reason: 'remote-target', knownScope: ['widget wipe'] },
        recursive: false,
        preview: false,
        condition: 'certain',
        details: { remote: { provider: 'widget', scope: 'widget wipe' } },
      }],
      findings: [],
    }),
  }
  const registry = new NativeRegistry({
    packs: [{ id: 'native.widget', name: 'Widget', description: 'test', rules: [], analyzers: [analyzer] }],
  })
  const outcome = registry.match({ program: 'widget', args: ['wipe'], dialect: 'posix' })
  assert.equal(outcome.status, 'hit')
  assert.equal(outcome.ruleId, 'native.widget.handler')
  assert.equal(scopeOf(outcome), 'widget wipe')
})
