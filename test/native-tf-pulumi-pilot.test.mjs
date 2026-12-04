// Terraform/Pulumi pilot equivalence (Issue #6 stage 1). For the same argv the
// new native registry must produce the SAME structured operation facts as the
// existing analyzer in commands-remote.js. Simple literal forms are recognised
// declaratively; dynamic/complex forms are delegated to the existing handler.
// (Stage 2 wires this registry in as the production front door; this file keeps
// the stage-1 fact-equivalence checks. See native-tf-pulumi-dispatch.test.mjs
// for the dispatch-level integration equivalence.)

import assert from 'node:assert/strict'
import test from 'node:test'
import { resolveRemoteCommand } from '../dist/src/adapter/analysis/commands-remote.js'
import {
  NativeRegistry,
  createPilotRegistry,
  terraformPack,
  pulumiPack,
} from '../dist/src/adapter/analysis/native/index.js'

const CONTEXT = { domain: 'host', platform: 'linux', cwd: '/fixture' }
const ORIGIN = { entry: 'pilot-equivalence' }

/** The slice of a fact that defines the operation (shared by both paths). */
function project(fact) {
  return {
    action: fact.action,
    target: fact.target,
    recursive: fact.recursive,
    preview: fact.preview,
    details: fact.details,
  }
}

/** Facts emitted by the existing trusted handler for the same argv. */
function existingFacts(program, args) {
  const facts = []
  resolveRemoteCommand(program, args, { context: CONTEXT, origin: ORIGIN, condition: 'certain' }, {
    operation(action, target, options = {}) {
      facts.push(project({
        action,
        target,
        recursive: options.recursive ?? false,
        preview: options.preview === true,
        details: options.details,
      }))
    },
    candidate() {},
    gap() {},
    child() {},
  })
  return facts
}

function registryFacts(registry, program, args) {
  return registry.collect({ program, args, dialect: 'posix', domain: 'host', context: CONTEXT, origin: ORIGIN, condition: 'certain' })
    .facts.map(project)
}

// Simple literal forms the declarative rules are expected to cover on their own.
const DECLARATIVE_LITERAL = [
  ['terraform', ['destroy']],
  ['terraform', ['destroy', '-auto-approve']],
  ['terraform', ['apply', '-destroy', '-auto-approve']],
  ['terraform', ['state', 'rm', 'aws_instance.foo']],
  ['terraform', ['state', 'rm', 'a', 'b']],
  ['terraform', ['workspace', 'delete', 'prod']],
  ['terraform', ['workspace', 'delete']],
  ['pulumi', ['stack', 'rm', 'prod-old']],
  ['pulumi', ['--cwd', './prod', 'stack', 'rm', 'prod-old', '--yes']],
  ['pulumi', ['stack', 'rm']],
]

// Complex/dynamic forms: the declarative rules defer or model nothing, and the
// delegated code handler reproduces the existing fact (or the existing silence).
const DELEGATED = [
  ['terraform', ['state', 'rm', null]],
  ['terraform', ['plan']],
  ['terraform', ['apply']],
  ['terraform', ['destroy', '-help']],
  ['terraform', ['state', 'rm']],
  ['pulumi', ['stack', 'rm', null]],
  ['pulumi', ['stack', 'ls']],
  ['pulumi', ['preview']],
  ['pulumi', ['stack', 'rm', '--help']],
]

test('declarative rules alone reproduce the existing facts on simple literal argv', () => {
  for (const [program, args] of DECLARATIVE_LITERAL) {
    const registry = new NativeRegistry({ packs: [program === 'terraform' ? terraformPack : pulumiPack] })
    assert.deepEqual(registryFacts(registry, program, args), existingFacts(program, args),
      `${program} ${JSON.stringify(args)}: declarative facts must equal the existing analyzer`)
  }
})

test('the pilot registry (declarative + delegated handler) matches the existing facts everywhere', () => {
  const registry = createPilotRegistry()
  for (const [program, args] of [...DECLARATIVE_LITERAL, ...DELEGATED]) {
    assert.deepEqual(registryFacts(registry, program, args), existingFacts(program, args),
      `${program} ${JSON.stringify(args)}: registry facts must equal the existing analyzer`)
  }
})

test('simple literal forms are resolved by a declarative rule, not the handler', () => {
  const registry = createPilotRegistry()
  const expectedRuleId = new Map([
    ['terraform destroy', 'native.terraform.destroy'],
    ['terraform destroy -auto-approve', 'native.terraform.destroy'],
    ['terraform apply -destroy -auto-approve', 'native.terraform.apply-destroy'],
    ['terraform state rm aws_instance.foo', 'native.terraform.state-rm'],
    ['terraform workspace delete prod', 'native.terraform.workspace-delete'],
    ['pulumi stack rm prod-old', 'native.pulumi.stack-rm'],
  ])
  for (const [program, args] of DECLARATIVE_LITERAL) {
    const outcome = registry.match({ program, args, dialect: 'posix', domain: 'host', context: CONTEXT, origin: ORIGIN })
    const key = [program, ...args].join(' ')
    if (expectedRuleId.has(key)) {
      assert.equal(outcome.status, 'hit', `${key}: expected a declarative hit`)
      assert.equal(outcome.ruleId, expectedRuleId.get(key), `${key}: must be recognised declaratively`)
    }
  }
})

test('dynamic and unmodeled forms are delegated to the trusted handler', () => {
  const registry = createPilotRegistry()
  // A dynamic address is a real deletion; the handler reproduces the fact.
  const dynamic = registry.match({ program: 'terraform', args: ['state', 'rm', null], dialect: 'posix', domain: 'host', context: CONTEXT, origin: ORIGIN })
  assert.equal(dynamic.status, 'hit')
  assert.equal(dynamic.ruleId, 'native.terraform.handler')
  assert.equal(dynamic.facts[0].target.knownScope[0], 'terraform state rm (selection not literal)')

  // Pulumi's dynamic stack operand produces nothing in the existing handler.
  const pulumiDynamic = registry.match({ program: 'pulumi', args: ['stack', 'rm', null], dialect: 'posix', domain: 'host', context: CONTEXT, origin: ORIGIN })
  assert.equal(pulumiDynamic.status, 'deferred')
  assert.deepEqual(registryFacts(registry, 'pulumi', ['stack', 'rm', null]), [])
})

test('the pilot facts carry the shared target/details contract', () => {
  const registry = createPilotRegistry()
  const { facts } = registry.collect({ program: 'terraform', args: ['destroy'], dialect: 'posix', domain: 'host', context: CONTEXT, origin: ORIGIN })
  assert.equal(facts.length, 1)
  const fact = facts[0]
  assert.equal(fact.action, 'delete')
  assert.deepEqual(fact.target, { kind: 'unknown', reason: 'remote-target', knownScope: ['terraform state (destroy)'] })
  assert.deepEqual(fact.details, { remote: { provider: 'terraform', scope: 'terraform state (destroy)' } })
  assert.equal(fact.preview, false)
  assert.equal(fact.domain, 'host')
})
