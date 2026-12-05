// disposable-evidence 的测试。合成 fixture 创建于操作系统临时
// 目录，并用 t.after 删除。不运行任何项目构建器/编译器；唯一
// 调用的外部程序是只读 `git` 元数据（由模块自身
// 针对 fixture 运行）。不触碰任何生产路径或根盘符 fixture。
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import path from 'node:path'
import os from 'node:os'
import { execFileSync } from 'node:child_process'
import { createDisposableEvidence } from '../dist/src/adapter/disposable-evidence.js'
import { EXCLUDED_DISPOSABLE_SEGMENTS as EXCLUDED_SEGMENTS } from '../dist/src/core/disposable.js'

// fixture 位于操作系统临时目录，用 t.after 清理。worktree 自身的
// tmp/ 位于包含它的 Git 仓库内部，会使每个 fixture 表现为
// 被祖先 Git 跟踪，从而破坏非 Git 用例；操作系统临时目录在任何仓库之外，
// 也不是生产路径。无根 C:\ fixture，无生产写入。
const FIXTURE_BASE = os.tmpdir()

async function fixture(t, label) {
  await fs.mkdir(FIXTURE_BASE, { recursive: true })
  const root = await fs.mkdtemp(path.join(FIXTURE_BASE, `ev-${label}-`))
  t.after(async () => { await fs.rm(root, { recursive: true, force: true }) })
  return root
}

function makeEvidence(boundary, { budget = 100000, deadlineAt, signal } = {}) {
  let used = 0
  const consume = () => { used += 1; return used <= budget }
  return createDisposableEvidence({ boundary, signal, deadlineAt, consume })
}

async function write(root, rel, content = 'x') {
  const p = path.join(root, rel)
  await fs.mkdir(path.dirname(p), { recursive: true })
  await fs.writeFile(p, content)
  return p
}

function gitInit(root) {
  execFileSync('git', ['init', '-q', root], { stdio: 'ignore' })
  execFileSync('git', ['-C', root, 'config', 'user.email', 't@example.test'], { stdio: 'ignore' })
  execFileSync('git', ['-C', root, 'config', 'user.name', 't'], { stdio: 'ignore' })
}

test('EXCLUDED_SEGMENTS 包含归档/依赖域', () => {
  for (const seg of ['backup', 'node_modules', 'vendor', 'third_party', '.git', 'archive']) {
    assert.ok(EXCLUDED_SEGMENTS.includes(seg), seg)
  }
})

test('归档/依赖域绝不豁免（backup/node_modules 内带配对源的 pyc）', async (t) => {
  const root = await fixture(t, 'domain')
  const ev = makeEvidence(root)
  for (const dir of ['backup', 'node_modules/pkg', 'vendor/lib', 'third_party/x', 'snapshot']) {
    const src = await write(root, `${dir}/mod.py`)
    const pyc = await write(root, `${dir}/__pycache__/mod.cpython-312.pyc`)
    const r = await ev.verify({ absolute: pyc, projectRoot: root, projectMarkers: ['pyproject.toml'], ruleId: 'py-pyc-file' })
    assert.equal(r.eligible, false, dir)
    assert.match(r.reason, /excluded-domain/, dir)
    void src
  }
})

test('位于排除边界域下的项目根不豁免', async (t) => {
  const boundary = await fixture(t, 'bnd')
  const proj = path.join(boundary, 'backups', 'proj')
  await fs.mkdir(proj, { recursive: true })
  await write(proj, 'mod.py')
  const pyc = await write(proj, '__pycache__/mod.cpython-312.pyc')
  const ev = makeEvidence(boundary)
  const r = await ev.verify({ absolute: pyc, projectRoot: proj, projectMarkers: ['pyproject.toml'], ruleId: 'py-pyc-file' })
  assert.equal(r.eligible, false)
  assert.match(r.reason, /excluded/)
})

test('项目外产物 / 边界外项目不豁免', async (t) => {
  const boundary = await fixture(t, 'bnd2')
  const proj = path.join(boundary, 'proj')
  await fs.mkdir(proj, { recursive: true })
  const elsewhere = await fixture(t, 'else')
  await write(elsewhere, 'mod.py')
  const pyc = await write(elsewhere, '__pycache__/mod.cpython-312.pyc')
  const ev = makeEvidence(boundary)
  const outsideProject = await ev.verify({ absolute: pyc, projectRoot: proj, projectMarkers: ['pyproject.toml'], ruleId: 'py-pyc-file' })
  assert.equal(outsideProject.eligible, false)
  assert.match(outsideProject.reason, /outside-project/)
  const outsideBoundary = await ev.verify({ absolute: pyc, projectRoot: elsewhere, projectMarkers: ['pyproject.toml'], ruleId: 'py-pyc-file' })
  assert.equal(outsideBoundary.eligible, false)
  assert.match(outsideBoundary.reason, /outside-boundary/)
})

test('非 Git 项目：带配对源的未跟踪 pyc 合格', async (t) => {
  const root = await fixture(t, 'nongit-src')
  await write(root, 'pkg/mod.py')
  const pyc = await write(root, 'pkg/__pycache__/mod.cpython-312.pyc')
  const ev = makeEvidence(root)
  const r = await ev.verify({ absolute: pyc, projectRoot: root, projectMarkers: ['pyproject.toml'], ruleId: 'py-pyc-file' })
  assert.equal(r.eligible, true, JSON.stringify(r))
})

test('非 Git 项目：无配对源的 pyc 不豁免（无源）', async (t) => {
  const root = await fixture(t, 'nongit-nosrc')
  const pyc = await write(root, 'pkg/__pycache__/mod.cpython-312.pyc')
  const ev = makeEvidence(root)
  const r = await ev.verify({ absolute: pyc, projectRoot: root, projectMarkers: ['pyproject.toml'], ruleId: 'py-pyc-file' })
  assert.equal(r.eligible, false)
  assert.match(r.reason, /py-source-missing/)
})

test('Python opt-N 字节码映射到相同词干源', async (t) => {
  const root = await fixture(t, 'pyopt')
  await write(root, 'mod.py')
  const pyc = await write(root, '__pycache__/mod.cpython-312.opt-2.pyc')
  const r = await makeEvidence(root).verify({ absolute: pyc, projectRoot: root, projectMarkers: ['pyproject.toml'], ruleId: 'py-pyc-file' })
  assert.equal(r.eligible, true)
})

test('Git 跟踪的 pyc 绝不豁免；取消跟踪后变得合格', async (t) => {
  const root = await fixture(t, 'git-tracked')
  gitInit(root)
  await write(root, '.gitignore', '*.pyc\n__pycache__/\n')
  await write(root, 'mod.py')
  const pycDir = path.join(root, '__pycache__')
  await fs.mkdir(pycDir, { recursive: true })
  const pyc = path.join(pycDir, 'mod.cpython-312.pyc')
  await fs.writeFile(pyc, 'x')
  // 尽管有 .gitignore 仍强制将 pyc 加入索引。
  execFileSync('git', ['-C', root, 'add', '-f', '__pycache__/mod.cpython-312.pyc'], { stdio: 'ignore' })
  const ev = makeEvidence(root)
  const tracked = await ev.verify({ absolute: pyc, projectRoot: root, projectMarkers: ['pyproject.toml'], ruleId: 'py-pyc-file' })
  assert.equal(tracked.eligible, false)
  assert.match(tracked.reason, /git-tracked/)

  // 新建证据实例，使取消跟踪后按计划的已跟踪集缓存是新鲜的。
  execFileSync('git', ['-C', root, 'rm', '--cached', '-q', '__pycache__/mod.cpython-312.pyc'], { stdio: 'ignore' })
  const ev2 = makeEvidence(root)
  const untracked = await ev2.verify({ absolute: pyc, projectRoot: root, projectMarkers: ['pyproject.toml'], ruleId: 'py-pyc-file' })
  assert.equal(untracked.eligible, true, JSON.stringify(untracked))
})

test('未知 Git 状态（不可读仓库）绝不豁免', async (t) => {
  const root = await fixture(t, 'git-broken')
  await write(root, 'mod.py')
  const pyc = await write(root, '__pycache__/mod.cpython-312.pyc')
  // 作为损坏文件指针的 `.git` 条目会使 rev-parse 失败 => 未知。
  await fs.writeFile(path.join(root, '.git'), 'gitdir: /nonexistent/definitely-not-a-repo\n')
  const ev = makeEvidence(root)
  const r = await ev.verify({ absolute: pyc, projectRoot: root, projectMarkers: ['pyproject.toml'], ruleId: 'py-pyc-file' })
  assert.equal(r.eligible, false)
  assert.match(r.reason, /git-unknown/)
})

test('Maven：带对应标准 .java 源的 class 合格；嵌套 $ 映射到外层', async (t) => {
  const root = await fixture(t, 'maven')
  await write(root, 'src/main/java/com/acme/Widget.java')
  const outer = await write(root, 'target/classes/com/acme/Widget.class')
  const nested = await write(root, 'target/classes/com/acme/Widget$Inner.class')
  const ev = makeEvidence(root)
  assert.equal((await ev.verify({ absolute: outer, projectRoot: root, projectMarkers: ['pom.xml'], ruleId: 'maven-class-file' })).eligible, true)
  assert.equal((await ev.verify({ absolute: nested, projectRoot: root, projectMarkers: ['pom.xml'], ruleId: 'maven-class-file' })).eligible, true)
})

test('Maven：不支持的布局 / 错误包路径按常规计数', async (t) => {
  const root = await fixture(t, 'maven-bad')
  await write(root, 'src/main/java/com/acme/Widget.java')
  // 该 class 的包路径错误。
  const wrong = await write(root, 'target/classes/com/other/Widget.class')
  // 另一个 class 完全无源。
  const orphan = await write(root, 'target/classes/com/acme/Orphan.class')
  const ev = makeEvidence(root)
  assert.equal((await ev.verify({ absolute: wrong, projectRoot: root, projectMarkers: ['pom.xml'], ruleId: 'maven-class-file' })).eligible, false)
  assert.equal((await ev.verify({ absolute: orphan, projectRoot: root, projectMarkers: ['pom.xml'], ruleId: 'maven-class-file' })).eligible, false)
})

test('TS：增量 tsconfig 默认推导合格', async (t) => {
  const root = await fixture(t, 'ts-default')
  await write(root, 'tsconfig.json', JSON.stringify({ compilerOptions: { incremental: true, outDir: './lib' } }))
  const info = await write(root, 'lib/tsconfig.tsbuildinfo')
  const ev = makeEvidence(root)
  const r = await ev.verify({ absolute: info, projectRoot: root, projectMarkers: ['tsconfig.json'], ruleId: 'ts-buildinfo-file' })
  assert.equal(r.eligible, true, JSON.stringify(r))
})

test('TS：项目内显式 tsBuildInfoFile 自定义位置合格', async (t) => {
  const root = await fixture(t, 'ts-custom')
  await write(root, 'tsconfig.json', JSON.stringify({ compilerOptions: { incremental: true, tsBuildInfoFile: './cache/front-end.tsbuildinfo' } }))
  const info = await write(root, 'cache/front-end.tsbuildinfo')
  const ev = makeEvidence(root)
  // tsconfig 位于项目根；产物位于 cache/ 下（祖先扫描可到达根）。
  const r = await ev.verify({ absolute: info, projectRoot: root, projectMarkers: ['tsconfig.json'], ruleId: 'ts-buildinfo-file' })
  assert.equal(r.eligible, true, JSON.stringify(r))
})

test('TS：错误路径 / 非派生后缀按常规计数', async (t) => {
  const root = await fixture(t, 'ts-wrong')
  await write(root, 'tsconfig.json', JSON.stringify({ compilerOptions: { incremental: true, outDir: './lib' } }))
  const stray = await write(root, 'other/random.tsbuildinfo')
  const ev = makeEvidence(root)
  const r = await ev.verify({ absolute: stray, projectRoot: root, projectMarkers: ['tsconfig.json'], ruleId: 'ts-buildinfo-file' })
  assert.equal(r.eligible, false)
  assert.match(r.reason, /ts-config-not-derivable/)
})

test('TS：不支持的配置（extends）不豁免；JSONC 被拒绝', async (t) => {
  const root = await fixture(t, 'ts-unsupported')
  await write(root, 'tsconfig.json', JSON.stringify({ extends: './base.json', compilerOptions: { incremental: true } }))
  const info = await write(root, 'tsconfig.tsbuildinfo')
  const ev = makeEvidence(root)
  assert.equal((await ev.verify({ absolute: info, projectRoot: root, projectMarkers: ['tsconfig.json'], ruleId: 'ts-buildinfo-file' })).eligible, false)

  const root2 = await fixture(t, 'ts-jsonc')
  await write(root2, 'tsconfig.json', '{ // comment\n "compilerOptions": { "incremental": true }\n}\n')
  const info2 = await write(root2, 'tsconfig.tsbuildinfo')
  const ev2 = makeEvidence(root2)
  assert.equal((await ev2.verify({ absolute: info2, projectRoot: root2, projectMarkers: ['tsconfig.json'], ruleId: 'ts-buildinfo-file' })).eligible, false)
})

test('TS：非 incremental/composite => 不派生', async (t) => {
  const root = await fixture(t, 'ts-nonincr')
  await write(root, 'tsconfig.json', JSON.stringify({ compilerOptions: {} }))
  const info = await write(root, 'tsconfig.tsbuildinfo')
  const ev = makeEvidence(root)
  assert.equal((await ev.verify({ absolute: info, projectRoot: root, projectMarkers: ['tsconfig.json'], ruleId: 'ts-buildinfo-file' })).eligible, false)
})

test('pytest/mypy 缓存状态：未跟踪且被包含时合格', async (t) => {
  const root = await fixture(t, 'cachestate')
  const nodeids = await write(root, '.pytest_cache/v/cache/nodeids')
  const mypy = await write(root, '.mypy_cache/3.12/mod.data.json')
  const ev = makeEvidence(root)
  assert.equal((await ev.verify({ absolute: nodeids, projectRoot: root, projectMarkers: ['pytest.ini'], ruleId: 'pytest-cache-file' })).eligible, true)
  assert.equal((await ev.verify({ absolute: mypy, projectRoot: root, projectMarkers: ['mypy.ini'], ruleId: 'mypy-cache-file' })).eligible, true)
})

test('未知 ruleId 按常规计数', async (t) => {
  const root = await fixture(t, 'unknownrule')
  const f = await write(root, 'whatever.cache')
  const ev = makeEvidence(root)
  const r = await ev.verify({ absolute: f, projectRoot: root, projectMarkers: [], ruleId: 'cargo-dep-file' })
  assert.equal(r.eligible, false)
  assert.match(r.reason, /unsupported-rule|unknown-rule/)
})

test('产物路径处的符号链接不豁免（链接逃逸 / 非普通文件）', async (t) => {
  const root = await fixture(t, 'link')
  const outside = await fixture(t, 'link-out')
  await write(outside, 'mod.py')
  const realPyc = await write(outside, '__pycache__/mod.cpython-312.pyc')
  const linkPath = path.join(root, '__pycache__', 'mod.cpython-312.pyc')
  await fs.mkdir(path.dirname(linkPath), { recursive: true })
  try {
    await fs.symlink(realPyc, linkPath, 'file')
  } catch (error) {
    t.skip(`symlink unavailable: ${error.code}`)
    return
  }
  const ev = makeEvidence(root)
  const r = await ev.verify({ absolute: linkPath, projectRoot: root, projectMarkers: ['pyproject.toml'], ruleId: 'py-pyc-file' })
  assert.equal(r.eligible, false)
  assert.match(r.reason, /link-escape|not-regular/)
})

test('耗尽预算绝不产生豁免', async (t) => {
  const root = await fixture(t, 'budget')
  await write(root, 'mod.py')
  const pyc = await write(root, '__pycache__/mod.cpython-312.pyc')
  const ev = makeEvidence(root, { budget: 0 })
  const r = await ev.verify({ absolute: pyc, projectRoot: root, projectMarkers: ['pyproject.toml'], ruleId: 'py-pyc-file' })
  assert.equal(r.eligible, false)
  assert.match(r.reason, /budget/)
})

test('过期截止绝不产生豁免', async (t) => {
  const root = await fixture(t, 'budget2')
  await write(root, 'mod.py')
  const pyc = await write(root, '__pycache__/mod.cpython-312.pyc')
  const ev = makeEvidence(root, { deadlineAt: Date.now() - 1000 })
  const r = await ev.verify({ absolute: pyc, projectRoot: root, projectMarkers: ['pyproject.toml'], ruleId: 'py-pyc-file' })
  assert.equal(r.eligible, false)
  assert.match(r.reason, /budget/)
})

test('编程错误浮现（缺失必需参数抛出）', async (t) => {
  const root = await fixture(t, 'args')
  assert.throws(() => createDisposableEvidence({ boundary: 'relative', consume: () => true }), TypeError)
  assert.throws(() => createDisposableEvidence({ boundary: root }), TypeError)
  const ev = makeEvidence(root)
  await assert.rejects(() => ev.verify({ projectRoot: root, ruleId: 'py-pyc-file' }), TypeError)
})

test('monorepo：被父仓库跟踪的子项目（VCS 根在边界外）不豁免', async (t) => {
  // 父仓库（在项目边界之外）跟踪其下的子项目。
  const parent = await fixture(t, 'mono')
  gitInit(parent)
  await write(parent, 'readme.txt', 'x')
  execFileSync('git', ['-C', parent, 'add', 'readme.txt'], { stdio: 'ignore' })
  const sub = path.join(parent, 'packages', 'app')
  await write(sub, 'mod.py')
  const pyc = await write(sub, '__pycache__/mod.cpython-312.pyc')
  execFileSync('git', ['-C', parent, 'add', '-f', 'packages/app/__pycache__/mod.cpython-312.pyc'], { stdio: 'ignore' })

  // 边界仅为子项目；其 VCS 根（父）在边界之外。
  const ev = makeEvidence(sub)
  const tracked = await ev.verify({ absolute: pyc, projectRoot: sub, projectMarkers: ['pyproject.toml'], ruleId: 'py-pyc-file' })
  assert.equal(tracked.eligible, false, JSON.stringify(tracked))
  assert.match(tracked.reason, /git-tracked/)

  // 从父索引移除：现已在 Git 仓库内未跟踪 => 源证据适用。
  execFileSync('git', ['-C', parent, 'rm', '--cached', '-q', 'packages/app/__pycache__/mod.cpython-312.pyc'], { stdio: 'ignore' })
  const ev2 = makeEvidence(sub)
  const untracked = await ev2.verify({ absolute: pyc, projectRoot: sub, projectMarkers: ['pyproject.toml'], ruleId: 'py-pyc-file' })
  assert.equal(untracked.eligible, true, JSON.stringify(untracked))
})

// --- 加固修复（git 字面 pathspec、大小写折叠、maven、ts rootDir、排除词） ---

test('git pathspec 是字面量：含 [中括号] 的项目目录不会丢弃已跟踪文件', async (t) => {
  // 仓库根包含字面名为 "pkg[1]" 的子目录。若无 --literal-pathspecs，
  // pathspec "pkg[1]" 会成为 glob，可能返回空的已跟踪清单，错误地
  // 将已跟踪的 pyc 报告为未跟踪。
  const parent = await fixture(t, 'glob')
  gitInit(parent)
  await write(parent, 'readme.txt')
  execFileSync('git', ['-C', parent, 'add', 'readme.txt'], { stdio: 'ignore' })
  const sub = path.join(parent, 'pkg[1]')
  await write(sub, 'mod.py')
  const pyc = await write(sub, '__pycache__/mod.cpython-312.pyc')
  execFileSync('git', ['-C', parent, 'add', '-f', 'pkg[1]/__pycache__/mod.cpython-312.pyc'], { stdio: 'ignore' })

  const ev = makeEvidence(sub)
  const r = await ev.verify({ absolute: pyc, projectRoot: sub, projectMarkers: ['pyproject.toml'], ruleId: 'py-pyc-file' })
  assert.equal(r.eligible, false, JSON.stringify(r))
  assert.match(r.reason, /git-tracked/)
})

test('git 跟踪比较做 Windows 大小写折叠：索引大小写与磁盘大小写仍被视为已跟踪', { skip: process.platform !== 'win32' && 'Windows case-fold rule' }, async (t) => {
  const root = await fixture(t, 'case')
  gitInit(root)
  await write(root, 'mod.py')
  const pyc = await write(root, '__pycache__/mod.cpython-312.pyc')
  // 用与磁盘 fixture 路径不同的组成部分大小写添加。
  execFileSync('git', ['-C', root, 'add', '-f', '__PYCACHE__/mod.cpython-312.pyc'], { stdio: 'ignore' })
  const ev = makeEvidence(root)
  const r = await ev.verify({ absolute: pyc, projectRoot: root, projectMarkers: ['pyproject.toml'], ruleId: 'py-pyc-file' })
  assert.equal(r.eligible, false, JSON.stringify(r))
  assert.match(r.reason, /git-tracked/)
})

test('Maven 默认包（target/classes/App.class）映射到 src/main/java/App.java', async (t) => {
  const root = await fixture(t, 'mvn-default')
  await write(root, 'src/main/java/App.java')
  const cls = await write(root, 'target/classes/App.class')
  const ev = makeEvidence(root)
  const r = await ev.verify({ absolute: cls, projectRoot: root, projectMarkers: ['pom.xml'], ruleId: 'maven-class-file' })
  assert.equal(r.eligible, true, JSON.stringify(r))
})

test('Maven 分桶严格：classes/ 产物不会解析到 src/test/java 源', async (t) => {
  const root = await fixture(t, 'mvn-strict')
  await write(root, 'src/test/java/com/acme/Widget.java') // 仅存在 TEST 源
  const cls = await write(root, 'target/classes/com/acme/Widget.class') // main-classes 产物
  const ev = makeEvidence(root)
  const r = await ev.verify({ absolute: cls, projectRoot: root, projectMarkers: ['pom.xml'], ruleId: 'maven-class-file' })
  assert.equal(r.eligible, false, JSON.stringify(r))
})

test('符号链接到项目外的 Maven 源目录不合格', async (t) => {
  const root = await fixture(t, 'mvn-link')
  const outside = await fixture(t, 'mvn-out')
  await write(outside, 'com/acme/Widget.java')
  const cls = await write(root, 'target/classes/com/acme/Widget.class')
  // src/main 是指向外部目录的符号链接：标准源路径逃逸出项目。
  await fs.mkdir(path.join(root, 'src'), { recursive: true })
  try {
    await fs.symlink(outside, path.join(root, 'src', 'main'), 'dir')
  } catch (error) {
    t.skip(`symlink unavailable: ${error.code}`)
    return
  }
  const ev = makeEvidence(root)
  const r = await ev.verify({ absolute: cls, projectRoot: root, projectMarkers: ['pom.xml'], ruleId: 'maven-class-file' })
  assert.equal(r.eligible, false, JSON.stringify(r))
})

test('TS 官方公式：rootDir+outDir => <outDir>/<rootDir 到 config 的相对路径>/<config>.tsbuildinfo', async (t) => {
  // 官方示例：rootDir=src、outDir=dest、config=./tsconfig.json。
  // 从 src/ 到 ./tsconfig.json 的相对路径是 '../'，因此默认是
  // dest/../tsconfig.tsbuildinfo = ./tsconfig.tsbuildinfo（不在 dest 内）。
  const root = await fixture(t, 'ts-rootdir-official')
  await write(root, 'tsconfig.json', JSON.stringify({ compilerOptions: { rootDir: './src', outDir: './dest', incremental: true } }))
  const correct = await write(root, 'tsconfig.tsbuildinfo') // 位于配置旁（按公式）
  const ev = makeEvidence(root)
  assert.equal((await ev.verify({ absolute: correct, projectRoot: root, projectMarkers: ['tsconfig.json'], ruleId: 'ts-buildinfo-file' })).eligible, true)
  // dest 内那个天真但错误的位置绝不可被接受。
  const wrong = await write(root, 'dest/tsconfig.tsbuildinfo')
  const ev2 = makeEvidence(root)
  assert.equal((await ev2.verify({ absolute: wrong, projectRoot: root, projectMarkers: ['tsconfig.json'], ruleId: 'ts-buildinfo-file' })).eligible, false)
})

test('TS：rootDir 嵌套更深时构建信息位于 <outDir>/<rel> 下，而非配置旁边', async (t) => {
  // 配置在项目根；rootDir=./src；outDir=./dest；relative(src -> root) = '..'，
  // 因此构建信息 = dest/../tsconfig.tsbuildinfo = ./tsconfig.tsbuildinfo。但若配置
  // 位于 rootDir 下的子目录，相对路径是真实子路径。验证该子路径形式。
  const root = await fixture(t, 'ts-rootdir-sub')
  // 配置在 packages/app/tsconfig.json，rootDir packages（相对于配置目录），
  // outDir dist => relative(packages/app? ) 让我们用相对配置的 rootDir '..'。
  await write(root, 'packages/app/tsconfig.json', JSON.stringify({ compilerOptions: { rootDir: '..', outDir: './dist', incremental: true } }))
  // relative(rootDirAbs, configAbs)：rootDir=packages，config=packages/app => rel='app'
  // 构建信息 = packages/app/dist/app/tsconfig.tsbuildinfo
  const correct = await write(root, 'packages/app/dist/app/tsconfig.tsbuildinfo')
  const ev = makeEvidence(root)
  const r = await ev.verify({ absolute: correct, projectRoot: root, projectMarkers: ['tsconfig.json'], ruleId: 'ts-buildinfo-file' })
  assert.equal(r.eligible, true, JSON.stringify(r))
})

test('TS：无显式 tsBuildInfoFile 的 outFile 不豁免（两种自动候选形式）；显式覆盖仍合格', async (t) => {
  // 默认的 outFile 派生名称在官方文档中含糊；我们不猜测。
  const root = await fixture(t, 'ts-outfile')
  await write(root, 'tsconfig.json', JSON.stringify({ compilerOptions: { outFile: './out/bundle.js', incremental: true } }))
  for (const rel of ['out/bundle.js.tsbuildinfo', 'out/bundle.tsbuildinfo']) {
    const candidate = await write(root, rel)
    const ev = makeEvidence(root)
    assert.equal((await ev.verify({ absolute: candidate, projectRoot: root, projectMarkers: ['tsconfig.json'], ruleId: 'ts-buildinfo-file' })).eligible, false, rel)
  }
  // 显式 tsBuildInfoFile 覆盖（同时设置了 outFile）是受支持的。
  const root2 = await fixture(t, 'ts-outfile-explicit')
  await write(root2, 'tsconfig.json', JSON.stringify({ compilerOptions: { outFile: './out/bundle.js', tsBuildInfoFile: './out/custom.tsbuildinfo', incremental: true } }))
  const explicit = await write(root2, 'out/custom.tsbuildinfo')
  const ev2 = makeEvidence(root2)
  assert.equal((await ev2.verify({ absolute: explicit, projectRoot: root2, projectMarkers: ['tsconfig.json'], ruleId: 'ts-buildinfo-file' })).eligible, true)

  const root3 = await fixture(t, 'ts-badtype')
  await write(root3, 'tsconfig.json', JSON.stringify({ compilerOptions: { outDir: 123, incremental: true } }))
  const info3 = await write(root3, '123/tsconfig.tsbuildinfo')
  const ev3 = makeEvidence(root3)
  assert.equal((await ev3.verify({ absolute: info3, projectRoot: root3, projectMarkers: ['tsconfig.json'], ruleId: 'ts-buildinfo-file' })).eligible, false)
})

test('排除词在所有平台上不区分大小写；target/classes 内 Java 包 vendor/backup 允许', async (t) => {
  // "BACKUP"（大写）内的 pyc 即便在 POSIX 上也绝不豁免。
  const root = await fixture(t, 'excl-case')
  await write(root, 'BACKUP/mod.py')
  const pyc = await write(root, 'BACKUP/__pycache__/mod.cpython-312.pyc')
  const ev = makeEvidence(root)
  const excluded = await ev.verify({ absolute: pyc, projectRoot: root, projectMarkers: ['pyproject.toml'], ruleId: 'py-pyc-file' })
  assert.equal(excluded.eligible, false)
  assert.match(excluded.reason, /excluded-domain/)

  // 位于 target/classes 内部、字面名为 `vendor`/`backup` 的合法 Java 包是可以的。
  const jroot = await fixture(t, 'java-vendor')
  await write(jroot, 'src/main/java/com/vendor/backup/Widget.java')
  const cls = await write(jroot, 'target/classes/com/vendor/backup/Widget.class')
  const jev = makeEvidence(jroot)
  const jr = await jev.verify({ absolute: cls, projectRoot: jroot, projectMarkers: ['pom.xml'], ruleId: 'maven-class-file' })
  assert.equal(jr.eligible, true, JSON.stringify(jr))
})

test('校验期间预算耗尽绝不产生豁免（对照：充足预算合格）', async (t) => {
  const root = await fixture(t, 'budget-mid')
  await write(root, 'mod.py')
  const pyc = await write(root, '__pycache__/mod.cpython-312.pyc')
  // 对照：预算充足时该 fixture 确实合格，证明低预算下的 false 是
  // 由耗尽引起，而非无关失败。
  const ok = await makeEvidence(root, { budget: 100000 }).verify({ absolute: pyc, projectRoot: root, projectMarkers: ['pyproject.toml'], ruleId: 'py-pyc-file' })
  assert.equal(ok.eligible, true, JSON.stringify(ok))
  // 预算耗尽为 1 单位：甚至无法完成，绝不豁免。
  const exhausted = await makeEvidence(root, { budget: 1 }).verify({ absolute: pyc, projectRoot: root, projectMarkers: ['pyproject.toml'], ruleId: 'py-pyc-file' })
  assert.equal(exhausted.eligible, false, JSON.stringify(exhausted))
})

test('抛出的 consume() 作为编程错误浮现（而非静默不豁免）', async (t) => {
  const root = await fixture(t, 'throw')
  await write(root, 'mod.py')
  const pyc = await write(root, '__pycache__/mod.cpython-312.pyc')
  const ev = createDisposableEvidence({ boundary: root, consume: () => { throw new Error('boom') } })
  await assert.rejects(() => ev.verify({ absolute: pyc, projectRoot: root, projectMarkers: ['pyproject.toml'], ruleId: 'py-pyc-file' }), /boom/)
})

test('包含关系区分大小写：大小写不同的边界不授予豁免', async (t) => {
  const root = await fixture(t, 'case-contain')
  await write(root, 'mod.py')
  const pyc = await write(root, '__pycache__/mod.cpython-312.pyc')
  // 仅在大小写上不同的边界（例如将某目录组成部分大写）必须
  // 在区分大小写的 NTFS 假设下不被视为包含真实项目。
  // 通过改变最后一个目录组成部分的大小写来构建边界字符串。
  const parent = path.dirname(root)
  const leaf = path.basename(root)
  const upper = leaf.toUpperCase()
  if (upper === leaf) { t.skip('leaf already uppercase'); return }
  const oddBoundary = path.join(parent, upper)
  // 大写后的边界不存在；即便存在，包含关系也必须精确。
  const ev = makeEvidence(oddBoundary)
  const r = await ev.verify({ absolute: pyc, projectRoot: root, projectMarkers: ['pyproject.toml'], ruleId: 'py-pyc-file' })
  assert.equal(r.eligible, false, JSON.stringify(r))
  assert.match(r.reason, /outside-boundary/)
  // 对照：精确大小写的边界（真实路径）在存在源文件时确实合格。
  const okEv = makeEvidence(root)
  assert.equal((await okEv.verify({ absolute: pyc, projectRoot: root, projectMarkers: ['pyproject.toml'], ruleId: 'py-pyc-file' })).eligible, true)
})
