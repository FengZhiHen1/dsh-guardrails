// 主分派去硬编码回归。
//
// 证明前门的程序覆盖完全由已注册规则/分析器决定：主分派（commands.ts）不再硬编码
// “terraform/pulumi”，也没有“程序→包 id”映射表。注册表对任一程序只需回答
// `handlesProgram`，未覆盖的程序（或本次未启用的包）返回 unhandled，交由既有处理器。

import assert from 'node:assert/strict'
import test from 'node:test'
import { NativeRegistry, createNativeRegistry, pulumiPack, terraformPack } from '../dist/src/adapter/analysis/native/index.js'
import { matchNativeCommand } from '../dist/src/adapter/analysis/native/dispatch.js'
import { resolveRemoteCommand } from '../dist/src/adapter/analysis/commands-remote.js'

const BASE = { registry: createNativeRegistry(['native.terraform', 'native.pulumi']), dialect: 'posix', domain: 'host', context: { domain: 'host' } }

test('注册表按已注册条目回答程序覆盖，无需外部程序名清单', () => {
  const registry = createNativeRegistry(['native.terraform', 'native.pulumi'])
  assert.equal(registry.handlesProgram('terraform'), true)
  assert.equal(registry.handlesProgram('pulumi'), true)
  // 大小写不敏感，与匹配器一致。
  assert.equal(registry.handlesProgram('Terraform'), true)
  // 未注册的程序不由本注册表处理。
  assert.equal(registry.handlesProgram('kubectl'), false)
  assert.equal(registry.handlesProgram('tofu'), false)
})

test('新增规则包只需注册即可被识别，无需改主分派', () => {
  // 用一张最小声明式规则包模拟“新领域”，注册表直接对外暴露其覆盖与匹配能力。
  const widgetPack = {
    id: 'native.widget',
    name: 'Widget',
    description: 'widget',
    rules: [
      {
        category: 'command-recognition',
        id: 'native.widget.wipe',
        description: 'widget wipe',
        program: 'widgetctl',
        dialect: ['posix'],
        match: { subcommands: ['wipe'] },
        emit: {
          action: 'delete',
          targetReason: 'remote-target',
          provider: 'widget',
          scope: { kind: 'literal', text: 'widget wipe' },
        },
      },
    ],
  }
  const registry = new NativeRegistry({ packs: [widgetPack, pulumiPack] })
  assert.equal(registry.handlesProgram('widgetctl'), true)
  assert.equal(registry.handlesProgram('pulumi'), true)
  const outcome = registry.match({ program: 'widgetctl', args: ['wipe'], dialect: 'posix' })
  assert.equal(outcome.status, 'hit')
  assert.equal(outcome.ruleId, 'native.widget.wipe')
})

test('前门对未覆盖程序返回 unhandled（回退既有处理器），不依赖程序名分支', () => {
  for (const program of ['kubectl', 'tofu', 'git', 'npm']) {
    assert.equal(matchNativeCommand({ ...BASE, program, args: ['get', 'pods'] }).kind, 'unhandled',
      `${program}: 未覆盖程序必须交给既有处理器`)
  }
})

test('前门覆盖范围由启用的领域包决定（空集合 → 不产出）', () => {
  // 启用集合不含 pulumi 时，即使 pulumi 是内置包也不产出。
  assert.notEqual(matchNativeCommand({ ...BASE, program: 'pulumi', args: ['destroy'], registry: createNativeRegistry([]) }).kind, 'hit')
  assert.notEqual(
    matchNativeCommand({ ...BASE, program: 'pulumi', args: ['destroy'], registry: createNativeRegistry(['native.terraform']) }).kind,
    'hit',
    '只启用 terraform 不影响 pulumi',
  )
  const outcome = matchNativeCommand({ ...BASE, program: 'pulumi', args: ['destroy'], registry: createNativeRegistry(['native.pulumi']) })
  assert.equal(outcome.kind, 'hit')
  assert.equal(outcome.facts.length, 1)
  assert.equal(outcome.facts[0].action, 'delete')
  // 内置包集合与完整注册表一致。
  assert.deepEqual(
    matchNativeCommand({ ...BASE, program: 'pulumi', args: ['destroy'] }),
    outcome,
    '完整注册表与显式启用该包的结果一致',
  )
})

test('terraform/pulumi 与旧处理器事实仍等价（去硬编码不改变事实）', () => {
  // 直接调用（全量包）仍解析内置简单形态；`--` 等复杂形态仍延迟。
  for (const [program, args] of [
    ['terraform', ['destroy']],
    ['terraform', ['state', 'rm', 'a', 'b']],
    ['pulumi', ['stack', 'rm', 'prod']],
  ]) {
    const outcome = matchNativeCommand({ ...BASE, program, args })
    assert.equal(outcome.kind, 'hit', `${program} ${args.join(' ')}: 简单形态应命中`)
    assert.equal(outcome.facts.length, 1)
    assert.equal(outcome.facts[0].action, 'delete')
    assert.equal(outcome.facts[0].target.kind, 'unknown')
    assert.equal(outcome.facts[0].target.reason, 'remote-target')
  }
  // `--` 形态经注册表的受信任处理器处理（单次分派），仍产出与基线一致的删除事实。
  const endOfOpts = matchNativeCommand({ ...BASE, program: 'terraform', args: ['state', 'rm', '--', 'x'] })
  assert.equal(endOfOpts.kind, 'hit')
  assert.equal(endOfOpts.facts.length, 1)
  assert.equal(endOfOpts.facts[0].target.kind, 'unknown')
  assert.equal(endOfOpts.facts[0].target.knownScope[0], 'terraform state rm x')
})

test('通用分派不再识别试点程序名，试点只经注册表处理', () => {
  // 试点程序已移出远程目录：resolveRemoteCommand 不再识别它们。
  for (const name of ['terraform', 'pulumi']) {
    assert.equal(resolveRemoteCommand(name, ['destroy'], { context: { domain: 'host' }, origin: {} }, { operation() {}, candidate() {} }), false)
  }
})

// 保持对 pack 引用的静态可达性（避免未使用告警并锁定两包仍在随附集合内）。
test('随附集合仍包含 Terraform 与 Pulumi 两个规则包', () => {
  const ids = createNativeRegistry(['native.terraform', 'native.pulumi']).list().map((pack) => pack.id)
  assert.deepEqual(ids.sort(), [terraformPack.id, pulumiPack.id].sort())
})
