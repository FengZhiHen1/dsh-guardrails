// Terraform/Pulumi 原生注册表事实等价性。对同一 argv，原生注册表必须产出与
// commands-remote.js 中现有处理器相同的结构化操作事实：简单的字面量形态由声明式
// 规则识别；动态/复杂形态委托给现有处理器。注册表已接入为生产前门，本文件保留
// 事实等价校验；派发层集成等价性见 native-tf-pulumi-dispatch.test.mjs。

import assert from 'node:assert/strict'
import test from 'node:test'
import { pulumiCommand, terraformCommand } from '../dist/src/adapter/analysis/commands-remote.js'
import {
  NativeRegistry,
  createNativeRegistry,
  terraformPack,
  pulumiPack,
} from '../dist/src/adapter/analysis/native/index.js'

const CONTEXT = { domain: 'host', platform: 'linux', cwd: '/fixture' }
const ORIGIN = { entry: 'native-equivalence' }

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
  const handler = program === 'terraform' ? terraformCommand : pulumiCommand
  handler(args, { context: CONTEXT, origin: ORIGIN, condition: 'certain' }, {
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
  })
  return facts
}

function registryFacts(registry, program, args) {
  return registry.collect({ program, args, dialect: 'posix', domain: 'host', context: CONTEXT, origin: ORIGIN, condition: 'certain' })
    .facts.map(project)
}

// 声明式规则应能自行覆盖的简单字面量形态。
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

// 复杂/动态形态：声明式规则延迟或不做建模，
// 由委托的代码处理器复现现有事实（或保持现有的静默）。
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

test('仅声明式规则即可在简单字面量 argv 上复现现有事实', () => {
  for (const [program, args] of DECLARATIVE_LITERAL) {
    const registry = new NativeRegistry({ packs: [program === 'terraform' ? terraformPack : pulumiPack] })
    assert.deepEqual(registryFacts(registry, program, args), existingFacts(program, args),
      `${program} ${JSON.stringify(args)}: 声明式事实必须等于现有分析器`)
  }
})

test('原生注册表（声明式 + 委托处理器）处处与现有事实一致', () => {
  const registry = createNativeRegistry(['native.terraform', 'native.pulumi'])
  for (const [program, args] of [...DECLARATIVE_LITERAL, ...DELEGATED]) {
    assert.deepEqual(registryFacts(registry, program, args), existingFacts(program, args),
      `${program} ${JSON.stringify(args)}: 注册表事实必须等于现有分析器`)
  }
})

test('简单字面量形态由声明式规则解析，而非处理器', () => {
  const registry = createNativeRegistry(['native.terraform', 'native.pulumi'])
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
      assert.equal(outcome.status, 'hit', `${key}: 期望声明式命中`)
      assert.equal(outcome.ruleId, expectedRuleId.get(key), `${key}: 必须被声明式识别`)
    }
  }
})

test('动态与未建模形态委托给受信处理器', () => {
  const registry = createNativeRegistry(['native.terraform', 'native.pulumi'])
  // 动态地址是真实删除；处理器复现该事实。
  const dynamic = registry.match({ program: 'terraform', args: ['state', 'rm', null], dialect: 'posix', domain: 'host', context: CONTEXT, origin: ORIGIN })
  assert.equal(dynamic.status, 'hit')
  assert.equal(dynamic.ruleId, 'native.terraform.handler')
  assert.equal(dynamic.facts[0].target.knownScope[0], 'terraform state rm (selection not literal)')

  // Pulumi 的动态 stack 操作数在现有处理器中不产生任何结果。
  const pulumiDynamic = registry.match({ program: 'pulumi', args: ['stack', 'rm', null], dialect: 'posix', domain: 'host', context: CONTEXT, origin: ORIGIN })
  assert.equal(pulumiDynamic.status, 'deferred')
  assert.deepEqual(registryFacts(registry, 'pulumi', ['stack', 'rm', null]), [])
})

test('原生事实携带共享的 target/details 契约', () => {
  const registry = createNativeRegistry(['native.terraform', 'native.pulumi'])
  const { facts } = registry.collect({ program: 'terraform', args: ['destroy'], dialect: 'posix', domain: 'host', context: CONTEXT, origin: ORIGIN })
  assert.equal(facts.length, 1)
  const fact = facts[0]
  assert.equal(fact.action, 'delete')
  assert.deepEqual(fact.target, { kind: 'unknown', reason: 'remote-target', knownScope: ['terraform state (destroy)'] })
  assert.deepEqual(fact.details, { remote: { provider: 'terraform', scope: 'terraform state (destroy)' } })
  assert.equal(fact.preview, false)
  assert.equal(fact.domain, 'host')
})
