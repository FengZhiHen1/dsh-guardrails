import assert from 'node:assert/strict'
import test from 'node:test'
import { createExecutionAnalyzer } from '../dist/src/adapter/analysis/index.js'
import { NativeRegistry, createNativeRegistry } from '../dist/src/adapter/analysis/native/index.js'
import { matchNativeCommand } from '../dist/src/adapter/analysis/native/dispatch.js'

const BASE = {
  registry: createNativeRegistry(['native.terraform', 'native.pulumi']),
  dialect: 'posix',
  domain: 'host',
  context: { domain: 'host' },
  origin: { entry: 'dispatch' },
  condition: 'certain',
}
const ANALYSIS_CONTEXT = { domain: 'host', cwd: process.cwd(), platform: process.platform }

function argv(executable, args) {
  return {
    source: { kind: 'argv', executable, args },
    language: 'unknown',
    context: ANALYSIS_CONTEXT,
    origin: { entry: 'chain' },
  }
}

test('注册表区分未接管、预览、需要委托和未建模的命令', () => {
  for (const program of ['kubectl', 'tofu', 'git', 'npm']) {
    assert.equal(matchNativeCommand({ ...BASE, program, args: ['x'] }).kind, 'unhandled', program)
  }
  const preview = matchNativeCommand({ ...BASE, program: 'pulumi', args: ['destroy', '--preview-only'] })
  assert.equal(preview.kind, 'no-risk')
  assert.equal(preview.status, 'preview')
  const deferred = matchNativeCommand({ ...BASE, program: 'pulumi', args: ['stack', 'rm', null] })
  assert.equal(deferred.kind, 'unmodeled')
  assert.equal(deferred.status, 'deferred')
  assert.equal(matchNativeCommand({ ...BASE, program: 'pulumi', args: ['other'] }).status, 'unmodeled')
})

test('命中保留来源、执行域与条件，未识别的值保持未知', () => {
  for (const [domain, condition, expectedDomain, expectedCondition] of [
    ['wsl', 'possible', 'wsl', 'possible'],
    ['outside', 'unsupported', 'unknown', 'unknown'],
  ]) {
    const origin = { entry: 'tf', commandIndex: 3 }
    const outcome = matchNativeCommand({ ...BASE, program: 'terraform', args: ['destroy'], domain, condition, origin })
    assert.equal(outcome.kind, 'hit')
    const [fact] = outcome.facts
    assert.equal(fact.action, 'delete')
    assert.equal(fact.condition, expectedCondition)
    assert.equal(fact.domain, expectedDomain)
    assert.deepEqual(fact.origin, origin)
  }
})

// 使用实际命令目录与分析队列，只替换参与本次调用的受信任代码包。
function probeRegistry(analyze) {
  return new NativeRegistry({
    packs: [
      {
        id: 'native.probe',
        name: 'Probe',
        description: 'synthetic probe pack',
        rules: [],
        analyzers: [
          {
            category: 'semantic-analyzer',
            id: 'native.probe.handler',
            description: 'probe',
            program: 'probe',
            analyze,
          },
        ],
      },
    ],
  })
}

test('新包经生产分析入口发出事实和候选，同轮命令共享注册表', async (t) => {
  let calls = 0
  const selected = []
  const registry = probeRegistry((input) => {
    calls++
    return {
      facts: [
        {
          action: 'delete',
          target: { kind: 'unknown', reason: 'remote-target', knownScope: ['probe wipe'] },
          recursive: false,
          preview: false,
          condition: 'possible',
          domain: 'ssh',
          origin: { ...input.origin, commandIndex: calls },
        },
      ],
      findings: [{ kind: 'unverified-effect', reason: 'probe may delete remote state', knownScope: ['probe wipe'] }],
    }
  })
  const analyzer = createExecutionAnalyzer({
    registryFor(ids) {
      selected.push(ids)
      return ids.includes('native.probe') ? registry : createNativeRegistry(ids)
    },
    shell: {
      analyze(_, env) {
        env.command('probe', ['wipe'])
        env.command('probe', ['wipe'])
      },
    },
  })
  t.after(() => analyzer.dispose())
  const input = {
    language: 'bash',
    context: ANALYSIS_CONTEXT,
    origin: { entry: 'chain' },
    source: { kind: 'inline', text: 'probe wipe; probe wipe' },
  }
  const result = await analyzer.analyze(input, { domainPacks: ['native.probe'] })
  assert.equal(result.status, 'complete')
  assert.equal(calls, 2)
  assert.deepEqual(
    result.operations.map((op) => op.origin),
    [
      { entry: 'chain', commandIndex: 1 },
      { entry: 'chain', commandIndex: 2 },
    ],
  )
  for (const op of result.operations) {
    assert.equal(op.context.domain, 'ssh')
    assert.equal(op.condition, 'possible')
    assert.deepEqual(op.target.knownScope, ['probe wipe'])
  }
  assert.equal(result.candidates.length, 2)
  for (const finding of result.candidates) {
    assert.equal(finding.kind, 'unverified-effect')
    assert.equal(finding.reason, 'probe may delete remote state')
    assert.deepEqual(finding.knownScope, ['probe wipe'])
    assert.deepEqual(finding.origin, { entry: 'chain' })
  }
  const disabled = await analyzer.analyze(input, { domainPacks: [] })
  assert.equal(disabled.operations.length, 0)
  assert.equal(disabled.candidates.length, 0)
  assert.equal(calls, 2)
  assert.deepEqual(selected, [['native.probe'], []])
})

test('处理器异常由分析入口报告故障，诊断不含异常原文', async (t) => {
  const failure = new Error('synthetic-provider-failure')
  const registry = probeRegistry(() => {
    throw failure
  })
  const outcome = matchNativeCommand({ ...BASE, registry, program: 'probe', args: ['x'] })
  assert.equal(outcome.kind, 'fault')
  assert.equal(outcome.error, failure)
  const analyzer = createExecutionAnalyzer({ registryFor: () => registry })
  t.after(() => analyzer.dispose())
  const result = await analyzer.analyze(argv('probe', ['x']))
  assert.equal(result.status, 'fault')
  assert.deepEqual(result.gaps, [{ kind: 'analysis-failure', unitId: '1', origin: { entry: 'chain' } }])
  assert.deepEqual(result.operations, [])
  assert.deepEqual(result.candidates, [])
})

test('覆盖缺口记录具体识别状态，预览与未建模均不产生操作', async (t) => {
  const analyzer = createExecutionAnalyzer()
  t.after(() => analyzer.dispose())
  for (const [args, recognition] of [
    [['destroy', '--preview-only'], 'preview'],
    [['stack', 'rm', null], 'deferred'],
    [['other'], 'unmodeled'],
  ]) {
    const result = await analyzer.analyze(argv('pulumi', args), { domainPacks: ['native.pulumi'] })
    assert.equal(result.status, 'partial')
    assert.deepEqual(result.operations, [])
    assert.deepEqual(result.gaps, [{ kind: 'unmodeled-command', unitId: '1', origin: { entry: 'chain' }, recognition }])
  }
})

test('启用 Terraform 包后才产生 state push 增量事实', async (t) => {
  const analyzer = createExecutionAnalyzer()
  t.after(() => analyzer.dispose())
  const input = argv('terraform', ['state', 'push', null])
  const withPack = await analyzer.analyze(input, { domainPacks: ['native.terraform'] })
  assert.deepEqual(
    withPack.operations.map((op) => op.action),
    ['delete'],
  )
  assert.deepEqual(withPack.operations[0].origin, { entry: 'chain' })
  const noPack = await analyzer.analyze(input, { domainPacks: [] })
  assert.deepEqual(noPack.operations, [])
})

test('随附原生注册表可构建且含两包', () => {
  const ids = createNativeRegistry(['native.terraform', 'native.pulumi'])
    .list()
    .map((pack) => pack.id)
  assert.deepEqual(ids.sort(), ['native.pulumi', 'native.terraform'])
})
