// 对照远程处理器与原生分派，检查操作、覆盖缺口和最终判定。

import assert from 'node:assert/strict'
import test from 'node:test'
import { pulumiCommand, terraformCommand } from '../dist/src/adapter/analysis/commands-remote.js'
import { createNativeRegistry } from '../dist/src/adapter/analysis/native/index.js'
import { matchNativeCommand } from '../dist/src/adapter/analysis/native/dispatch.js'
import { createExecutionAnalyzer } from '../dist/src/adapter/analysis/index.js'
import { decide } from '../dist/src/core/decision.js'

const CONTEXT = { domain: 'host', platform: 'linux', cwd: '/fixture' }
const ANALYSIS_CONTEXT = { domain: 'host', cwd: process.cwd(), platform: process.platform }
const ORIGIN = { entry: 'tf-pulumi-dispatch' }
const EMPTY_INVENTORY = { kind: 'exact', count: 0, files: [], links: [], directories: [], roots: [], unknown: [] }

function project(fact) {
  return {
    action: fact.action,
    target: fact.target,
    recursive: fact.recursive,
    preview: fact.preview,
    details: fact.details,
  }
}

function remoteFacts(program, args) {
  const facts = []
  const handler = program === 'terraform' ? terraformCommand : pulumiCommand
  handler(args, { context: CONTEXT, origin: ORIGIN, condition: 'certain' }, {
    operation(action, target, options = {}) {
      facts.push(
        project({
          action,
          target,
          recursive: options.recursive ?? false,
          preview: options.preview === true,
          details: options.details,
        }),
      )
    },
    candidate() {},
  })
  return facts
}

function nativeFacts(program, args) {
  const outcome = matchNativeCommand({
    registry: createNativeRegistry(['native.terraform', 'native.pulumi']),
    program,
    args,
    dialect: 'posix',
    domain: 'host',
    context: CONTEXT,
    origin: ORIGIN,
    condition: 'certain',
  })
  return outcome.kind === 'hit' ? outcome.facts.map(project) : null
}

// 切片枚举的每一种形态，外加边界形态。
const CORPUS = [
  ['terraform', ['destroy']],
  ['terraform', ['destroy', '-auto-approve']],
  ['terraform', ['apply', '-destroy']],
  ['terraform', ['apply', '-destroy', '-auto-approve']],
  ['terraform', ['state', 'rm', 'aws_instance.foo']],
  ['terraform', ['state', 'rm', 'a', 'b']],
  ['terraform', ['state', 'rm', null]],
  ['terraform', ['state', 'rm', '-lock=false', 'aws.x']],
  ['terraform', ['workspace', 'delete', 'prod']],
  ['terraform', ['workspace', 'delete']],
  ['terraform', ['-chdir=./x', 'destroy']],
  ['terraform', ['plan']],
  ['terraform', ['validate']],
  ['terraform', ['apply', '-auto-approve']],
  ['terraform', ['destroy', '-help']],
  ['terraform', ['--version']],
  ['pulumi', ['stack', 'rm', 'prod-old']],
  ['pulumi', ['stack', 'rm']],
  ['pulumi', ['stack', 'rm', null]],
  ['pulumi', ['--cwd', './prod', 'stack', 'rm', 'prod-old', '--yes']],
  ['pulumi', ['stack', 'ls']],
  ['pulumi', ['stack', 'select', 'prod']],
  ['pulumi', ['preview']],
  ['pulumi', ['stack', 'rm', '--help']],
  // 边界形态：这些延迟到远程处理器；原生分派绝不可
  // 为它们产出偏离的事实。
  ['terraform', ['state', 'rm', '--', 'foo']],
  ['terraform', ['state', 'rm', '--', '-weird']],
  ['pulumi', ['stack', 'rm', '--']],
  ['pulumi', ['stack', 'rm', '--', 'foo']],
  ['pulumi', ['stack', 'rm', '-Y']],
  ['pulumi', ['stack', 'rm', '-S']],
]

test('简单的字面量子命令由原生注册表解析，而非处理器', () => {
  const handledNatively = [
    ['terraform', ['destroy']],
    ['terraform', ['apply', '-destroy']],
    ['terraform', ['state', 'rm', 'aws_instance.foo']],
    ['terraform', ['workspace', 'delete', 'prod']],
    ['pulumi', ['stack', 'rm', 'prod-old']],
    ['pulumi', ['stack', 'rm']],
  ]
  for (const [program, args] of handledNatively) {
    const facts = nativeFacts(program, args)
    assert.ok(facts && facts.length === 1, `${program} ${JSON.stringify(args)}: 原生注册表必须处理此简单形态`)
    assert.deepEqual(facts, remoteFacts(program, args))
  }
})

test('选项结束符交给基线处理器：注册表事实等于处理器基线', () => {
  // 裸 `--` 之后的形态由受信任处理器解释；注册表经其语义分析器运行同一处理器，
  // 故必须产出与基线逐项相同的事实（有则一致、无则不命中），而不是丢给另一条分派路。
  const cases = [
    ['terraform', ['state', 'rm', '--', 'foo']],
    ['terraform', ['state', 'rm', '--', '-weird']],
    ['pulumi', ['stack', 'rm', '--', 'foo']],
    ['pulumi', ['stack', 'rm', '--']],
  ]
  for (const [program, args] of cases) {
    const want = remoteFacts(program, args)
    const got = nativeFacts(program, args)
    if (want.length === 0) {
      assert.equal(got, null, `${program} ${JSON.stringify(args)}: 基线不产事实，注册表不得命中`)
    } else {
      assert.deepEqual(got, want, `${program} ${JSON.stringify(args)}: 注册表事实必须等于基线处理器`)
    }
  }
  // `terraform state rm -- foo` 基线确有删除事实，注册表必须复现（证明 `--` 覆盖未丢）。
  assert.equal(remoteFacts('terraform', ['state', 'rm', '--', 'foo']).length, 1)
  // 大写短标志在基线处理器中不被识别（flagName 只规范化长 `--flag`），基线不产事实。
  for (const [program, args] of [
    ['pulumi', ['stack', 'rm', '-Y']],
    ['pulumi', ['stack', 'rm', '-S']],
  ]) {
    assert.equal(nativeFacts(program, args), null, `${program} ${JSON.stringify(args)}: 注册表不得命中`)
    assert.deepEqual(remoteFacts(program, args), [])
  }
})

// --- 派发层：真实分析器，相同的操作/缺口/判定 -------------

const analyzer = createExecutionAnalyzer()
test.after(() => analyzer.dispose())

async function analyzeArgv(program, args, domainPacks) {
  return analyzer.analyze(
    {
      source: { kind: 'argv', executable: program, args },
      language: 'unknown',
      context: ANALYSIS_CONTEXT,
      origin: ORIGIN,
    },
    { domainPacks },
  )
}

for (const domainPacks of [[], ['native.terraform', 'native.pulumi']]) {
  test(`规则包${domainPacks.length ? '启用' : '停用'}时基础操作、缺口与判定保持一致`, async () => {
    for (const [program, args] of CORPUS) {
      const want = remoteFacts(program, args)
      const analysis = await analyzeArgv(program, args, domainPacks)
      assert.deepEqual(
        (analysis.operations ?? []).map(project),
        want,
        `${program} ${JSON.stringify(args)}: 分析器操作必须等于远程处理器事实`,
      )
      assert.deepEqual(analysis.candidates, [], `${program} ${JSON.stringify(args)}: 无候选`)
      const hasGap = (analysis.gaps ?? []).some((gap) => gap.kind === 'unmodeled-command')
      assert.equal(
        hasGap,
        want.length === 0,
        `${program} ${JSON.stringify(args)}: 非命中形态恰好增加一个 unmodeled-command 缺口`,
      )
      assert.equal(
        analysis.status,
        want.length === 0 ? 'partial' : 'complete',
        `${program} ${JSON.stringify(args)}: 分析状态`,
      )
      const decision = decide(
        {
          analysisStatus: analysis.status,
          operations: analysis.operations,
          candidates: analysis.candidates,
          gaps: analysis.gaps,
          identities: [],
          inventory: EMPTY_INVENTORY,
          protectedHits: [],
          exemptions: [],
          issues: [],
        },
        {},
      )
      assert.equal(
        decision.kind,
        want.length === 0 ? 'allow' : 'confirm',
        `${program} ${JSON.stringify(args)}: 判定必须匹配基线语义`,
      )
      if (want.length > 0) assert.equal(decision.ruleId, 'data.delete.dynamic')
    }
  })
}

test('包装器与非 posix dialect 仍解析为相同的删除 scope', async () => {
  const cases = [
    {
      source: { kind: 'argv', executable: 'terraform', args: ['destroy'] },
      powershell: false,
      pseudo: false,
      scope: 'terraform state (destroy)',
    },
    {
      source: { kind: 'argv', executable: 'terraform', args: ['destroy'] },
      powershell: true,
      pseudo: false,
      scope: 'terraform state (destroy)',
    },
  ]
  for (const { source, powershell, scope } of cases) {
    const analysis = await analyzer.analyze(
      { source, language: 'unknown', context: ANALYSIS_CONTEXT, origin: ORIGIN, powershell },
      { domainPacks: ['native.terraform'] },
    )
    const deletes = (analysis.operations ?? []).filter((operation) => operation.action === 'delete')
    assert.equal(deletes.length, 1, `期望 ${JSON.stringify(source)} 有一个删除事实`)
    assert.deepEqual(deletes[0].target, { kind: 'unknown', reason: 'remote-target', knownScope: [scope] })
  }
  // 透明包装器运行内层程序；事实即内层删除。
  const wrapped = await analyzer.analyze(
    {
      source: { kind: 'inline', text: 'sudo terraform destroy', language: 'bash' },
      language: 'bash',
      context: ANALYSIS_CONTEXT,
      origin: ORIGIN,
    },
    { domainPacks: ['native.terraform'] },
  )
  const wrappedDeletes = (wrapped.operations ?? []).filter((operation) => operation.action === 'delete')
  assert.equal(wrappedDeletes.length, 1, '被包装的 terraform destroy 必须保留其删除事实')
  assert.deepEqual(wrappedDeletes[0].target, {
    kind: 'unknown',
    reason: 'remote-target',
    knownScope: ['terraform state (destroy)'],
  })
})
