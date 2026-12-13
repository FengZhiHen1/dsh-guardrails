// 目标证据适配器（src/adapter/evidence）的合成 fixture 测试。
//
// 每个破坏性用例都针对在
// 操作系统临时目录中新创建的隔离 fixture 目录运行（事后删除）：绝不派发任何真实用户路径、真实仓库或
// 危险输入。Git 探测被注入（`gitRun`），因此 git 用例中不运行任何子 git
// 进程；可重建豁免用例使用真实只读
// 证据适配器，因为其判定正是被测行为。git abort 状态
// 用例还会用 `git init` 新建一个只读 fixture 仓库（仅对其执行
// `rev-parse --absolute-git-dir`）。
//
// 纯身份匹配器被直接演练，使系统树逻辑可在
// 任意主机上测试；Windows 系统树身份用例在其他主机上跳过，而不是
// 假定存在一个当地不可能存在的环境。

import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { execFileSync } from 'node:child_process'
import { collectEvidence } from '../dist/src/adapter/evidence/index.js'
import { createExecutionAnalyzer } from '../dist/src/adapter/analysis/index.js'
import { decide, isProtectedPath, ALLOW_THRESHOLD } from '../dist/src/core/decision.js'
import { matchSystemTree, RULES } from '../dist/src/adapter/evidence/identity.js'
import { COUNT_THRESHOLD } from '../dist/src/adapter/evidence/inventory.js'
import { proveClean, proveRestore } from '../dist/src/adapter/evidence/git-proof.js'

/** 每项测试独占临时目录，清理范围只包含本次创建的文件。 */
async function makeFixture(t, { files = [], dirs = [] } = {}) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'guardrails-evidence-'))
  t.after(() => fs.rm(root, { recursive: true, force: true }))
  for (const rel of dirs) await fs.mkdir(path.join(root, rel), { recursive: true })
  for (const rel of files) {
    await fs.mkdir(path.dirname(path.join(root, rel)), { recursive: true })
    await fs.writeFile(path.join(root, rel), 'fixture')
  }
  return root
}

const hostContext = (cwd) => ({ domain: 'host', cwd, platform: process.platform })
const analysisWith = (operations, extra = {}) => ({ status: 'complete', operations, candidates: [], gaps: [], ...extra })
const deleteOp = (target, context, extra = {}) => ({
  action: 'delete', target, context, condition: 'certain', recursive: false, preview: false, ...extra,
})

test('受管文件目标在上限内全部解析，超过上限不得将前缀当作精确结果', async () => {
  for (const size of [1024, 1025]) {
    let resolved = 0
    const fsProvider = {
      async resolve(raw) {
        resolved++
        return { targetKey: raw, displayPath: raw }
      },
      async stat() { return { type: 'file' } },
    }
    const paths = Array.from({ length: size }, (_, i) => `fixture/${i}.txt`)
    const operation = deleteOp({ kind: 'exact', paths }, { domain: 'fs' }, { action: 'read-content' })
    const evidence = await collectEvidence(analysisWith([operation]), { fsProvider, isProtectedPath: () => false })
    const decision = decide(evidence, {})
    if (size === 1024) {
      assert.equal(resolved, size)
      assert.equal(evidence.inventory.kind, 'exact')
      assert.equal(decision.kind, 'allow')
    } else {
      assert.equal(evidence.inventory.kind, 'unreliable')
      assert.ok(evidence.inventory.unknown.includes('exact-target-budget'))
      assert.equal(decision.kind, 'deny')
      assert.equal(decision.ruleId, 'execution.check-failed')
      assert.equal(resolved, 0)
    }
  }
})

// --- 清点：精确目标 -------------------------------------------------

test('精确普通文件删除清点出一个被计文件', async (t) => {
  const root = await makeFixture(t, { files: ['a.txt', 'keep.txt'] })
  const evidence = await collectEvidence(analysisWith([
    deleteOp({ kind: 'exact', paths: ['a.txt'] }, hostContext(root)),
  ]), { isProtectedPath: () => false })
  assert.equal(evidence.analysisStatus, 'complete')
  assert.equal(evidence.inventory.kind, 'exact')
  assert.equal(evidence.inventory.count, 1)
  assert.deepEqual(evidence.inventory.files, [path.join(root, 'a.txt')])
  assert.deepEqual(evidence.inventory.links, [])
  assert.deepEqual(evidence.inventory.directories, [])
  assert.deepEqual(evidence.inventory.unknown, [])
  assert.deepEqual(evidence.identities, [])
  assert.deepEqual(evidence.protectedHits, [])
  assert.deepEqual(evidence.exemptions, [])
  assert.deepEqual(evidence.issues, [])
})

test('缺失的精确目标是已知零，而非未知', async (t) => {
  const root = await makeFixture(t, {})
  const evidence = await collectEvidence(analysisWith([
    deleteOp({ kind: 'exact', paths: ['absent.txt'] }, hostContext(root)),
  ]), { isProtectedPath: () => false })
  assert.equal(evidence.inventory.kind, 'exact')
  assert.equal(evidence.inventory.count, 0)
})

test('无可解析 cwd 的相对目标保持有意未知', async (t) => {
  const root = await makeFixture(t, { files: ['a.txt'] })
  const evidence = await collectEvidence(analysisWith([
    deleteOp({ kind: 'exact', paths: ['a.txt'] }, { domain: 'host', platform: process.platform }),
  ]), { isProtectedPath: () => false })
  // 有意为之的未知：观察计数保持有效；策略动态确认。
  assert.equal(evidence.inventory.kind, 'exact')
  assert.ok(evidence.inventory.unknown.includes('cwd-unresolved'))
})

// --- 清点：目录树、去重、指纹 -----------------------------------

test('计数相同但不同的树产生不同指纹', async (t) => {
  const treeA = await makeFixture(t, { files: ['a.txt', 'b.txt'] })
  const treeB = await makeFixture(t, { files: ['c.txt', 'd.txt'] })
  const evidenceA = await collectEvidence(analysisWith([
    deleteOp({ kind: 'exact', paths: [treeA] }, hostContext(treeA), { recursive: true }),
  ]), { isProtectedPath: () => false })
  const evidenceB = await collectEvidence(analysisWith([
    deleteOp({ kind: 'exact', paths: [treeB] }, hostContext(treeB), { recursive: true }),
  ]), { isProtectedPath: () => false })
  assert.equal(evidenceA.inventory.kind, 'exact')
  assert.equal(evidenceA.inventory.count, 2)
  assert.equal(evidenceB.inventory.count, 2)
  assert.notEqual(evidenceA.inventory.fingerprint, evidenceB.inventory.fingerprint)
  assert.ok(evidenceA.inventory.directories.includes(treeA))
})

test('精确计数在阈值处停止并报告下界', async (t) => {
  const root = await makeFixture(t, { files: Array.from({ length: 25 }, (unused, index) => `f${String(index).padStart(2, '0')}.txt`) })
  const evidence = await collectEvidence(analysisWith([
    deleteOp({ kind: 'exact', paths: [root] }, hostContext(root), { recursive: true }),
  ]), { isProtectedPath: () => false })
  assert.equal(evidence.inventory.kind, 'lower-bound')
  assert.equal(evidence.inventory.count, 21)
  assert.equal(evidence.inventory.files.length, 21)
})

test('模式目标保持不枚举，作为有意未知', async (t) => {
  const root = await makeFixture(t, { files: ['a.log'] })
  const evidence = await collectEvidence(analysisWith([
    deleteOp({ kind: 'pattern', base: root, pattern: '*.log', dialect: 'posix' }, hostContext(root)),
  ]), { isProtectedPath: () => false })
  // 观察计数（此处为零）保持精确；策略确认动态剩余部分。
  assert.equal(evidence.inventory.kind, 'exact')
  assert.ok(evidence.inventory.unknown.includes('pattern-unenumerated'))
  assert.equal(evidence.inventory.count, 0)
})

test('未知目标在清点中保留其分析原因', async (t) => {
  const root = await makeFixture(t, {})
  const evidence = await collectEvidence(analysisWith([
    deleteOp({ kind: 'unknown', reason: 'unresolved-target', knownScope: [root] }, hostContext(root)),
  ]), { isProtectedPath: () => false })
  assert.equal(evidence.inventory.kind, 'exact')
  assert.ok(evidence.inventory.unknown.includes('unresolved-target'))
  assert.deepEqual(evidence.inventory.roots, [])
})

test('遍历树内的 git 元数据是有意未知并确认（DSR-032 决策 2）', async (t) => {
  const root = await makeFixture(t, { files: ['keep.txt'], dirs: ['out/.git/objects'] })
  const evidence = await collectEvidence(analysisWith([
    deleteOp({ kind: 'subtree', root: path.join(root, 'out') }, hostContext(root), { recursive: true }),
  ]), { isProtectedPath: () => false })
  // DSR-032 决策 2：观察计数保持有效；.git 主体是有意为之的
  // 未知，而非 I/O 失败，因此清点并非不可靠，也不提出问题。
  assert.equal(evidence.inventory.kind, 'exact')
  assert.ok(evidence.inventory.unknown.includes('git-metadata-inside-tree'))
  assert.deepEqual(evidence.issues.filter((issue) => issue.kind === 'git-metadata-inside-tree'), [])
  // 行为契约更新（DSR-032 决策 2）：整树删除会确认，而
  // 非以 execution.check-failed 拒绝，其范围指明被销毁的 `.git`。
  const decision = decide(evidence, {})
  assert.equal(decision.kind, 'confirm')
  assert.notEqual(decision.ruleId, 'execution.check-failed')
  assert.ok(JSON.stringify(decision.scope).includes('.git'), `范围必须指明 .git：${JSON.stringify(decision.scope)}`)
})

// --- 真实分析器验收：被删除树内的 .git（DSR-032 决策 2） ---------

const pipelineAnalyzer = createExecutionAnalyzer()
test.after(() => pipelineAnalyzer.dispose())

async function analyzeDelete(text, cwd) {
  return pipelineAnalyzer.analyze({
    source: { kind: 'inline', text },
    language: 'bash',
    context: { domain: 'host', cwd, platform: process.platform },
    origin: { entry: 'target-evidence' },
  })
}

test('对含 .git 的树执行 rm -rf 以 .git 范围确认，绝不 check-failed（DSR-032 决策 2）', async (t) => {
  const parent = await makeFixture(t, {})
  const root = path.join(parent, 'repo')
  // 一个普通 `.git` 目录，并非真实仓库：身份探测不是此处
  // 的主题，且 fixture 必须能被普通递归删除移除。
  await fs.mkdir(path.join(root, '.git', 'objects'), { recursive: true })
  await fs.writeFile(path.join(root, 'keep.txt'), 'fixture')
  await fs.writeFile(path.join(root, 'notes.md'), 'fixture')
  // 真实分析器：`rm -rf repo`（cwd = 父目录）产生递归删除子树事实。
  const analysis = await analyzeDelete('rm -rf repo', parent)
  assert.equal(analysis.status, 'complete')
  const deleteOperation = analysis.operations.find((operation) => operation.action === 'delete')
  assert.ok(deleteOperation, '分析器必须产生删除事实')
  assert.deepEqual(deleteOperation.target, { kind: 'subtree', root: 'repo' })

  const evidence = await collectEvidence(analysis, { isProtectedPath: () => false })
  // 树内的 `.git` 是有意为之的未知，而非观察失败。
  assert.equal(evidence.inventory.kind, 'exact')
  assert.equal(evidence.inventory.count, 2) // keep.txt + notes.md；.git 内容不计入
  assert.ok(evidence.inventory.unknown.includes('git-metadata-inside-tree'))
  assert.deepEqual(evidence.issues.filter((issue) => issue.kind === 'git-metadata-inside-tree'), [])
  assert.deepEqual(evidence.identities, []) // 树本身不是 git 元数据主体

  const decision = decide(evidence, {})
  assert.equal(decision.kind, 'confirm')
  assert.notEqual(decision.ruleId, 'execution.check-failed')
  assert.equal(decision.ruleId, 'data.delete.bulk')
  // 用户可见范围指明也会被销毁的 `.git` 元数据。
  assert.ok(JSON.stringify(decision.scope).includes('git metadata (.git)'), JSON.stringify(decision.scope))
})

test('对完整仓库 .git 执行 rm -rf 是审批提示，而非绝对拒绝（DSR-033）', async (t) => {
  const parent = await makeFixture(t, { files: ['repo/.git/HEAD', 'repo/.git/objects/keep', 'repo/a.txt'] })
  const analysis = await analyzeDelete('rm -rf repo/.git', parent)
  const deleteOperation = analysis.operations.find((operation) => operation.action === 'delete')
  assert.ok(deleteOperation, '分析器必须产生删除事实')
  // DSR-033：身份层不再为完整
  // 仓库目标发出 catastrophic.git-metadata；清点记录有意未知，因此策略会询问。
  const evidence = await collectEvidence(analysis, { isProtectedPath: () => false })
  assert.deepEqual(evidence.identities, [])
  assert.ok(evidence.inventory.unknown.includes('git-repository-target'))
  const decision = decide(evidence, {})
  assert.equal(decision.kind, 'confirm')
  assert.match(decision.ruleId, /^data\.delete\./u)
  assert.ok(JSON.stringify(decision.scope).includes('complete Git repository metadata (.git)'))
})

test('链接 worktree 的 .git 指针不是完整仓库（DSR-033）', async (t) => {
  const parent = await makeFixture(t, { files: ['wt/.git', 'wt/a.txt', 'wt/b.txt'] })
  // 删除 worktree 树会计其普通文件（含指针）：较小 → 放行。
  const tree = await collectEvidence(analysisWith([
    deleteOp({ kind: 'subtree', root: 'wt' }, hostContext(parent), { recursive: true }),
  ]), { isProtectedPath: () => false })
  assert.deepEqual(tree.inventory.unknown, [], '.git 指针文件不是 git 元数据')
  assert.equal(tree.inventory.count, 3)
  assert.equal(decide(tree, {}).kind, 'allow')
  // 仅删除指针文件是普通的单文件删除。
  const pointer = await collectEvidence(analysisWith([
    deleteOp({ kind: 'subtree', root: 'wt/.git' }, hostContext(parent), { recursive: true }),
  ]), { isProtectedPath: () => false })
  assert.deepEqual(pointer.inventory.unknown, [])
  assert.equal(decide(pointer, {}).kind, 'allow')
})

test('裸仓库目录是审批提示（DSR-033）', async (t) => {
  const parent = await makeFixture(t, { files: ['repo.git/HEAD', 'repo.git/objects/keep', 'repo.git/refs/heads/main'] })
  const evidence = await collectEvidence(analysisWith([
    deleteOp({ kind: 'subtree', root: 'repo.git' }, hostContext(parent), { recursive: true }),
  ]), { isProtectedPath: () => false })
  assert.ok(evidence.inventory.unknown.includes('git-repository-target'))
  assert.deepEqual(evidence.identities, [])
  assert.equal(decide(evidence, {}).kind, 'confirm')
})

test('普通目录删除保持其 allow/confirm 分档（DSR-032 回归）', async (t) => {
  const small = await makeFixture(t, { files: ['a.txt', 'b.txt'] })
  const smallEvidence = await collectEvidence(analysisWith([
    deleteOp({ kind: 'subtree', root: small }, hostContext(small), { recursive: true }),
  ]), { isProtectedPath: () => false })
  assert.equal(smallEvidence.inventory.kind, 'exact')
  assert.equal(smallEvidence.inventory.count, 2)
  assert.deepEqual(smallEvidence.inventory.unknown, [])
  assert.equal(decide(smallEvidence, {}).kind, 'allow')

  const big = await makeFixture(t, { files: Array.from({ length: 25 }, (unused, index) => `f${String(index).padStart(2, '0')}.txt`) })
  const bigEvidence = await collectEvidence(analysisWith([
    deleteOp({ kind: 'subtree', root: big }, hostContext(big), { recursive: true }),
  ]), { isProtectedPath: () => false })
  assert.equal(bigEvidence.inventory.kind, 'lower-bound')
  const bigDecision = decide(bigEvidence, {})
  assert.equal(bigDecision.kind, 'confirm')
  assert.equal(bigDecision.ruleId, 'data.delete.bulk')
})

test('预览操作不删除任何内容且不计入', async (t) => {
  const root = await makeFixture(t, { files: ['a.txt', 'b.txt'] })
  const evidence = await collectEvidence(analysisWith([
    deleteOp({ kind: 'exact', paths: [root] }, hostContext(root), { recursive: true, preview: true }),
  ]), { isProtectedPath: () => false })
  assert.equal(evidence.inventory.kind, 'exact')
  assert.equal(evidence.inventory.count, 0)
  assert.deepEqual(evidence.inventory.files, [])
})

test('前置的非预览写入使后续删除清点失效', async (t) => {
  const root = await makeFixture(t, { files: ['a.txt'] })
  const evidence = await collectEvidence(analysisWith([
    { action: 'write-content', target: { kind: 'exact', paths: ['gen.txt'] }, context: hostContext(root), condition: 'certain', recursive: false, preview: false },
    deleteOp({ kind: 'exact', paths: [root] }, hostContext(root), { recursive: true }),
  ]), { isProtectedPath: () => false })
  // 后续删除的集合在写入执行前被观察；未变化的计数
  // 绝不可被读作授权。
  assert.equal(evidence.inventory.kind, 'exact')
  assert.ok(evidence.inventory.unknown.includes('preceding-mutation'))
  assert.ok(evidence.issues.some((issue) => issue.kind === 'invalidated-inventory' && issue.path === root))
})

test('删除范围之外的前置写入不使其失效', async (t) => {
  const root = await makeFixture(t, { files: ['a/keep.txt'] })
  const evidence = await collectEvidence(analysisWith([
    { action: 'write-content', target: { kind: 'exact', paths: ['other/gen.txt'] }, context: hostContext(root), condition: 'certain', recursive: false, preview: false },
    deleteOp({ kind: 'subtree', root: 'a' }, hostContext(root), { recursive: true }),
  ]), { isProtectedPath: () => false })
  assert.equal(evidence.inventory.kind, 'exact')
  assert.deepEqual(evidence.inventory.unknown, [])
  assert.deepEqual(evidence.issues.filter((issue) => issue.kind === 'invalidated-inventory'), [])
  assert.equal(evidence.inventory.count, 1)
})

test('不可解析的写入范围对后续删除失败关闭', async (t) => {
  const root = await makeFixture(t, { files: ['a/keep.txt'] })
  const evidence = await collectEvidence(analysisWith([
    { action: 'write-content', target: { kind: 'unknown', reason: 'unresolved-target' }, context: hostContext(root), condition: 'certain', recursive: false, preview: false },
    deleteOp({ kind: 'subtree', root: 'a' }, hostContext(root), { recursive: true }),
  ]), { isProtectedPath: () => false })
  assert.ok(evidence.inventory.unknown.includes('preceding-mutation'))
  assert.ok(evidence.issues.some((issue) => issue.kind === 'invalidated-inventory'))
})

test('预览写入不使后续删除清点失效', async (t) => {
  const root = await makeFixture(t, { files: ['a.txt'] })
  const evidence = await collectEvidence(analysisWith([
    { action: 'write-content', target: { kind: 'exact', paths: ['gen.txt'] }, context: hostContext(root), condition: 'certain', recursive: false, preview: true },
    deleteOp({ kind: 'exact', paths: ['a.txt'] }, hostContext(root)),
  ]), { isProtectedPath: () => false })
  assert.equal(evidence.inventory.kind, 'exact')
  assert.equal(evidence.inventory.count, 1)
})

// --- 受保护命中 ------------------------------------------------------------

test('受保护匹配被注入并报告路径加动作', async (t) => {
  const root = await makeFixture(t, { files: ['secret.env', 'plain.txt'] })
  const evidence = await collectEvidence(analysisWith([
    deleteOp({ kind: 'exact', paths: [root] }, hostContext(root), { recursive: true }),
    { action: 'read-content', target: { kind: 'exact', paths: [path.join(root, 'secret.env')] }, context: hostContext(root), condition: 'certain', recursive: false, preview: false },
  ]), { policy: { sensitiveFiles: [path.join(root, 'secret.env')] }, isProtectedPath: (value, policy, platform) => platform === process.platform && (policy.sensitiveFiles ?? []).includes(value) })
  assert.ok(evidence.protectedHits.some((hit) => hit.path === path.join(root, 'secret.env') && hit.action === 'delete'))
  assert.ok(evidence.protectedHits.some((hit) => hit.path === path.join(root, 'secret.env') && hit.action === 'read-content'))
  assert.equal(evidence.inventory.count, 2)
})

test('缺失受保护匹配器是显式阶段问题', async (t) => {
  const root = await makeFixture(t, { files: ['a.txt'] })
  const evidence = await collectEvidence(analysisWith([
    deleteOp({ kind: 'exact', paths: ['a.txt'] }, hostContext(root)),
  ]), {})
  assert.ok(evidence.issues.some((issue) => issue.kind === 'protected-matcher-missing'))
  assert.deepEqual(evidence.protectedHits, [])
})

// --- 可重建豁免（真实只读证据适配器） -------------------

async function makePythonProject(t) {
  return makeFixture(t, {
    files: ['pyproject.toml', 'app.py', '__pycache__/app.cpython-312.pyc'],
  })
}

test('已证明的可重建产物从计数中豁免', async (t) => {
  const root = await makePythonProject(t)
  // 精确具名产物：文件级记录保持可见（一个完全证明的包围
  // 目录会将其合并为目录记录）。
  const pyc = path.join(root, '__pycache__', 'app.cpython-312.pyc')
  const evidence = await collectEvidence(analysisWith([
    deleteOp({ kind: 'exact', paths: [pyc] }, hostContext(root)),
  ]), { workspaceRoot: root, isProtectedPath: () => false })
  const established = evidence.exemptions.filter((entry) => entry.path === pyc)
  assert.equal(established.length, 1)
  assert.equal(established[0].conclusion, 'established')
  assert.equal(established[0].kind, 'file')
  assert.equal(established[0].ruleId, 'py-pyc-file')
  assert.equal(evidence.inventory.count, 0) // 已证明产物不计入
  assert.equal(evidence.inventory.kind, 'exact')
})

test('无可信边界的形状匹配保持计入且未证', async (t) => {
  const root = await makePythonProject(t)
  const evidence = await collectEvidence(analysisWith([
    deleteOp({ kind: 'exact', paths: [root] }, hostContext(root), { recursive: true }),
  ]), { isProtectedPath: () => false })
  const pyc = path.join(root, '__pycache__', 'app.cpython-312.pyc')
  const unproven = evidence.exemptions.filter((entry) => entry.path === pyc)
  assert.equal(unproven.length, 1)
  assert.equal(unproven[0].conclusion, 'unproven')
  assert.equal(unproven[0].ruleId, 'py-pyc-file')
  assert.equal(evidence.inventory.count, 3) // 仅形状绝不减少计数
})

// --- 目录级可重建证据（R-14，批量删除白名单「目录级」） ---------

test('完全证明可重建叶子的目录一次性豁免', async (t) => {
  const root = await makeFixture(t, {
    files: ['pyproject.toml', 'a.py', 'b.py', '__pycache__/a.cpython-312.pyc', '__pycache__/b.cpython-312.pyc'],
  })
  const evidence = await collectEvidence(analysisWith([
    deleteOp({ kind: 'exact', paths: [root] }, hostContext(root), { recursive: true }),
  ]), { workspaceRoot: root, isProtectedPath: () => false })
  const cache = path.join(root, '__pycache__')
  const dirRecords = evidence.exemptions.filter((entry) => entry.path === cache)
  assert.equal(dirRecords.length, 1) // 父目录只报告一次
  assert.equal(dirRecords[0].kind, 'directory')
  assert.equal(dirRecords[0].ruleId, 'data.delete.rebuildable')
  assert.equal(dirRecords[0].conclusion, 'established')
  // 最大目录内的逐文件记录由其覆盖。
  assert.deepEqual(evidence.exemptions.filter((entry) => entry.kind === 'file' && entry.conclusion === 'established' && entry.path.startsWith(cache)), [])
  // 只计项目自身文件：pyproject.toml、a.py、b.py。
  assert.equal(evidence.inventory.count, 3)
})

test('一个未证叶子使整个目录逐叶计入', async (t) => {
  const root = await makeFixture(t, {
    files: ['pyproject.toml', 'a.py', 'b.py', '__pycache__/a.cpython-312.pyc', '__pycache__/b.cpython-312.pyc', '__pycache__/CACHEDIR.TAG'],
  })
  const evidence = await collectEvidence(analysisWith([
    deleteOp({ kind: 'exact', paths: [root] }, hostContext(root), { recursive: true }),
  ]), { workspaceRoot: root, isProtectedPath: () => false })
  const cache = path.join(root, '__pycache__')
  assert.deepEqual(evidence.exemptions.filter((entry) => entry.kind === 'directory'), [])
  // 文件级证据仍独立适用于每个已证明叶子。
  assert.equal(evidence.exemptions.filter((entry) => entry.kind === 'file' && entry.conclusion === 'established').length, 2)
  // CACHEDIR.TAG 不匹配任何可重建规则，会被计入。
  assert.equal(evidence.inventory.count, 4)
})

test('仅名称的构建目录绝不授予豁免', async (t) => {
  const root = await makeFixture(t, { files: ['dist/app.js', 'dist/app.js.map', 'readme.md'] })
  const evidence = await collectEvidence(analysisWith([
    deleteOp({ kind: 'exact', paths: [path.join(root, 'dist')] }, hostContext(root), { recursive: true }),
  ]), { workspaceRoot: root, isProtectedPath: () => false })
  assert.deepEqual(evidence.exemptions, [])
  assert.equal(evidence.inventory.count, 2) // 两个叶子都保持计入
  assert.ok(evidence.inventory.directories.includes(path.join(root, 'dist')))
})

// --- git 操作（注入探测，无真实 git 子进程） -------------------------

test('git clean 证据将 Would-remove 行转为计数路径', async (t) => {
  const root = await makeFixture(t, {})
  const gitRun = async () => ({ stdout: 'Would remove a.txt\nWould remove dir/\n' })
  const evidence = await collectEvidence(analysisWith([
    {
      action: 'git-clean', target: { kind: 'unknown', reason: 'git-evidence' },
      context: hostContext(root), condition: 'certain', recursive: false, preview: false,
      details: { command: 'clean', args: ['-d'], global: [] },
    },
  ]), { isProtectedPath: () => false, gitRun })
  assert.equal(evidence.inventory.kind, 'exact')
  assert.equal(evidence.inventory.count, 1)
  assert.deepEqual(evidence.inventory.files, [path.join(root, 'a.txt')])
  assert.deepEqual(evidence.inventory.directories, [path.join(root, 'dir')])
})

test('输出不可解析的 git clean 证据保持未知', async (t) => {
  const root = await makeFixture(t, {})
  const gitRun = async () => ({ stdout: 'fatal: something else\n' })
  const evidence = await collectEvidence(analysisWith([
    {
      action: 'git-clean', target: { kind: 'unknown', reason: 'git-evidence' },
      context: hostContext(root), condition: 'certain', recursive: false, preview: false,
      details: { command: 'clean', args: ['-d'], global: [] },
    },
  ]), { isProtectedPath: () => false, gitRun })
  assert.equal(evidence.inventory.kind, 'unreliable')
  assert.ok(evidence.inventory.unknown.includes('git-clean-unparseable'))
  assert.ok(evidence.issues.some((issue) => issue.kind === 'git-evidence'))
})

// --- git-proof clean/restore（从退役的 git-evidence 计数 API 迁移） ---

test('proveClean 为忽略文件转发 -x，并在超过截止后给出未知', async () => {
  const seen = []
  const run = async (argv) => {
    seen.push(argv.slice())
    return { stdout: argv.includes('-x') ? 'Would remove keep.txt\nWould remove noise.log\n' : 'Would remove keep.txt\n' }
  }
  const plain = await proveClean({ cwd: 'C:/repo', run })
  assert.equal(plain.state, 'known')
  assert.equal(plain.entries.length, 1)
  const ignored = await proveClean({ cwd: 'C:/repo', ignored: true, run })
  assert.equal(ignored.state, 'known')
  assert.equal(ignored.entries.length, 2)
  // -x 标志到达试运行探测；普通探测则省略它。
  assert.ok(seen[0].includes('-d') && !seen[0].includes('-x'))
  assert.ok(seen[1].includes('-x'))
  const expired = await proveClean({ cwd: 'C:/repo', deadlineAt: Date.now() - 1000 })
  assert.equal(expired.state, 'unknown')
  assert.equal(expired.reason, 'deadline')
  const failed = await proveClean({
    cwd: 'C:/repo',
    run: async () => { throw Object.assign(new Error('boom'), { code: 128 }) },
  })
  assert.equal(failed.state, 'unknown')
  assert.equal(failed.reason, 'git-clean-failed')
})

test('proveRestore 将空路径视为无可恢复，并将探测失败报告为未知', async () => {
  const empty = await proveRestore({ cwd: 'C:/repo', paths: [] })
  assert.deepEqual(empty, { state: 'known', paths: [] })
  const failed = await proveRestore({
    cwd: 'C:/repo',
    paths: ['a.txt'],
    run: async () => { throw Object.assign(new Error('killed'), { code: 128 }) },
  })
  assert.equal(failed.state, 'unknown')
})

test('脏 worktree 移除报告为 git 风险，而非计数', async (t) => {
  const root = await makeFixture(t, {})
  const worktree = path.join(root, 'wt')
  const gitRun = async (argv) => {
    if (argv.includes('worktree')) {
      return { stdout: `worktree ${root}\nHEAD a\nbranch refs/heads/main\n\nworktree ${worktree}\nHEAD b\nbranch refs/heads/topic\n` }
    }
    if (argv.includes('rev-parse')) return { stdout: root }
    if (argv.includes('symbolic-ref')) return { stdout: 'refs/heads/topic' }
    if (argv.includes('status')) return { stdout: ' M file.txt\n' }
    throw new Error(`unexpected probe: ${argv.join(' ')}`)
  }
  const evidence = await collectEvidence(analysisWith([
    {
      action: 'git-worktree-remove', target: { kind: 'unknown', reason: 'git-evidence' },
      context: hostContext(root), condition: 'certain', recursive: false, preview: false,
      details: { command: 'worktree', args: ['remove', 'wt'], global: [] },
    },
  ]), { isProtectedPath: () => false, gitRun })
  assert.deepEqual(evidence.gitRisk, { paths: [worktree], reason: 'untracked-or-modified' })
  assert.equal(evidence.inventory.count, 0)
})

test('restore 位置操作数是 pathspec，并在无 -- 下探测', async (t) => {
  const root = await makeFixture(t, {})
  const seen = []
  const gitRun = async (argv) => { seen.push(argv); return { stdout: ' M main\n' } }
  const evidence = await collectEvidence(analysisWith([
    {
      action: 'git-restore', target: { kind: 'unknown', reason: 'git-evidence' },
      context: hostContext(root), condition: 'certain', recursive: false, preview: false,
      details: { command: 'restore', args: ['main'], global: [] },
    },
  ]), { isProtectedPath: () => false, gitRun })
  // `git restore main`：`main` 是 pathspec，因此被计数，绝不含糊。
  assert.deepEqual(seen, [['-C', root, 'status', '--porcelain', '-uno', '--', 'main']])
  assert.equal(evidence.inventory.kind, 'exact')
  assert.equal(evidence.inventory.count, 1)
  assert.ok(evidence.inventory.files.includes(path.join(root, 'main')))
  assert.deepEqual(evidence.issues, [])
})

test('restore --source/-s 消耗 tree-ish 并探测 pathspec', async (t) => {
  const root = await makeFixture(t, {})
  for (const args of [['--source=HEAD~1', 'apps'], ['--source', 'HEAD~1', 'apps'], ['-s', 'HEAD~1', 'apps']]) {
    const seen = []
    const gitRun = async (argv) => { seen.push(argv); return { stdout: ' M apps\n' } }
    const evidence = await collectEvidence(analysisWith([
      {
        action: 'git-restore', target: { kind: 'unknown', reason: 'git-evidence' },
        context: hostContext(root), condition: 'certain', recursive: false, preview: false,
        details: { command: 'restore', args, global: [] },
      },
    ]), { isProtectedPath: () => false, gitRun })
    assert.deepEqual(seen, [['-C', root, 'status', '--porcelain', '-uno', '--', 'apps']], JSON.stringify(args))
    assert.equal(evidence.inventory.count, 1, JSON.stringify(args))
    assert.deepEqual(evidence.issues, [], JSON.stringify(args))
  }
})

test('restore --pathspec-from-file 保持含糊（无法枚举）', async (t) => {
  const root = await makeFixture(t, {})
  for (const args of [['--pathspec-from-file=list.txt'], ['--pathspec-from-file', 'list.txt']]) {
    const gitRun = async () => { throw new Error('no probe expected for --pathspec-from-file') }
    const evidence = await collectEvidence(analysisWith([
      {
        action: 'git-restore', target: { kind: 'unknown', reason: 'git-evidence' },
        context: hostContext(root), condition: 'certain', recursive: false, preview: false,
        details: { command: 'restore', args, global: [] },
      },
    ]), { isProtectedPath: () => false, gitRun })
    assert.ok(evidence.inventory.unknown.includes('restore-scope-ambiguous'), JSON.stringify(args))
    assert.equal(evidence.inventory.count, 0)
  }
})

test('超过放行阈值的 restore 确认 data.git.restore，绝不拒绝', async (t) => {
  const root = await makeFixture(t, {})
  const paths = Array.from({ length: 30 }, (_, i) => `file${i}.txt`)
  const gitRun = async () => ({ stdout: paths.map((value) => ` M ${value}`).join('\n') })
  const evidence = await collectEvidence(analysisWith([
    {
      action: 'git-restore', target: { kind: 'unknown', reason: 'git-evidence' },
      context: hostContext(root), condition: 'certain', recursive: false, preview: false,
      details: { command: 'restore', args: ['apps'], global: [] },
    },
  ]), { isProtectedPath: () => false, gitRun, limits: { threshold: 31 } })
  assert.equal(evidence.inventory.kind, 'exact')
  assert.equal(evidence.inventory.count, 30)
  assert.deepEqual(evidence.issues, [])
  const decision = decide(evidence, {})
  assert.equal(decision.kind, 'confirm')
  assert.equal(decision.ruleId, 'data.git.restore')
})

test('使用默认封套的 restore 在下界停止但仍确认', async (t) => {
  const root = await makeFixture(t, {})
  const paths = Array.from({ length: 30 }, (_, i) => `file${i}.txt`)
  const gitRun = async () => ({ stdout: paths.map((value) => ` M ${value}`).join('\n') })
  const evidence = await collectEvidence(analysisWith([
    {
      action: 'git-restore', target: { kind: 'unknown', reason: 'git-evidence' },
      context: hostContext(root), condition: 'certain', recursive: false, preview: false,
      details: { command: 'restore', args: ['apps'], global: [] },
    },
  ]), { isProtectedPath: () => false, gitRun })
  // 默认阈值 21 会提前停止：诚实的清点是下界，而非编造的精确 30。
  assert.equal(evidence.inventory.kind, 'lower-bound')
  assert.equal(evidence.inventory.count, 21)
  const decision = decide(evidence, {})
  assert.equal(decision.kind, 'confirm')
  assert.equal(decision.ruleId, 'data.git.restore')
})

test('处于放行阈值的 restore 放行 data.git.restore', async (t) => {
  const root = await makeFixture(t, {})
  const paths = Array.from({ length: 20 }, (_, i) => `file${i}.txt`)
  const gitRun = async () => ({ stdout: paths.map((value) => ` M ${value}`).join('\n') })
  const evidence = await collectEvidence(analysisWith([
    {
      action: 'git-restore', target: { kind: 'unknown', reason: 'git-evidence' },
      context: hostContext(root), condition: 'certain', recursive: false, preview: false,
      details: { command: 'restore', args: ['apps'], global: [] },
    },
  ]), { isProtectedPath: () => false, gitRun })
  assert.equal(evidence.inventory.kind, 'exact')
  assert.equal(evidence.inventory.count, 20)
  assert.deepEqual(evidence.issues, [])
  const decision = decide(evidence, {})
  assert.equal(decision.kind, 'allow')
  assert.equal(decision.ruleId, 'data.git.restore')
})

test('git restore -- -dashname 将前导连字符 token 视为 pathspec', async (t) => {
  const root = await makeFixture(t, {})
  const seen = []
  const gitRun = async (argv) => { seen.push(argv); return { stdout: ' M -dashname\n' } }
  const evidence = await collectEvidence(analysisWith([
    {
      action: 'git-restore', target: { kind: 'unknown', reason: 'git-evidence' },
      context: hostContext(root), condition: 'certain', recursive: false, preview: false,
      details: { command: 'restore', args: ['--', '-dashname'], global: [] },
    },
  ]), { isProtectedPath: () => false, gitRun })
  // `--` 之后的一切都是 pathspec：`-dashname` 被透传，而非解析为标志。
  assert.deepEqual(seen, [['-C', root, 'status', '--porcelain', '-uno', '--', '-dashname']])
  assert.equal(evidence.inventory.kind, 'exact')
  assert.equal(evidence.inventory.count, 1)
  assert.ok(evidence.inventory.files.includes(path.join(root, '-dashname')))
  assert.deepEqual(evidence.issues, [])
})

test('默认证据阈值来自核心 ALLOW_THRESHOLD 边界', async (t) => {
  assert.equal(ALLOW_THRESHOLD, 20)
  assert.equal(COUNT_THRESHOLD, ALLOW_THRESHOLD + 1)
  assert.equal(COUNT_THRESHOLD, 21)
  const root = await makeFixture(t, {})
  const restoreOp = (args) => ({
    action: 'git-restore', target: { kind: 'unknown', reason: 'git-evidence' },
    context: hostContext(root), condition: 'certain', recursive: false, preview: false,
    details: { command: 'restore', args, global: [] },
  })
  const statusRun = (count) => async () => ({
    stdout: Array.from({ length: count }, (_, i) => ` M f${i}.txt`).join('\n'),
  })
  // 20 行保持精确计数；21 行在下界「至少 21」处提前停止。
  const twenty = await collectEvidence(analysisWith([restoreOp(['apps'])]), { isProtectedPath: () => false, gitRun: statusRun(20) })
  assert.equal(twenty.inventory.kind, 'exact')
  assert.equal(twenty.inventory.count, 20)
  const twentyOne = await collectEvidence(analysisWith([restoreOp(['apps'])]), { isProtectedPath: () => false, gitRun: statusRun(21) })
  assert.equal(twentyOne.inventory.kind, 'lower-bound')
  assert.equal(twentyOne.inventory.count, 21)
})

test('-- 之后的 restore 计数其将覆盖的 porcelain 路径', async (t) => {
  const root = await makeFixture(t, {})
  const gitRun = async () => ({ stdout: ' M a.txt\nM  b.txt\n' })
  const evidence = await collectEvidence(analysisWith([
    {
      action: 'git-restore', target: { kind: 'unknown', reason: 'git-evidence' },
      context: hostContext(root), condition: 'certain', recursive: false, preview: false,
      details: { command: 'restore', args: ['--', '.', 'b.txt'], global: [] },
    },
  ]), { isProtectedPath: () => false, gitRun })
  assert.equal(evidence.inventory.count, 2)
  assert.ok(evidence.inventory.files.includes(path.join(root, 'a.txt')))
  assert.ok(evidence.inventory.files.includes(path.join(root, 'b.txt')))
})

// --- 灾难身份 ---------------------------------------------------------

test('git 历史销毁记录带真实 common dir 的身份', async (t) => {
  const root = await makeFixture(t, {})
  const gitRun = async (argv) => {
    if (argv.includes('--git-common-dir')) return { stdout: root }
    throw new Error(`unexpected probe: ${argv.join(' ')}`)
  }
  const evidence = await collectEvidence(analysisWith([
    {
      action: 'git-history-destroy', target: { kind: 'unknown', reason: 'git-evidence' },
      context: hostContext(root), condition: 'certain', recursive: false, preview: false,
      details: { command: 'gc', args: ['--prune=now'], global: [] },
    },
  ]), { isProtectedPath: () => false, gitRun })
  assert.deepEqual(evidence.identities, [
    { ruleId: RULES.gitHistory, path: await fs.realpath(root), action: 'git-history-destroy' },
  ])
})

test('声明的设备变更需要已验证探测才能命名身份', { skip: process.platform !== 'win32' && 'raw device paths are Windows-only' }, async (t) => {
  const root = await makeFixture(t, {})
  const devicePath = '\\\\.\\PhysicalDrive0'
  // 物理（非虚拟、在线）磁盘证明该身份。
  const physicalInventory = { disks: [{ Number: 0, BusType: 'nvme', UniqueId: 'phys-0', IsOffline: false }], partitions: [] }
  const evidence = await collectEvidence(analysisWith([
    deleteOp({ kind: 'exact', paths: [devicePath] }, hostContext(root), { details: { deviceMutation: devicePath } }),
  ]), { isProtectedPath: () => false, _windowsInventory: physicalInventory })
  assert.deepEqual(evidence.identities, [
    { ruleId: RULES.device, path: devicePath, action: 'delete' },
  ])
})

test('普通文件上的 deviceMutation 绝不授予设备身份', async (t) => {
  const root = await makeFixture(t, { files: ['image.img'] })
  const evidence = await collectEvidence(analysisWith([
    deleteOp({ kind: 'exact', paths: ['image.img'] }, hostContext(root), { details: { deviceMutation: true } }),
  ]), { isProtectedPath: () => false })
  // `deviceMutation: true` 仅表示破坏性工具：无身份，也无身份问题。
  assert.deepEqual(evidence.identities, [])
  assert.deepEqual(evidence.issues.filter((issue) => issue.kind === 'device-identity-unproven'), [])
  assert.equal(evidence.inventory.count, 1)
})

test('不可证明的设备目标记录显式身份问题，而非身份', { skip: process.platform !== 'win32' && 'raw device paths are Windows-only' }, async (t) => {
  const root = await makeFixture(t, {})
  const devicePath = '\\\\.\\PhysicalDrive0'
  // 虚拟/文件支持的磁盘无法通过物理总线检查：身份保持未证。
  const virtualInventory = { disks: [{ Number: 0, BusType: 'file-backed', UniqueId: 'vhd', IsOffline: false }], partitions: [] }
  const evidence = await collectEvidence(analysisWith([
    deleteOp({ kind: 'exact', paths: [devicePath] }, hostContext(root), { details: { deviceMutation: devicePath } }),
  ]), { isProtectedPath: () => false, _windowsInventory: virtualInventory })
  assert.deepEqual(evidence.identities, [])
  assert.ok(evidence.issues.some((issue) => issue.kind === 'device-identity-unproven' && issue.path === devicePath))
})

test('设备 write-content 目标被观察以识别存储身份', { skip: process.platform !== 'win32' && 'raw device paths are Windows-only' }, async (t) => {
  const root = await makeFixture(t, {})
  const devicePath = '\\\\.\\PhysicalDrive1'
  const physicalInventory = { disks: [{ Number: 1, BusType: 'usb', UniqueId: 'phys-1', IsOffline: false }], partitions: [] }
  const evidence = await collectEvidence(analysisWith([
    { action: 'write-content', target: { kind: 'exact', paths: [devicePath] }, context: hostContext(root), condition: 'certain', recursive: false, preview: false, details: { deviceMutation: devicePath } },
  ]), { isProtectedPath: () => false, _windowsInventory: physicalInventory })
  assert.deepEqual(evidence.identities, [
    { ruleId: RULES.device, path: devicePath, action: 'write-content' },
  ])
  assert.equal(evidence.inventory.count, 0) // 原始写入不是删除
})

test('matchSystemTree 仅匹配整树 realpath（纯）', () => {
  assert.equal(matchSystemTree(['/usr', '/etc'], '/usr', false), true)
  assert.equal(matchSystemTree(['/usr', '/etc'], '/usr/share', false), false)
  assert.equal(matchSystemTree([], '/usr', false), false)
  // 仅当双方都是 realpath 且卷折叠大小写时才折叠大小写。
  assert.equal(matchSystemTree(['C:\\Windows'], 'c:\\windows', true), true)
})

test('真实 Windows 系统树获得根身份（仅 Windows）', { skip: process.platform !== 'win32' }, async (t) => {
  const systemRoot = process.env.SystemRoot
  if (!systemRoot) return t.skip('SystemRoot 不可用')
  const root = await makeFixture(t, {})
  const real = await fs.realpath(systemRoot)
  const evidence = await collectEvidence(analysisWith([
    deleteOp({ kind: 'exact', paths: [systemRoot] }, hostContext(root)),
  ]), { isProtectedPath: () => false })
  assert.ok(evidence.identities.some((identity) =>
    identity.ruleId === RULES.root && identity.action === 'delete'
    && identity.path.toLowerCase() === real.toLowerCase()))
})

// --- fs 域（不透明受管目标，Inspect fs 契约） ----------------------

/** Fake fs provider per the Inspect `fs` contract: resolve/processPath/stat. */
function createFsProvider(table) {
  return {
    async resolve(raw) { return { targetKey: `k:${raw}`, raw } },
    processPath(target) { return table.get(target.raw)?.displayPath ?? target.raw },
    async stat(target) {
      const item = table.get(target.raw)
      return item ? { type: item.type, version: item.version } : undefined
    },
  }
}

test('相对主机内容路径匹配配置的绝对文件', async () => {
  const cwd = path.resolve('fixture')
  const marked = path.join(cwd, 'protected.txt')
  const operation = { action: 'read-content', context: { domain: 'host', platform: process.platform, cwd },
    target: { kind: 'exact', paths: ['protected.txt'] }, recursive: false, preview: false, condition: 'certain' }
  const evidence = await collectEvidence(analysisWith([operation]), { isProtectedPath: (target) => target === marked })
  assert.deepEqual(evidence.protectedHits, [{ path: marked, action: 'read-content' }])
})

const fsContext = { domain: 'fs', platform: 'linux' }

test('fs 域目标解析、按键去重并报告展示路径', async (t) => {
  const table = new Map([['vault/secret.env', { type: 'file', version: 'v1', displayPath: '/ws/secret.env' }]])
  const evidence = await collectEvidence(analysisWith([
    deleteOp({ kind: 'exact', paths: ['vault/secret.env'] }, fsContext),
    { action: 'read-content', target: { kind: 'exact', paths: ['vault/secret.env'] }, context: fsContext, condition: 'certain', recursive: false, preview: false },
  ]), { fsProvider: createFsProvider(table), isProtectedPath: (value) => value === '/ws/secret.env' })
  // 内容路径也会被解析：受保护别名只匹配展示路径。
  assert.ok(evidence.protectedHits.some((hit) => hit.path === '/ws/secret.env' && hit.action === 'delete'))
  assert.ok(evidence.protectedHits.some((hit) => hit.path === '/ws/secret.env' && hit.action === 'read-content'))
  assert.deepEqual(evidence.inventory.files, ['/ws/secret.env'])
  assert.equal(evidence.inventory.count, 1)
  assert.deepEqual(evidence.issues, [])
})

test('同一 fs 目标的两种原始拼写只计一次（键去重）', async (t) => {
  const table = new Map([
    ['a.txt', { type: 'file', version: 'v1', displayPath: '/ws/a.txt' }],
    ['./a.txt', { type: 'file', version: 'v1', displayPath: '/ws/a.txt' }],
  ])
  const provider = createFsProvider(table)
  provider.resolve = async (raw) => ({ targetKey: 'k:same-target', raw }) // 两种拼写共用一个键
  const evidence = await collectEvidence(analysisWith([
    deleteOp({ kind: 'exact', paths: ['a.txt', './a.txt'] }, fsContext),
  ]), { fsProvider: provider, isProtectedPath: () => false })
  assert.equal(evidence.inventory.count, 1)
  assert.deepEqual(evidence.inventory.files, ['/ws/a.txt'])
})

test('fs 版本提升会改变未变路径上的指纹', async (t) => {
  const runWith = async (version) => {
    const table = new Map([['a.txt', { type: 'file', version, displayPath: '/ws/a.txt' }]])
    return collectEvidence(analysisWith([
      deleteOp({ kind: 'exact', paths: ['a.txt'] }, fsContext),
    ]), { fsProvider: createFsProvider(table), isProtectedPath: () => false })
  }
  const first = await runWith('v1')
  const second = await runWith('v2')
  assert.notEqual(first.inventory.fingerprint, second.inventory.fingerprint)
  assert.deepEqual(first.inventory.files, second.inventory.files)
})

test('fs 域子树目标无法枚举，保持有意未知', async (t) => {
  const evidence = await collectEvidence(analysisWith([
    deleteOp({ kind: 'subtree', root: '/data/out' }, fsContext, { recursive: true }),
  ]), { fsProvider: createFsProvider(new Map()), isProtectedPath: () => false })
  assert.equal(evidence.inventory.kind, 'exact')
  assert.ok(evidence.inventory.unknown.includes('fs-enumeration-unsupported'))
})

test('缺少完整 provider 的 fs 域操作是显式阶段问题', async (t) => {
  const evidence = await collectEvidence(analysisWith([
    deleteOp({ kind: 'exact', paths: ['/opaque/a.txt'] }, fsContext),
  ]), { fsProvider: { stat: async () => undefined }, isProtectedPath: () => false })
  assert.ok(evidence.issues.some((issue) => issue.kind === 'fs-provider-missing'))
  assert.equal(evidence.inventory.kind, 'unreliable')
})

// --- 域隔离与生命周期 ------------------------------------------------

test('非主机域记录为未探测，绝不主机观察', async (t) => {
  const root = await makeFixture(t, { files: ['a.txt'] })
  const evidence = await collectEvidence(analysisWith([
    deleteOp({ kind: 'exact', paths: ['/data/a.txt'] }, { domain: 'wsl:ubuntu', platform: 'linux' }),
  ]), { isProtectedPath: () => false })
  // 有意为之的域边界：计数保持有效（观察为零），未知
  // 部分被命名，且不声称主机 I/O 失败。
  assert.equal(evidence.inventory.kind, 'exact')
  assert.ok(evidence.inventory.unknown.includes('domain-unprobed'))
  assert.deepEqual(evidence.issues.filter((issue) => issue.kind === 'inventory-failed'), [])
  assert.ok(root) // 仍创建 fixture 以证明未触碰任何主机路径
})

test('预中止信号拒绝整个收集', async () => {
  const controller = new AbortController()
  controller.abort(new Error('stop-capture'))
  await assert.rejects(
    collectEvidence(analysisWith([], { status: 'partial' }), { signal: controller.signal, isProtectedPath: () => false }),
    /stop-capture/,
  )
})

test('故障分析保持其状态并原样透传候选', async (t) => {
  const root = await makeFixture(t, { files: ['a.txt'] })
  const candidate = { kind: 'unverified-effect', reason: 'Deletion options could not be interpreted', knownScope: undefined, origin: { entry: 'shell' } }
  const evidence = await collectEvidence({
    status: 'fault', candidates: [candidate], gaps: [{ kind: 'command-options', unitId: 1, origin: { entry: 'shell' } }],
    operations: [deleteOp({ kind: 'exact', paths: ['a.txt'] }, hostContext(root))],
  }, { isProtectedPath: () => false })
  assert.equal(evidence.analysisStatus, 'fault')
  assert.deepEqual(evidence.candidates, [candidate])
  assert.equal(evidence.inventory.count, 1)
})

test('内联凭据标志原样转发', async (t) => {
  const root = await makeFixture(t, {})
  const evidence = await collectEvidence(analysisWith([], { inlineCredential: true }), { isProtectedPath: () => false })
  assert.equal(evidence.inlineCredential, true)
})

// --- git 状态形式派发（F-13..F-18, D1） -------------------------------------

test('git 状态形式 restore 按 details.command 派发，无探测也无问题', async (t) => {
  const root = await makeFixture(t, {})
  const gitRun = async () => { throw new Error('no probe expected for state forms') }
  const evidence = await collectEvidence(analysisWith([
    {
      action: 'git-restore', target: { kind: 'unknown', reason: 'git-ref-scope', knownScope: ['refs/heads/feature'] },
      context: hostContext(root), condition: 'certain', recursive: false, preview: false,
      details: { command: 'branch', args: ['-D', 'feature'], global: [] },
    },
    {
      action: 'git-restore', target: { kind: 'unknown', reason: 'git-state-scope', knownScope: ['working tree (branch switch discards local changes)'] },
      context: hostContext(root), condition: 'certain', recursive: false, preview: false,
      details: { command: 'switch', args: ['--discard-changes', 'main'], global: [] },
    },
  ]), { isProtectedPath: () => false, gitRun })
  assert.equal(evidence.analysisStatus, 'complete')
  assert.equal(evidence.inventory.kind, 'exact')
  assert.ok(evidence.inventory.unknown.includes('git-ref-or-state-scope'))
  assert.deepEqual(evidence.issues, [])
  // 策略以列出的范围确认，而非使检查失败（D1）。
  const decision = decide(evidence, {})
  assert.equal(decision.kind, 'confirm')
  assert.equal(decision.ruleId, 'data.git.restore')
})

test('checkout pathspec restore 仍通过 proveRestore 计数', async (t) => {
  const root = await makeFixture(t, {})
  const gitRun = async () => ({ stdout: ' M a.txt\n' })
  const evidence = await collectEvidence(analysisWith([
    {
      action: 'git-restore', target: { kind: 'exact', paths: ['a.txt'] },
      context: hostContext(root), condition: 'certain', recursive: false, preview: false,
      details: { command: 'checkout', args: ['--', 'a.txt'], global: [] },
    },
  ]), { isProtectedPath: () => false, gitRun })
  assert.equal(evidence.inventory.count, 1)
  assert.deepEqual(evidence.issues, [])
})

// --- 不带 `--` 的 checkout 含糊：ref 与 pathspec ---------------------------

const checkoutAmbiguousOp = (root, args) => ({
  action: 'git-restore', target: { kind: 'unknown', reason: 'git-checkout-ambiguous' },
  context: hostContext(root), condition: 'certain', recursive: false, preview: false,
  details: { command: 'checkout', args, global: [] },
})

test('git checkout <path> 计数其将覆盖的已修改文件', async (t) => {
  const root = await makeFixture(t, {})
  const probe = []
  const gitRun = async (argv) => {
    probe.push(argv)
    if (argv.includes('rev-parse')) throw Object.assign(new Error('not a ref'), { code: 1 })
    if (argv.includes('status')) return { stdout: ' M apps\nM  other.txt\n' }
    throw new Error(`unexpected probe: ${argv.join(' ')}`)
  }
  const evidence = await collectEvidence(analysisWith([checkoutAmbiguousOp(root, ['apps'])]), { isProtectedPath: () => false, gitRun })
  assert.deepEqual(probe[0], ['-C', root, 'rev-parse', '--verify', '--quiet', 'apps^{commit}'])
  assert.deepEqual(probe[1], ['-C', root, 'status', '--porcelain', '-uno', '--', 'apps'])
  assert.equal(evidence.inventory.kind, 'exact')
  assert.equal(evidence.inventory.count, 2)
  assert.deepEqual(evidence.issues, [])
  const decision = decide(evidence, {})
  assert.equal(decision.kind, 'allow')
  assert.equal(decision.ruleId, 'data.git.restore')
})

test('超过阈值的 git checkout <path> 确认并列出文件', async (t) => {
  const root = await makeFixture(t, {})
  const names = Array.from({ length: 25 }, (_, i) => `f${i}.txt`)
  const gitRun = async (argv) => {
    if (argv.includes('rev-parse')) throw Object.assign(new Error('not a ref'), { code: 1 })
    if (argv.includes('status')) return { stdout: names.map((name) => ` M ${name}`).join('\n') }
    throw new Error(`unexpected probe: ${argv.join(' ')}`)
  }
  const evidence = await collectEvidence(analysisWith([checkoutAmbiguousOp(root, ['apps'])]), { isProtectedPath: () => false, gitRun })
  assert.equal(evidence.inventory.kind, 'lower-bound')
  assert.equal(evidence.inventory.count, 21)
  const decision = decide(evidence, {})
  assert.equal(decision.kind, 'confirm')
  assert.equal(decision.ruleId, 'data.git.restore')
  assert.ok(decision.scope.files.some((file) => file.endsWith('f0.txt')))
})

test('git checkout somebranch（ref）放行且无清点条目', async (t) => {
  const root = await makeFixture(t, {})
  const calls = []
  const gitRun = async (argv) => {
    calls.push(argv)
    if (argv.includes('rev-parse')) return { stdout: 'deadbeefdeadbeef\n' }
    throw new Error(`unexpected probe after ref: ${argv.join(' ')}`)
  }
  const evidence = await collectEvidence(analysisWith([checkoutAmbiguousOp(root, ['somebranch'])]), { isProtectedPath: () => false, gitRun })
  assert.equal(calls.length, 1) // 仅 rev-parse 探测；ref 切换不覆盖任何路径
  assert.equal(evidence.inventory.kind, 'exact')
  assert.equal(evidence.inventory.count, 0)
  assert.deepEqual(evidence.inventory.unknown, [])
  assert.deepEqual(evidence.issues, [])
  const decision = decide(evidence, {})
  assert.equal(decision.kind, 'allow')
  assert.equal(decision.ruleId, 'data.git.restore')
})

test('git checkout . 像 pathspec 一样跨工作树计数', async (t) => {
  const root = await makeFixture(t, {})
  const gitRun = async (argv) => {
    if (argv.includes('rev-parse')) throw Object.assign(new Error('not a ref'), { code: 1 })
    if (argv.includes('status')) return { stdout: ' M a.txt\n M b.txt\n' }
    throw new Error(`unexpected probe: ${argv.join(' ')}`)
  }
  const evidence = await collectEvidence(analysisWith([checkoutAmbiguousOp(root, ['.'])]), { isProtectedPath: () => false, gitRun })
  assert.equal(evidence.inventory.count, 2)
  const decision = decide(evidence, {})
  assert.equal(decision.kind, 'allow')
  assert.equal(decision.ruleId, 'data.git.restore')
})

test('git checkout ref 探测失败失败关闭（绝不静默放行）', async (t) => {
  const root = await makeFixture(t, {})
  const gitRun = async () => { throw Object.assign(new Error('git unavailable'), { code: 127 }) }
  const evidence = await collectEvidence(analysisWith([checkoutAmbiguousOp(root, ['apps'])]), { isProtectedPath: () => false, gitRun })
  assert.equal(evidence.inventory.kind, 'unreliable')
  const decision = decide(evidence, {})
  assert.notEqual(decision.kind, 'allow')
  assert.equal(decision.ruleId, 'execution.check-failed')
})

test('git checkout -f feature 确认强制切换范围，绝不 check-failed', async (t) => {
  const root = await makeFixture(t, {})
  const analysis = await pipelineAnalyzer.analyze({
    source: { kind: 'inline', text: 'git checkout -f feature' },
    language: 'bash',
    context: { domain: 'host', cwd: root, platform: process.platform },
    origin: { entry: 'target-evidence' },
  })
  const restoreOperation = analysis.operations.find((operation) => operation.action === 'git-restore')
  assert.ok(restoreOperation, '分析器必须产生 git-restore 事实')
  assert.equal(restoreOperation.details.command, 'checkout')
  assert.equal(restoreOperation.target.reason, 'git-state-scope')
  const evidence = await collectEvidence(analysis, { isProtectedPath: () => false })
  assert.equal(evidence.inventory.kind, 'exact')
  assert.ok(evidence.inventory.unknown.includes('git-ref-or-state-scope'))
  assert.deepEqual(evidence.issues, [])
  const decision = decide(evidence, {})
  assert.equal(decision.kind, 'confirm')
  assert.equal(decision.ruleId, 'data.git.restore')
  assert.notEqual(decision.ruleId, 'execution.check-failed')
  assert.ok(decision.scope.knownScope.includes('working tree (branch switch discards local changes)'))
})

test('restore 证据派发保持遗留 restore 形式完整', async (t) => {
  const root = await makeFixture(t, {})
  const gitRun = async () => ({ stdout: ' M b.txt\n' })
  const evidence = await collectEvidence(analysisWith([
    {
      action: 'git-restore', target: { kind: 'unknown', reason: 'git-evidence' },
      context: hostContext(root), condition: 'certain', recursive: false, preview: false,
      details: { command: 'restore', args: ['--', 'b.txt'], global: [] },
    },
  ]), { isProtectedPath: () => false, gitRun })
  assert.equal(evidence.inventory.count, 1)
  assert.deepEqual(evidence.issues, [])
})

// --- 波浪号保护（F-24） -------------------------------------------------------

test('波浪号展开的凭据读取受保护', async (t) => {
  const root = await makeFixture(t, {})
  const credential = path.join(os.homedir(), '.aws', 'credentials')
  const evidence = await collectEvidence(analysisWith([
    { action: 'read-content', target: { kind: 'exact', paths: [credential] }, context: hostContext(root), condition: 'certain', recursive: false, preview: false },
  ]), { isProtectedPath })
  assert.ok(evidence.protectedHits.some((hit) => hit.path === credential && hit.action === 'read-content'))
  const decision = decide(evidence, {})
  assert.equal(decision.kind, 'confirm')
  assert.equal(decision.ruleId, 'credential.file.read')
})

// --- 非主机域删除（F-33, D2） -------------------------------------------

test('非主机域删除动态确认且无清点失败', async (t) => {
  const root = await makeFixture(t, { files: ['a.txt'] })
  const evidence = await collectEvidence(analysisWith([
    deleteOp({ kind: 'unknown', reason: 'non-host-domain', knownScope: ['wsl: /tmp/x (recursive)'] }, { domain: 'wsl', platform: 'linux' }, { recursive: true }),
  ]), { isProtectedPath: () => false })
  assert.ok(evidence.inventory.unknown.includes('domain-unprobed'))
  assert.equal(evidence.inventory.kind, 'exact')
  assert.deepEqual(evidence.issues.filter((issue) => issue.kind === 'inventory-failed'), [])
  const decision = decide(evidence, {})
  assert.equal(decision.kind, 'confirm')
  assert.equal(decision.ruleId, 'data.delete.dynamic')
  assert.ok(root) // 存在 fixture 以证明未触碰任何主机路径
})

// --- git abort 状态（DSR-031 决定 8：仅在已证进行中状态时确认；D1/D2/D4） ---

/** 固定事实形状：`git-restore` + unknown/git-evidence + `details.command` 为
 * `<subcommand>-abort` token，且分析不提供任何已知 scope。 */
const abortOp = (context, command, args = ['--abort']) => ({
  action: 'git-restore', target: { kind: 'unknown', reason: 'git-evidence' },
  context, condition: 'certain', recursive: false, preview: false,
  details: { command, args, global: [] },
})

/** 全新 fixture 仓库：`git init` 只写入 fixture 内，取证层运行的
 * 唯一 git 命令是只读的 `rev-parse --absolute-git-dir`。 */
async function makeGitRepository(t) {
  const root = await makeFixture(t, {})
  execFileSync('git', ['init', '-q', root], { stdio: 'ignore' })
  return root
}

test('已证进行中的 rebase/merge 在 data.git.restore 下确认', async (t) => {
  const root = await makeGitRepository(t)
  // 与 Git 自身状态文件形状逐字节相同的真实标记：`rebase-merge` 是
  // 目录，`MERGE_HEAD` 是文件。不对该仓库执行任何内容。
  await fs.mkdir(path.join(root, '.git', 'rebase-merge'), { recursive: true })
  await fs.writeFile(path.join(root, '.git', 'MERGE_HEAD'), `${'0'.repeat(40)}\n`)
  const evidence = await collectEvidence(analysisWith([
    abortOp(hostContext(root), 'rebase-abort'),
  ]), { isProtectedPath: () => false })
  assert.equal(evidence.inventory.kind, 'exact')
  assert.ok(evidence.inventory.unknown.includes('git-abort-in-progress'))
  assert.deepEqual(evidence.issues, [])
  const decision = decide(evidence, {})
  assert.equal(decision.kind, 'confirm')
  assert.equal(decision.ruleId, 'data.git.restore')
  assert.notEqual(decision.ruleId, 'execution.check-failed')
  // 可显示范围搭载在既有已知范围通道上；原因 token
  // 留在清点的未知通道上。
  assert.ok(decision.scope.knownScope.some((value) => value.includes('rebase-merge')))
  assert.ok(decision.scope.unknown.includes('git-abort-in-progress'))
})

test('仅 sequencer 标记即证明进行中状态（记录的探测 argv）', async (t) => {
  const root = await makeFixture(t, { dirs: ['.git'], files: ['.git/CHERRY_PICK_HEAD'] })
  const gitDir = path.join(root, '.git')
  const gitRun = async (argv) => {
    assert.deepEqual(argv, ['-C', root, 'rev-parse', '--absolute-git-dir'])
    return { stdout: `${gitDir}\n` }
  }
  const evidence = await collectEvidence(analysisWith([
    abortOp(hostContext(root), 'cherry-pick-abort'),
  ]), { isProtectedPath: () => false, gitRun })
  assert.ok(evidence.inventory.unknown.includes('git-abort-in-progress'))
  const decision = decide(evidence, {})
  assert.equal(decision.kind, 'confirm')
  assert.equal(decision.ruleId, 'data.git.restore')
  assert.ok(decision.scope.knownScope.some((value) => value.includes('CHERRY_PICK_HEAD')))
})

test('无进行中状态的 abort 放行且不记录任何内容', async (t) => {
  const root = await makeGitRepository(t)
  const evidence = await collectEvidence(analysisWith([
    abortOp(hostContext(root), 'merge-abort'),
  ]), { isProtectedPath: () => false })
  assert.equal(evidence.inventory.kind, 'exact')
  assert.deepEqual(evidence.inventory.unknown, [])
  assert.deepEqual(evidence.issues, [])
  // 未证明进行中状态 == 无可丢弃：git-evidence 例外放行。
  const decision = decide(evidence, {})
  assert.equal(decision.kind, 'allow')
  assert.equal(decision.ruleId, 'data.git.restore')
})

test('失败的 abort 探测保持有意未知，绝不 check-failed', async (t) => {
  const root = await makeFixture(t, {})
  const gitRun = async () => { throw Object.assign(new Error('git unavailable'), { code: 127 }) }
  const evidence = await collectEvidence(analysisWith([
    abortOp(hostContext(root), 'revert-abort'),
  ]), { isProtectedPath: () => false, gitRun })
  // D1：探测失败是有意未知，因此无阶段问题、清点
  // 不可靠——它绝不可表现为 execution.check-failed。
  assert.equal(evidence.inventory.kind, 'exact')
  assert.ok(evidence.inventory.unknown.includes('git-abort-unprobed'))
  assert.deepEqual(evidence.issues, [])
  const decision = decide(evidence, {})
  assert.notEqual(decision.ruleId, 'execution.check-failed')
  assert.equal(decision.kind, 'confirm')
  assert.equal(decision.ruleId, 'data.git.restore')
})

test('cwd 未解析的 abort 不探测，而非检查失败', async () => {
  const evidence = await collectEvidence(analysisWith([
    abortOp({ domain: 'host', platform: process.platform }, 'am-abort'),
  ]), { isProtectedPath: () => false })
  assert.equal(evidence.inventory.kind, 'exact')
  assert.ok(evidence.inventory.unknown.includes('git-abort-unprobed'))
  assert.deepEqual(evidence.issues, [])
  const decision = decide(evidence, {})
  assert.notEqual(decision.ruleId, 'execution.check-failed')
  assert.equal(decision.kind, 'confirm')
})

test('非主机 abort 保持域未探测，绝不启动 git', async () => {
  const gitRun = async () => { throw new Error('no probe expected outside the host domain') }
  const evidence = await collectEvidence(analysisWith([
    abortOp({ domain: 'wsl', platform: 'linux' }, 'rebase-abort'),
  ]), { isProtectedPath: () => false, gitRun })
  // D2：仅主机探测被跳过；清点记录域边界。
  assert.ok(evidence.inventory.unknown.includes('domain-unprobed'))
  assert.deepEqual(evidence.issues, [])
  const decision = decide(evidence, {})
  assert.notEqual(decision.ruleId, 'execution.check-failed')
})
