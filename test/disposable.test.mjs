// src/core/disposable.js 的单元测试——保守的、受项目边界约束的
// 可丢弃构建/缓存文件识别。仅使用合成路径形状；无
// 文件系统 IO。只有普通文件才可丢弃：目录条目
// 绝不减少删除计数。
//
// v2 加固：归档/依赖前缀不是豁免域；Python
// pyc 词干必须是严格的点分标识符；Cargo 依赖产物
// 不再自动豁免（现按常规计数）。

import { test } from 'node:test'
import assert from 'node:assert/strict'
import {
  classifyDisposable,
  PROJECT_MARKERS,
  EXCLUDED_DISPOSABLE_SEGMENTS,
} from '../dist/src/core/disposable.js'

const PY = ['pyproject.toml']
const PYTEST = ['pyproject.toml', 'pytest.ini']
const MY = ['mypy.ini', 'pyproject.toml']
const MAVEN = ['pom.xml']
const TS = ['tsconfig.json']
const TS_ONLY = ['tsconfig.json']
const JS_ONLY = ['package.json']
const RUST = ['Cargo.toml']

const disposable = (relativePath, projectMarkers, isDirectory = false) =>
  classifyDisposable({ relativePath, projectMarkers, isDirectory })
const isDisposable = (relativePath, projectMarkers, isDirectory = false) =>
  classifyDisposable({ relativePath, projectMarkers, isDirectory }).disposable
const ruleOf = (relativePath, projectMarkers) =>
  classifyDisposable({ relativePath, projectMarkers }).ruleId

test('导出纯 string[] PROJECT_MARKERS 清单（不含 package.json）', () => {
  assert.ok(Array.isArray(PROJECT_MARKERS))
  assert.ok(PROJECT_MARKERS.every((m) => typeof m === 'string' && !m.includes('/')))
  for (const m of ['pyproject.toml', 'pytest.ini', 'mypy.ini', 'pom.xml', 'tsconfig.json']) {
    assert.ok(PROJECT_MARKERS.includes(m), `缺少 ${m}`)
  }
  assert.equal(PROJECT_MARKERS.includes('package.json'), false, 'package.json 不是标记')
  // Cargo.toml 保留为项目边界标记，即便本轮它不门控任何
  // 规则（这样嵌套的 Rust 项目不会继承外层标记）。
  assert.equal(PROJECT_MARKERS.includes('Cargo.toml'), true, 'Cargo.toml 是边界标记')
})

test('Cargo.toml 标记存在本身从不授予豁免', () => {
  // 当仅存在 Cargo 边界标记时，没有任何东西变为可丢弃：
  // 不触发 pyc/pytest/mypy/maven/ts 规则，Cargo 产物按常规计数。
  assert.equal(isDisposable('__pycache__/mod.cpython-312.pyc', RUST), false)
  assert.equal(isDisposable('.pytest_cache/v/cache/nodeids', RUST), false)
  assert.equal(isDisposable('.mypy_cache/3.12/mod.data.json', RUST), false)
  assert.equal(isDisposable('target/classes/App.class', RUST), false)
  assert.equal(isDisposable('tsconfig.tsbuildinfo', RUST), false)
  assert.equal(isDisposable('target/debug/deps/foo-deadbeef.rlib', RUST), false)
})

test('导出不可变的 EXCLUDED_DISPOSABLE_SEGMENTS，覆盖归档/依赖域', () => {
  assert.ok(Array.isArray(EXCLUDED_DISPOSABLE_SEGMENTS))
  assert.ok(Object.isFrozen(EXCLUDED_DISPOSABLE_SEGMENTS))
  for (const s of ['backup', 'backups', 'archive', 'archives', 'snapshot', 'snapshots', 'node_modules', 'vendor', 'third_party', '.git']) {
    assert.ok(EXCLUDED_DISPOSABLE_SEGMENTS.includes(s), `缺少 ${s}`)
  }
  // build/dist 有意不被禁用（合法的 TS 输出可以放在那里）。
  assert.equal(EXCLUDED_DISPOSABLE_SEGMENTS.includes('build'), false)
  assert.equal(EXCLUDED_DISPOSABLE_SEGMENTS.includes('dist'), false)
})

test('python 字节码文件可丢弃，带可选 PEP 488 opt tag', () => {
  assert.equal(ruleOf('__pycache__/mod.cpython-312.pyc', PY), 'py-pyc-file')
  assert.equal(ruleOf('src/pkg/__pycache__/mod.cpython-311.pyc', PY), 'py-pyc-file')
  assert.equal(ruleOf('__pycache__/mod.cpython-312.opt-1.pyc', PY), 'py-pyc-file')
  assert.equal(ruleOf('__pycache__/mod.cpython-312.opt-2.pyc', PY), 'py-pyc-file')
  // 当每一段都是 Python 标识符时，点分模块词干即可
  assert.equal(ruleOf('__pycache__/a.b.cpython-310.pyc', PY), 'py-pyc-file')
})

test('python 字节码需要 python 标记与严格的词干形状', () => {
  assert.equal(isDisposable('__pycache__/mod.cpython-312.pyc', []), false)
  assert.equal(isDisposable('__pycache__/mod.cpython-312.pyc', JS_ONLY), false)
  // 无 tag、非 pyc、错误父目录、__pycache__ 之外都不匹配
  assert.equal(isDisposable('__pycache__/mod.pyc', PY), false)
  assert.equal(isDisposable('__pycache__/notes.txt', PY), false)
  assert.equal(isDisposable('src/mod.cpython-312.pyc', PY), false)
  assert.equal(isDisposable('__pycache__/mod.opt-1.pyc', PY), false) // 无 cpython tag
  // v2：词干必须是严格的点分标识符——拒绝异常词干。
  assert.equal(isDisposable('__pycache__/mod-name.cpython-312.pyc', PY), false)
  assert.equal(isDisposable('__pycache__/mod+extra.cpython-312.pyc', PY), false)
  assert.equal(isDisposable('__pycache__/a..b.cpython-312.pyc', PY), false) // 空段
  assert.equal(isDisposable('__pycache__/.hidden.cpython-312.pyc', PY), false) // 前导空段
})

test('.pytest_cache/v/cache 下的 pytest 缓存状态文件可丢弃', () => {
  assert.equal(ruleOf('.pytest_cache/v/cache/nodeids', PYTEST), 'pytest-cache-file')
  assert.equal(ruleOf('.pytest_cache/v/cache/lastfailed', PYTEST), 'pytest-cache-file')
  assert.equal(ruleOf('.pytest_cache/v/cache/stepwise', PYTEST), 'pytest-cache-file')
  // 缓存目录中的其他名称（如 README.md、CACHEDIR.TAG）不被豁免
  assert.equal(isDisposable('.pytest_cache/v/cache/README.md', PYTEST), false)
  assert.equal(isDisposable('.pytest_cache/CACHEDIR.TAG', PYTEST), false)
  assert.equal(isDisposable('.pytest_cache/v/cache/random', PYTEST), false)
  // 错误深度 / 标记
  assert.equal(isDisposable('.pytest_cache/v/cache/nodeids', []), false)
  assert.equal(isDisposable('sub/.pytest_cache/v/cache/nodeids', PYTEST), false)
})

test('.mypy_cache/<version>/ 下的 mypy 缓存 json 文件可丢弃', () => {
  assert.equal(ruleOf('.mypy_cache/3.12/mod.data.json', MY), 'mypy-cache-file')
  assert.equal(ruleOf('.mypy_cache/3.12/mod.meta.json', MY), 'mypy-cache-file')
  assert.equal(ruleOf('.mypy_cache/3.11/pkg/sub/mod.data.json', MY), 'mypy-cache-file')
  // CACHEDIR.TAG 与其他文件不匹配
  assert.equal(isDisposable('.mypy_cache/3.12/CACHEDIR.TAG', MY), false)
  assert.equal(isDisposable('.mypy_cache/3.12/mod.txt', MY), false)
  // 版本目录必须是 <major>.<minor>；需要 mypy 标记
  assert.equal(isDisposable('.mypy_cache/latest/mod.data.json', MY), false)
  assert.equal(isDisposable('.mypy_cache/3.12/mod.data.json', JS_ONLY), false)
})

test('target/{classes,test-classes} 下的 maven 编译 class 文件可丢弃', () => {
  assert.equal(ruleOf('target/classes/com/acme/App.class', MAVEN), 'maven-class-file')
  assert.equal(ruleOf('target/test-classes/com/acme/AppTest.class', MAVEN), 'maven-class-file')
  assert.equal(ruleOf('target/classes/App.class', MAVEN), 'maven-class-file')
  // v2：嵌套 $ 类在 adapter 层仍映射到外层源文件；匹配器接受它们。
  assert.equal(ruleOf('target/classes/com/acme/Outer$Inner.class', MAVEN), 'maven-class-file')
  // 非 class 文件、其他 target 子目录、缺失标记
  assert.equal(isDisposable('target/classes/App.java', MAVEN), false)
  assert.equal(isDisposable('target/maven-status/foo.txt', MAVEN), false)
  assert.equal(isDisposable('target/classes/App.class', JS_ONLY), false)
  // 名为 *.class 的目录不是文件（isDirectory => false 本来就为假）
  assert.equal(isDisposable('target/classes/App.class', MAVEN, true), false)
})

test('v2：target/classes 内的 Java 包片段不作为归档前缀被禁用', () => {
  // 名为 "archive"、"vendor"、"backup"、"snapshot" 的合法 Java 包
  // 位于 target/classes 之下时仍须豁免（不是归档/前缀目录）。
  assert.equal(ruleOf('target/classes/com/archive/App.class', MAVEN), 'maven-class-file')
  assert.equal(ruleOf('target/classes/com/vendor/util/Helper.class', MAVEN), 'maven-class-file')
  assert.equal(ruleOf('target/test-classes/backup/Snapshot$1.class', MAVEN), 'maven-class-file')
})

test('v2：嵌套在产物之上的归档/依赖前缀下的路径不被豁免', () => {
  // 归档/依赖域即使带标记也不是豁免域。
  for (const prefix of ['backup', 'backups', 'archive', 'archives', 'snapshot', 'snapshots', 'node_modules', 'vendor', 'third_party', '.git']) {
    assert.equal(
      isDisposable(`${prefix}/__pycache__/mod.cpython-312.pyc`, PY),
      false,
      `${prefix}/ 必须阻止 pyc`,
    )
    assert.equal(
      isDisposable(`${prefix}/.pytest_cache/v/cache/nodeids`, PYTEST),
      false,
      `${prefix}/ 必须阻止 pytest 缓存`,
    )
    assert.equal(
      isDisposable(`${prefix}/x.tsbuildinfo`, TS),
      false,
      `${prefix}/ 必须阻止 tsbuildinfo`,
    )
  }
  // 不区分大小写
  assert.equal(isDisposable('Backup/__pycache__/mod.cpython-312.pyc', PY), false)
  assert.equal(isDisposable('NODE_MODULES/x.tsbuildinfo', TS), false)
  // 但 build/dist 允许（合法的 TS 输出可以放在那里）。
  assert.equal(ruleOf('dist/app.tsbuildinfo', TS), 'ts-buildinfo-file')
  assert.equal(ruleOf('build/app.tsbuildinfo', TS), 'ts-buildinfo-file')
})

test('v2：Cargo 依赖产物不再自动豁免（按常规计数）', () => {
  // 旧规则本会匹配这些；本轮已移除 Cargo 规则。
  assert.equal(isDisposable('target/debug/deps/libfoo-1a2b3c4d5e6f7a8b.rlib', RUST), false)
  assert.equal(isDisposable('target/release/deps/foo-0123456789abcdef.rmeta', RUST), false)
  assert.equal(isDisposable('target/debug/deps/foo-deadbeef.d', RUST), false)
  // 即使没有 Cargo 标记，它们也是普通文件（不匹配，也不拒绝）。
  assert.equal(isDisposable('target/debug/deps/foo-deadbeef.rlib', []), false)
  // 旧的负向断言仍然成立（错误 profile/目录/扩展名从不匹配）。
  assert.equal(isDisposable('target/custom/deps/foo-deadbeef.rlib', RUST), false)
  assert.equal(isDisposable('target/debug/build/foo-deadbeef.rlib', RUST), false)
  assert.equal(isDisposable('target/debug/deps/foo.rlib', RUST), false)
  assert.equal(isDisposable('target/debug/deps/foo-deadbeef.o', RUST), false)
  // Maven target/classes 仍有效，且不会与 Cargo target/deps 混淆。
  assert.equal(ruleOf('target/classes/App.class', MAVEN), 'maven-class-file')
})

test('带 tsconfig 标记时 typescript .tsbuildinfo 文件可丢弃', () => {
  assert.equal(ruleOf('tsconfig.tsbuildinfo', TS), 'ts-buildinfo-file')
  assert.equal(ruleOf('tsconfig.tsbuildinfo', TS_ONLY), 'ts-buildinfo-file')
  assert.equal(ruleOf('packages/app/tsconfig.app.tsbuildinfo', TS), 'ts-buildinfo-file')
  assert.equal(ruleOf('dist/tsconfig.tsbuildinfo', TS), 'ts-buildinfo-file')
  // 需要 tsconfig 标记；仅 package.json 不够
  assert.equal(isDisposable('tsconfig.tsbuildinfo', JS_ONLY), false)
  assert.equal(isDisposable('tsconfig.tsbuildinfo', []), false)
  assert.equal(isDisposable('src/app.ts', TS), false)
})

test('这是文件白名单：目录条目绝不可丢弃', () => {
  const all = PROJECT_MARKERS.slice()
  for (const name of ['__pycache__', '.pytest_cache', '.mypy_cache', 'target', 'target/classes', 'target/debug/deps', 'dist', 'build', 'node_modules', '.git']) {
    assert.equal(isDisposable(name, all, true), false, `目录 ${name} 不得豁免`)
  }
})

test('宽泛目录树与范围外生态不按名称豁免', () => {
  const all = PROJECT_MARKERS.slice()
  for (const name of ['dist', 'build', 'out', 'tmp', 'logs', 'backup', 'vendor', 'node_modules', '.git', 'coverage']) {
    assert.equal(isDisposable(`${name}/file.bin`, all, false), false, `${name} 下的文件不得豁免`)
  }
  // Gradle/Go/PHP 产物不在范围内
  assert.equal(isDisposable('build/classes/Main.class', ['build.gradle'], false), false)
  assert.equal(isDisposable('bin/app', ['go.mod'], false), false)
})

test('伪装成缓存路径的用户文件不被豁免', () => {
  assert.equal(isDisposable('.env', PY), false)
  assert.equal(isDisposable('src/secret.py', PY), false)
  assert.equal(isDisposable('__pycache__/../../.ssh/id_rsa', PY), false)
  assert.equal(isDisposable('__pycache__/.npmrc', PY), false)
  // 位于错误位置、冒充 maven class 的用户文件
  assert.equal(isDisposable('src/App.class', MAVEN), false)
})

test('绝对路径、盘符根与路径穿越被拒绝', () => {
  for (const bad of [
    '/etc/passwd',
    'C:/Windows/System32',
    'C:\\Windows\\System32\\x.pyc',
    '\\\\server\\share\\x.pyc',
    '../outside/x.pyc',
    'a/../../b/x.pyc',
    '__pycache__/../../evil.cpython-312.pyc',
  ]) {
    assert.equal(isDisposable(bad, PY), false, `拒绝 ${bad}`)
  }
})

test('空/不安全/非字符串输入返回 { disposable:false } 而不抛错', () => {
  assert.deepEqual(classifyDisposable({}), { disposable: false })
  assert.deepEqual(classifyDisposable({ relativePath: '' }), { disposable: false })
  assert.deepEqual(classifyDisposable({ relativePath: null }), { disposable: false })
  assert.deepEqual(classifyDisposable({ relativePath: 42 }), { disposable: false })
  assert.deepEqual(classifyDisposable({ relativePath: '__pycache__\0/x.pyc', projectMarkers: PY }), {
    disposable: false,
  })
  // 点段与重复分隔符会被规范化。
  assert.equal(isDisposable('./__pycache__//mod.cpython-312.pyc', PY), true)
})

test('未知/区分大小写/类路径的 projectMarkers 被忽略', () => {
  assert.equal(isDisposable('__pycache__/m.cpython-312.pyc', ['PYPROJECT.TOML']), false)
  assert.equal(isDisposable('__pycache__/m.cpython-312.pyc', ['../pyproject.toml']), false)
  assert.equal(isDisposable('__pycache__/m.cpython-312.pyc', ['pyproject.toml', 'random']), true)
})
