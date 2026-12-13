// Terraform/Pulumi 注册表集成等价性（Issue #6 阶段 2）。
//
// 原生规则注册表现已是 terraform 与 pulumi 在 resolveCommand 内的
// 生产前门：声明式（或委托）命中会
// 直接产出，其余一切形态回退到旧的 commands-remote
// 处理器。本测试锁定严格的等价门禁：
//
//   1. 前门事实：只要 `matchNativeCommand` 命中（kind==='hit'），事实必须
//      与同一 argv 下旧版 `resolveRemoteCommand` 的事实深度相等。
//      非命中在构造上回退旧处理器，逐字一致。
//   2. 派发层：对同一 argv 运行真实分析器，必须产出
//      旧版操作、相同的覆盖缺口行为（非命中形态
//      恰好加上调用方的 `unmodeled-command` 缺口），以及相同的 `decide`
//      结果。
//
// 语料覆盖切片点名的每个类别：destroy、apply -destroy、
// state rm <literal>、state rm <dynamic>、workspace delete、stack rm、只读 /
// preview / help、包装器、dialect，以及两种保持等价的
// 边界形态（`--`、大写短标志），它们延迟到旧路径。

import assert from 'node:assert/strict'
import test from 'node:test'
import { resolveRemoteCommand } from '../dist/src/adapter/analysis/commands-remote.js'
import { matchNativeCommand } from '../dist/src/adapter/analysis/native/dispatch.js'
import { createExecutionAnalyzer } from '../dist/src/adapter/analysis/index.js'
import { decide } from '../dist/src/core/decision.js'

const CONTEXT = { domain: 'host', platform: 'linux', cwd: '/fixture' }
const ANALYSIS_CONTEXT = { domain: 'host', cwd: process.cwd(), platform: process.platform }
const ORIGIN = { entry: 'tf-pulumi-dispatch' }
const EMPTY_INVENTORY = { kind: 'exact', count: 0, files: [], links: [], directories: [], roots: [], unknown: [] }

/** The slice of a fact that defines the operation. */
function project(fact) {
  return {
    action: fact.action,
    target: fact.target,
    recursive: fact.recursive,
    preview: fact.preview,
    details: fact.details,
  }
}

function legacyFacts(program, args) {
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

function frontDoorFacts(program, args) {
  const outcome = matchNativeCommand({
    program, args, dialect: 'posix', domain: 'host', context: CONTEXT, origin: ORIGIN, condition: 'certain',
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
  // 边界形态：这些延迟到旧处理器；前门绝不可
  // 为它们产出偏离的事实。
  ['terraform', ['state', 'rm', '--', 'foo']],
  ['terraform', ['state', 'rm', '--', '-weird']],
  ['pulumi', ['stack', 'rm', '--']],
  ['pulumi', ['stack', 'rm', '--', 'foo']],
  ['pulumi', ['stack', 'rm', '-Y']],
  ['pulumi', ['stack', 'rm', '-S']],
]

test('对每个语料 argv，前门事实与旧处理器事实相等', () => {
  for (const [program, args] of CORPUS) {
    const got = frontDoorFacts(program, args)
    const want = legacyFacts(program, args)
    // Null 表示「回退到旧实现」，它精确复现 `want`。
    assert.deepEqual(got === null ? want : got, want,
      `${program} ${JSON.stringify(args)}: 前门事实必须等于旧处理器`)
  }
})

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
    const facts = frontDoorFacts(program, args)
    assert.ok(facts && facts.length === 1,
      `${program} ${JSON.stringify(args)}: 原生注册表必须处理此简单形态`)
    assert.deepEqual(facts, legacyFacts(program, args))
  }
})

test('选项结束符与大写短标志延迟到旧处理器', () => {
  // 这是两种朴素声明式遍历会偏离的形态；
  // 前门返回 null，由旧处理器负责（等价门禁）。
  for (const [program, args] of [
    ['terraform', ['state', 'rm', '--', '-weird']],
    ['pulumi', ['stack', 'rm', '--', 'foo']],
    ['pulumi', ['stack', 'rm', '-Y']],
    ['pulumi', ['stack', 'rm', '--']],
  ]) {
    assert.equal(frontDoorFacts(program, args), null,
      `${program} ${JSON.stringify(args)}: 必须延迟到旧处理器`)
  }
})

// --- 派发层：真实分析器，相同的操作/缺口/判定 -------------

const analyzer = createExecutionAnalyzer()
test.after(() => analyzer.dispose())

async function analyzeArgv(program, args) {
  return analyzer.analyze({
    source: { kind: 'argv', executable: program, args },
    language: 'unknown',
    context: ANALYSIS_CONTEXT,
    origin: ORIGIN,
  })
}

test('派发层操作、缺口与判定与旧语义相等', async () => {
  for (const [program, args] of CORPUS) {
    const want = legacyFacts(program, args)
    const analysis = await analyzeArgv(program, args)
    assert.deepEqual((analysis.operations ?? []).map(project), want,
      `${program} ${JSON.stringify(args)}: 分析器操作必须等于旧事实`)
    assert.deepEqual(analysis.candidates, [],
      `${program} ${JSON.stringify(args)}: 无候选`)
    const hasGap = (analysis.gaps ?? []).some((gap) => gap.kind === 'unmodeled-command')
    assert.equal(hasGap, want.length === 0,
      `${program} ${JSON.stringify(args)}: 非命中形态恰好增加一个 unmodeled-command 缺口`)
    assert.equal(analysis.status, want.length === 0 ? 'partial' : 'complete',
      `${program} ${JSON.stringify(args)}: 分析状态`)
    const decision = decide({
      analysisStatus: analysis.status,
      operations: analysis.operations,
      candidates: analysis.candidates,
      gaps: analysis.gaps,
      identities: [],
      inventory: EMPTY_INVENTORY,
      protectedHits: [],
      exemptions: [],
      issues: [],
    }, {})
    assert.equal(decision.kind, want.length === 0 ? 'allow' : 'confirm',
      `${program} ${JSON.stringify(args)}: 判定必须匹配旧语义`)
    if (want.length > 0) assert.equal(decision.ruleId, 'data.delete.dynamic')
  }
})

test('包装器与非 posix dialect 仍解析为相同的删除 scope', async () => {
  const cases = [
    { source: { kind: 'argv', executable: 'terraform', args: ['destroy'] }, powershell: false, pseudo: false, scope: 'terraform state (destroy)' },
    { source: { kind: 'argv', executable: 'terraform', args: ['destroy'] }, powershell: true, pseudo: false, scope: 'terraform state (destroy)' },
  ]
  for (const { source, powershell, scope } of cases) {
    const analysis = await analyzer.analyze({ source, language: 'unknown', context: ANALYSIS_CONTEXT, origin: ORIGIN, powershell })
    const deletes = (analysis.operations ?? []).filter((operation) => operation.action === 'delete')
    assert.equal(deletes.length, 1, `期望 ${JSON.stringify(source)} 有一个删除事实`)
    assert.deepEqual(deletes[0].target, { kind: 'unknown', reason: 'remote-target', knownScope: [scope] })
  }
  // 透明包装器运行内层程序；事实即内层删除。
  const wrapped = await analyzer.analyze({
    source: { kind: 'inline', text: 'sudo terraform destroy', language: 'bash' },
    language: 'bash', context: ANALYSIS_CONTEXT, origin: ORIGIN,
  })
  const wrappedDeletes = (wrapped.operations ?? []).filter((operation) => operation.action === 'delete')
  assert.equal(wrappedDeletes.length, 1, '被包装的 terraform destroy 必须保留其删除事实')
  assert.deepEqual(wrappedDeletes[0].target, { kind: 'unknown', reason: 'remote-target', knownScope: ['terraform state (destroy)'] })
})
