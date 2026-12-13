// 原生规则包基础设施：注册表校验、
// 声明式匹配的正/负用例，以及三职责
// 契约。此处不触碰生产派发器。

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
  createNativeRegistry,
} from '../dist/src/adapter/analysis/native/index.js'

const DIALECTS = ['posix', 'powershell', 'cmd', 'unknown']

function declarativeOnly(pack) {
  return new NativeRegistry({ packs: [pack] })
}

function assertThrowsCode(fn, code) {
  assert.throws(fn, (error) => {
    assert.ok(error instanceof RuleValidationError, `期望 RuleValidationError，实际得到 ${error}`)
    assert.equal(error.code, code)
    return true
  })
}

function scopeOf(outcome) {
  assert.equal(outcome.status, 'hit', `期望命中，实际得到 ${outcome.status}`)
  assert.equal(outcome.facts.length, 1)
  return outcome.facts[0].target.knownScope[0]
}

// --- 稳定 id ------------------------------------------------------------

test('稳定 id 接受 <pack>.<rule> 并拒绝畸形 id', () => {
  assert.equal(isStableId('native.terraform.destroy'), true)
  assert.equal(isStableId('a.b'), true)
  assert.equal(isStableId('terraform'), false, '单段不是稳定 id')
  assert.equal(isStableId('Native.Terraform'), false, '大写被拒绝')
  assert.equal(isStableId('native..destroy'), false, '空段被拒绝')
  assert.equal(isStableId(42), false)
})

// --- 注册表：原生干净注册 ------------------------------------

test('原生注册表注册 Terraform 与 Pulumi 规则包', () => {
  const registry = createNativeRegistry(['native.terraform', 'native.pulumi'])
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

// --- 注册表校验：对非法项大声失败 --------------------

test('跨包重复的规则 id 被拒绝', () => {
  const registry = new NativeRegistry({ packs: [terraformPack] })
  assertThrowsCode(
    () => registry.register({ ...terraformPack, id: 'native.terraform-copy', name: 'copy' }),
    'duplicate-id',
  )
})

test('畸形稳定 id 被拒绝', () => {
  assertThrowsCode(
    () => new NativeRegistry({ packs: [{ ...terraformPack, id: 'Terraform' }] }),
    'invalid-pack',
  )
})

test('未知字段被拒绝（规则无法夹带额外字段）', () => {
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

test('事实动作不能作为授权判定', () => {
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

test('未知 dialect 被拒绝', () => {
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

test('引用未知规则 id 的策略被拒绝', () => {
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

test('声明式规则包从 JSON 加载并拒绝未知键', () => {
  const json = JSON.parse(JSON.stringify(terraformPack))
  const loaded = loadDeclarativePack(json)
  assert.equal(loaded.id, 'native.terraform')
  assert.equal(loaded.rules.length, terraformPack.rules.length)
  json.rules[0].match.bogus = true
  assertThrowsCode(() => loadDeclarativePack(json), 'invalid-rule')
})

// --- 声明式匹配：Terraform 正/负例 -------------------

test('terraform 声明式规则产生预期的 scope 字符串', () => {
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

test('terraform 声明式规则不区分大小写匹配并跳过 -chdir=', () => {
  const registry = declarativeOnly(terraformPack)
  assert.equal(scopeOf(registry.match({ program: 'terraform', args: ['DESTROY'], dialect: 'posix' })),
    'terraform state (destroy)')
  assert.equal(scopeOf(registry.match({ program: 'terraform', args: ['-chdir=./env', 'destroy'], dialect: 'posix' })),
    'terraform state (destroy)')
})

test('terraform preview/help 与未建模形态不产生事实', () => {
  const registry = declarativeOnly(terraformPack)
  assert.equal(registry.match({ program: 'terraform', args: ['destroy', '-help'], dialect: 'posix' }).status, 'preview')
  assert.equal(registry.match({ program: 'terraform', args: ['--version'], dialect: 'posix' }).status, 'preview')
  assert.equal(registry.match({ program: 'terraform', args: ['plan'], dialect: 'posix' }).status, 'unmodeled')
  assert.equal(registry.match({ program: 'terraform', args: ['apply'], dialect: 'posix' }).status, 'unmodeled')
  // 动态操作数会延迟交给代码处理器，而非静默丢弃。
  assert.equal(registry.match({ program: 'terraform', args: ['state', 'rm', null], dialect: 'posix' }).status, 'deferred')
})

// --- 声明式匹配：Pulumi 正/负例 ----------------------

test('pulumi 声明式规则收集字面量 stack 名称并跳过其标志', () => {
  const registry = declarativeOnly(pulumiPack)
  assert.equal(scopeOf(registry.match({ program: 'pulumi', args: ['stack', 'rm', 'prod-old'], dialect: 'posix' })),
    'pulumi stack rm prod-old')
  assert.equal(scopeOf(registry.match({
    program: 'pulumi', args: ['--cwd', './prod', 'stack', 'rm', 'prod-old', '--yes'], dialect: 'posix',
  })), 'pulumi stack rm prod-old')
  assert.equal(scopeOf(registry.match({ program: 'pulumi', args: ['stack', 'rm'], dialect: 'posix' })),
    'pulumi stack rm (selected stack)')
})

test('pulumi 只读与 preview 形态不产生事实', () => {
  const registry = declarativeOnly(pulumiPack)
  assert.equal(registry.match({ program: 'pulumi', args: ['stack', 'ls'], dialect: 'posix' }).status, 'unmodeled')
  assert.equal(registry.match({ program: 'pulumi', args: ['preview'], dialect: 'posix' }).status, 'unmodeled')
  assert.equal(registry.match({ program: 'pulumi', args: ['stack', 'rm', '--help'], dialect: 'posix' }).status, 'preview')
})

// --- 直接匹配器：program / dialect 门控 -----------------------------

test('matchDeclarative 对不同 program 或排除的 dialect 返回不匹配', () => {
  const rule = terraformPack.rules[0]
  assert.equal(matchDeclarative(rule, { program: 'tofu', args: ['destroy'], dialect: 'posix' }).status, 'no-match')
  assert.equal(matchDeclarative(rule, { program: 'terraform', args: ['destroy'] }).status, 'hit')
})

// --- semantic-analyzer 类别可独立使用 ------------------

test('可注册语义分析器，并驱动延迟路径', () => {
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
