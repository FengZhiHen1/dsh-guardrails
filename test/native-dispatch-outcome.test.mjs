// 命令目录根据注册表结果决定是否回退。故障和未建模必须保持可区分。

import assert from 'node:assert/strict'
import test from 'node:test'
import { NativeRegistry, createNativeRegistry } from '../dist/src/adapter/analysis/native/index.js'

const BASE = { dialect: 'posix', domain: 'host', context: { domain: 'host' }, origin: { entry: 'dispatch' }, condition: 'certain' }
const CONTEXT = { domain: 'host', platform: 'linux', cwd: '/fixture' }
const ANALYSIS_CONTEXT = { domain: 'host', cwd: process.cwd(), platform: process.platform }

test('归类：未注册程序为 unhandled（不在本注册表覆盖内）', async () => {
  const { matchNativeCommand } = await import('../dist/src/adapter/analysis/native/dispatch.js')
  for (const program of ['kubectl', 'tofu', 'git', 'npm']) {
    assert.equal(matchNativeCommand({ ...BASE, program, args: ['x'] }).kind, 'unhandled', program)
  }
})

test('归类：明确无风险（preview）与已处理但未建模（deferred/unmodeled）可区分', async () => {
  const { matchNativeCommand } = await import('../dist/src/adapter/analysis/native/dispatch.js')
  const preview = matchNativeCommand({ ...BASE, program: 'pulumi', args: ['destroy', '--preview-only'], enabledPacks: ['native.pulumi'] })
  assert.equal(preview.kind, 'no-risk')
  assert.equal(preview.status, 'preview')

  const deferred = matchNativeCommand({ ...BASE, program: 'pulumi', args: ['stack', 'rm', null], enabledPacks: ['native.pulumi'] })
  assert.equal(deferred.kind, 'unmodeled')
  assert.equal(deferred.status, 'deferred')

  // 明确无风险与未建模不是同一分支，且都不是 unhandled（程序确属本包覆盖）。
  assert.notEqual(preview.kind, deferred.kind)
  assert.notEqual(preview.kind, 'unhandled')
})

test('归类：hit 保留事实的来源、执行域与条件', async () => {
  const { matchNativeCommand } = await import('../dist/src/adapter/analysis/native/dispatch.js')
  const outcome = matchNativeCommand({
    ...BASE,
    program: 'terraform',
    args: ['destroy'],
    domain: 'wsl',
    origin: { entry: 'tf', commandIndex: 3 },
    condition: 'possible',
    enabledPacks: ['native.terraform'],
  })
  assert.equal(outcome.kind, 'hit')
  const fact = outcome.facts[0]
  assert.equal(fact.action, 'delete')
  assert.equal(fact.condition, 'possible', '条件应随事实保留')
  assert.equal(fact.domain, 'wsl', '执行域应随事实保留')
  assert.deepEqual(fact.origin, { entry: 'tf', commandIndex: 3 }, '来源应随事实保留')
})

test('注册表将不支持的执行域和条件保留为未知', async () => {
  const { matchNativeCommand } = await import('../dist/src/adapter/analysis/native/dispatch.js')
  const outcome = matchNativeCommand({
    ...BASE,
    program: 'terraform',
    args: ['destroy'],
    domain: 'unrecognized',
    condition: 'unrecognized',
  })
  assert.equal(outcome.kind, 'hit')
  assert.equal(outcome.facts[0].domain, 'unknown')
  assert.equal(outcome.facts[0].condition, 'unknown')
})

test('hit 携带代码处理器产出的结构化发现（候选）', async () => {
  const { matchNativeCommand } = await import('../dist/src/adapter/analysis/native/dispatch.js')
  // 合成一个“命中即产出事实 + 发现”的分析器包，验证发现被保留而非丢弃。
  const pack = {
    id: 'native.probe',
    name: 'Probe',
    description: 'synthetic probe pack',
    rules: [],
    analyzers: [
      {
        category: 'semantic-analyzer',
        id: 'native.probe.handler',
        description: 'emits one fact and one finding',
        program: 'probe',
        analyze: () => ({
          facts: [
            {
              action: 'delete',
              target: { kind: 'unknown', reason: 'remote-target', knownScope: ['probe wipe'] },
              recursive: false,
              preview: false,
              condition: 'certain',
              domain: 'host',
              origin: { entry: 'probe' },
            },
          ],
          findings: [{ kind: 'unverified-effect', reason: 'probe may delete remote state', knownScope: ['probe wipe'] }],
        }),
      },
    ],
  }
  const registry = new NativeRegistry({ packs: [pack] })
  const outcome = matchNativeCommand({ ...BASE, program: 'probe', args: ['wipe'], _registry: registry })
  assert.equal(outcome.kind, 'hit')
  assert.equal(outcome.facts.length, 1)
  assert.equal(outcome.findings.length, 1, '发现（候选）必须随 hit 保留')
  assert.equal(outcome.findings[0].kind, 'unverified-effect')
  assert.deepEqual(outcome.findings[0].knownScope, ['probe wipe'])
})

test('fault 由真实可触发的分析器抛错路径产生', async () => {
  const { matchNativeCommand } = await import('../dist/src/adapter/analysis/native/dispatch.js')
  const pack = {
    id: 'native.boom',
    name: 'Boom',
    description: 'analyzer that throws',
    rules: [],
    analyzers: [
      {
        category: 'semantic-analyzer',
        id: 'native.boom.handler',
        description: 'throws',
        program: 'boom',
        analyze: () => {
          throw new Error('kaboom from analyzer')
        },
      },
    ],
  }
  const registry = new NativeRegistry({ packs: [pack] })
  const outcome = matchNativeCommand({ ...BASE, program: 'boom', args: ['x'], _registry: registry })
  assert.equal(outcome.kind, 'fault', '分析器抛错必须归为 fault，而不是静默回退')
  assert.match(outcome.reason, /kaboom/)
  assert.ok(outcome.error instanceof Error, 'fault 携带原始错误供外层按原语义收口')
})

test('全链路：命中经真实分析器产出事实，且 default（无启用包）不产出增量事实', async () => {
  const { createExecutionAnalyzer } = await import('../dist/src/adapter/analysis/index.js')
  const analyzer = createExecutionAnalyzer()
  try {
    const withPack = await analyzer.analyze(
      { source: { kind: 'argv', executable: 'terraform', args: ['state', 'push', null] }, language: 'unknown', context: ANALYSIS_CONTEXT, origin: { entry: 'chain' } },
      { domainPacks: ['native.terraform'] },
    )
    const deletesWithPack = (withPack.operations ?? []).filter((op) => op.action === 'delete')
    assert.equal(deletesWithPack.length, 1, '启用 native.terraform 时 state push 动态操作数产出删除事实')
    // 事实保留来源（native 命中经命令目录发出后 origin 不丢失）。
    assert.deepEqual(deletesWithPack[0].origin, { entry: 'chain' })

    const noPack = await analyzer.analyze(
      { source: { kind: 'argv', executable: 'terraform', args: ['state', 'push', null] }, language: 'unknown', context: ANALYSIS_CONTEXT, origin: { entry: 'chain' } },
      { domainPacks: [] },
    )
    const deletesNoPack = (noPack.operations ?? []).filter((op) => op.action === 'delete')
    assert.equal(deletesNoPack.length, 0, '未启用领域包时不产生该增量事实，回退默认覆盖')
  } finally {
    await analyzer.dispose()
  }
})

// 保持对 createNativeRegistry 的静态可达性（锁定随附集合仍可构建）。
test('随附原生注册表可构建且含两包', () => {
  const ids = createNativeRegistry().list().map((pack) => pack.id)
  assert.deepEqual(ids.sort(), ['native.pulumi', 'native.terraform'])
})
