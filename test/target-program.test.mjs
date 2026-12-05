// 程序分析器测试（执行面尽力而为的静态分析，
// DSR-026 + 跨语言删除分析）。仅使用合成内联源码；分析器绝不
// 执行任何内容，因此这些测试只观察所报告的事实。
//
// Python 用例针对分析器探测到的运行时运行（显式
// DSH_GUARDRAILS_PYTHON、python3、py -3、uv 托管安装）；当机器上无运行时
// 它们会以具名原因跳过。当 TypeScript 依赖不可解析时
// JS/TS 用例会跳过。
import test from 'node:test'
import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import { createProgramAnalyzer } from '../dist/src/adapter/analysis/program.js'

const explicitPython = process.env.DSH_GUARDRAILS_PYTHON || undefined

function makeEnv({ limits, signal } = {}) {
  const facts = []
  let steps = 0
  const env = {
    signal,
    limits: limits ?? { timeoutMs: 10000, maxInputBytes: 1 << 20, maxOutputBytes: 8388608, maxSteps: 20000 },
    command: (executable, args, options) => facts.push({ t: 'command', executable, args, ...options }),
    operation: (action, target, options) => facts.push({ t: 'operation', action, target, ...options }),
    child: (input) => facts.push({ t: 'child', input }),
    gap: (kind, origin) => facts.push({ t: 'gap', kind, origin }),
    candidate: (kind, reason, knownScope, origin) => facts.push({ t: 'candidate', kind, reason, knownScope, origin }),
    step: (count = 1) => { steps += count },
  }
  return { env, facts, steps: () => steps }
}

function unit(language, text, extra = {}) {
  return {
    unitId: 'u1',
    source: { kind: 'inline', text },
    language,
    context: { domain: 'host', cwd: 'C:\\synthetic\\work', platform: 'win32' },
    origin: { tool: 'run_code' },
    ...extra,
  }
}

const ofKind = (facts, t) => facts.filter(f => f.t === t)
const operations = facts => ofKind(facts, 'operation')
const candidates = facts => ofKind(facts, 'candidate')
const children = facts => ofKind(facts, 'child')
const commands = facts => ofKind(facts, 'command')
const gaps = facts => ofKind(facts, 'gap')

const analyzer = createProgramAnalyzer({ pythonExecutable: explicitPython })
test.after(() => analyzer.dispose())

// 可用性探测决定具名跳过；探测本身即是断言，
// 即纯计算单元不产生删除事实。
let pythonReady = false
let pythonSkipReason = 'python runtime unavailable (set DSH_GUARDRAILS_PYTHON)'
test.before(async () => {
  const { env, facts } = makeEnv()
  await analyzer.analyze(unit('python', 'x = 1 + 2\n'), env)
  const absent = gaps(facts).some(g => g.kind === 'no-python-runtime')
  pythonReady = !absent
  if (!pythonReady) pythonSkipReason = 'no probed python runtime (tried explicit, python3, py -3, uv-managed)'
})

let typescriptReady = false
let typescriptSkipReason = 'typescript dependency not resolvable'
try {
  createRequire(new URL('../package.json', import.meta.url))('typescript')
  typescriptReady = true
} catch { /* named skip below */ }

// ---------------- Python 提供者 ----------------

test('python: 字面量 os.remove 报告确定的精确删除', async (t) => { if (!pythonReady) return t.skip(pythonSkipReason);
  const { env, facts } = makeEnv()
  await analyzer.analyze(unit('python', "import os\nos.remove('C:/synthetic/work/a.txt')\n"), env)
  const ops = operations(facts)
  assert.equal(ops.length, 1)
  assert.equal(ops[0].action, 'delete')
  assert.deepEqual(ops[0].target, { kind: 'exact', paths: ['C:/synthetic/work/a.txt'] })
  assert.equal(ops[0].recursive, false)
  assert.equal(ops[0].condition, 'certain')
  assert.equal(ops[0].origin.line, 2)
})

test('python: 对本地传播的 join 调用 shutil.rmtree 是精确且递归的', async (t) => { if (!pythonReady) return t.skip(pythonSkipReason);
  const { env, facts } = makeEnv()
  await analyzer.analyze(unit('python', "import os, shutil\nbase = 'C:/synthetic/work'\nshutil.rmtree(os.path.join(base, 'build'))\n"), env)
  const ops = operations(facts)
  assert.equal(ops.length, 1)
  assert.equal(ops[0].action, 'delete')
  assert.equal(ops[0].recursive, true)
  assert.deepEqual(ops[0].target, { kind: 'exact', paths: ['C:/synthetic/work\\build'] })
})

test('python: from-import 别名到达 sink', async (t) => { if (!pythonReady) return t.skip(pythonSkipReason);
  const { env, facts } = makeEnv()
  await analyzer.analyze(unit('python', "from shutil import rmtree as wipe\nwipe('C:/synthetic/work/cache')\n"), env)
  const ops = operations(facts)
  assert.equal(ops.length, 1)
  assert.equal(ops[0].action, 'delete')
  assert.deepEqual(ops[0].target, { kind: 'exact', paths: ['C:/synthetic/work/cache'] })
})

test('python: 对路径构造器调用 pathlib Path.unlink 是精确的', async (t) => { if (!pythonReady) return t.skip(pythonSkipReason);
  const { env, facts } = makeEnv()
  await analyzer.analyze(unit('python', "from pathlib import Path\nPath('C:/synthetic/work/a.txt').unlink()\n"), env)
  const ops = operations(facts)
  assert.equal(ops.length, 1)
  assert.deepEqual(ops[0].target, { kind: 'exact', paths: ['C:/synthetic/work/a.txt'] })
})

test('python: 动态 sink 目标成为候选', async (t) => { if (!pythonReady) return t.skip(pythonSkipReason);
  const { env, facts } = makeEnv()
  await analyzer.analyze(unit('python', 'import os\nname = user_input\nos.remove(name)\n'), env)
  const cands = candidates(facts)
  assert.equal(ops_or_empty(operations(facts)), 0)
  assert.equal(cands.length, 1)
  assert.equal(cands[0].kind, 'unverified-effect')
  assert.equal(cands[0].knownScope, undefined)
})

test('python: 枚举循环报告候选，以已验证基址为已知范围', async (t) => { if (!pythonReady) return t.skip(pythonSkipReason);
  const { env, facts } = makeEnv()
  await analyzer.analyze(unit('python', "import os\nbase = 'C:/synthetic/work/logs'\nfor name in os.listdir(base):\n    os.remove(name)\n"), env)
  const cands = candidates(facts)
  assert.equal(operations(facts).length, 0)
  assert.equal(cands.length, 1)
  assert.equal(cands[0].kind, 'unverified-effect')
  assert.deepEqual(cands[0].knownScope, ['C:/synthetic/work/logs'])
})

test('python: 静态 argv subprocess 报告命令事实', async (t) => { if (!pythonReady) return t.skip(pythonSkipReason);
  const { env, facts } = makeEnv()
  await analyzer.analyze(unit('python', "import subprocess\nsubprocess.run(['rm', '-rf', './tmp/x'])\n"), env)
  const cmds = commands(facts)
  assert.equal(cmds.length, 1)
  assert.equal(cmds[0].executable, 'rm')
  assert.deepEqual(cmds[0].args, ['-rf', './tmp/x'])
  assert.equal(cmds[0].condition, 'certain')
})

test('python: subprocess shell 字符串与 os.system 报告 shell 子命令', async (t) => { if (!pythonReady) return t.skip(pythonSkipReason);
  const { env, facts } = makeEnv()
  await analyzer.analyze(unit('python', "import os, subprocess\nsubprocess.run('rm -rf ./tmp/x', shell=True)\nos.system('rm -rf ./tmp/y')\n"), env)
  const kids = children(facts)
  assert.equal(kids.length, 2)
  for (const kid of kids) {
    assert.equal(kid.input.source.kind, 'inline')
    assert.ok(kid.input.source.text.startsWith('rm -rf ./tmp/'))
    assert.equal(kid.input.language, 'unknown') // win32 上下文：cmd.exe 不是已建模的 dialect
  }
})

test('python: 语言运行时 spawn 作为 argv 子命令委托', async (t) => { if (!pythonReady) return t.skip(pythonSkipReason);
  const { env, facts } = makeEnv()
  await analyzer.analyze(unit('python', "import subprocess\nsubprocess.run(['python', 'cleanup.py'])\n"), env)
  const kids = children(facts)
  assert.equal(kids.length, 1)
  assert.equal(kids[0].input.source.kind, 'argv')
  assert.equal(kids[0].input.source.executable, 'python')
  assert.deepEqual(kids[0].input.source.args, ['cleanup.py'])
  assert.equal(kids[0].input.language, 'unknown')
})

test('python: 被调用的本地清理函数绑定其参数', async (t) => { if (!pythonReady) return t.skip(pythonSkipReason);
  const { env, facts } = makeEnv()
  await analyzer.analyze(unit('python', "import shutil\ndef clean(target):\n    shutil.rmtree(target)\nclean('C:/synthetic/work/out')\n"), env)
  const ops = operations(facts)
  assert.equal(ops.length, 1)
  assert.deepEqual(ops[0].target, { kind: 'exact', paths: ['C:/synthetic/work/out'] })
  assert.equal(ops[0].origin.function, 'clean')
})

test('python: 从未调用的 sink 函数是缺口，而非静默跳过', async (t) => { if (!pythonReady) return t.skip(pythonSkipReason);
  const { env, facts } = makeEnv()
  await analyzer.analyze(unit('python', "import shutil\ndef never_called():\n    shutil.rmtree('C:/synthetic/work/x')\n"), env)
  assert.equal(operations(facts).length, 0)
  const gs = gaps(facts)
  assert.ok(gs.some(g => g.kind === 'unreached-sink-function' && g.origin.function === 'never_called'))
})

test('python: tools SDK 子调用不在此判定', async (t) => { if (!pythonReady) return t.skip(pythonSkipReason);
  const { env, facts } = makeEnv()
  await analyzer.analyze(unit('python', "tools.run('bash', 'rm -rf ./x')\n"), env)
  assert.equal(commands(facts).length, 0)
  assert.equal(children(facts).length, 0)
  assert.equal(candidates(facts).length, 0)
})

test('python: eval 报告动态执行候选', async (t) => { if (!pythonReady) return t.skip(pythonSkipReason);
  const { env, facts } = makeEnv()
  await analyzer.analyze(unit('python', 'eval(payload)\n'), env)
  assert.ok(candidates(facts).some(c => c.kind === 'dynamic-execution'))
})

test('python: 控制流嵌套 sink 是可能而非确定', async (t) => { if (!pythonReady) return t.skip(pythonSkipReason);
  const { env, facts } = makeEnv()
  await analyzer.analyze(unit('python', "import os\nif flag:\n    os.remove('C:/synthetic/work/a.txt')\n"), env)
  assert.equal(operations(facts)[0].condition, 'possible')
})

test('python: os.rename 报告 move-source', async (t) => { if (!pythonReady) return t.skip(pythonSkipReason);
  const { env, facts } = makeEnv()
  await analyzer.analyze(unit('python', "import os\nos.rename('C:/synthetic/work/a', 'C:/synthetic/work/b')\n"), env)
  const ops = operations(facts)
  assert.equal(ops.length, 1)
  assert.equal(ops[0].action, 'move-source')
  assert.deepEqual(ops[0].target, { kind: 'exact', paths: ['C:/synthetic/work/a'] })
  assert.match(ops[0].details, /C:\/synthetic\/work\/b/)
})

test('python: 语法错误报告 parse-failed 缺口', async (t) => { if (!pythonReady) return t.skip(pythonSkipReason);
  const { env, facts } = makeEnv()
  await analyzer.analyze(unit('python', 'def broken(:\n'), env)
  assert.ok(gaps(facts).some(g => g.kind === 'parse-failed'))
})

// ---------------- JS/TS 提供者（TypeScript Compiler API） ----------------

test('ts: 从 node:fs/promises 具名导入 rm 是精确删除', async (t) => { if (!typescriptReady) return t.skip(typescriptSkipReason);
  const { env, facts } = makeEnv()
  await analyzer.analyze(unit('typescript', "import { rm } from 'node:fs/promises';\nawait rm('C:/synthetic/work/a.txt');\n"), env)
  const ops = operations(facts)
  assert.equal(ops.length, 1)
  assert.deepEqual(ops[0].target, { kind: 'exact', paths: ['C:/synthetic/work/a.txt'] })
  assert.equal(ops[0].condition, 'certain')
})

test('ts: 带 recursive 选项的 fs.rmSync 拼接并传播递归', async (t) => { if (!typescriptReady) return t.skip(typescriptSkipReason);
  const { env, facts } = makeEnv()
  await analyzer.analyze(unit('typescript', "import fs from 'node:fs';\nimport path from 'node:path';\nconst dir = 'C:/synthetic/work';\nfs.rmSync(path.join(dir, 'build'), { recursive: true });\n"), env)
  const ops = operations(facts)
  assert.equal(ops.length, 1)
  assert.deepEqual(ops[0].target, { kind: 'exact', paths: ['C:/synthetic/work\\build'] })
  assert.equal(ops[0].recursive, true)
})

test('ts: 文件读取、写入与复制报告内容目标而不执行', async (t) => {
  if (!typescriptReady) return t.skip(typescriptSkipReason)
  const { env, facts } = makeEnv()
  await analyzer.analyze(unit('typescript', `
    import { readFile, writeFile, copyFile } from 'node:fs/promises';
    await readFile('vault.txt');
    await writeFile('result.txt', 'data only');
    await copyFile('source.txt', 'destination.txt');
  `), env)
  assert.deepEqual(operations(facts).map(({ action, target }) => [action, target.paths[0]]), [
    ['read-content', 'vault.txt'], ['write-content', 'result.txt'],
    ['copy-content', 'source.txt'], ['write-content', 'destination.txt'],
  ])
})

test('ts: 动态 recursive 选项绝不被视为非递归删除', async (t) => {
  if (!typescriptReady) return t.skip(typescriptSkipReason)
  const { env, facts } = makeEnv()
  await analyzer.analyze(unit('typescript', `import { rm } from 'node:fs/promises'; await rm('dir', { recursive: flag });`), env)
  assert.equal(operations(facts)[0].recursive, 'unknown')
})

test('ts: 本地别名 const rm = fs.rm 到达 sink', async (t) => { if (!typescriptReady) return t.skip(typescriptSkipReason);
  const { env, facts } = makeEnv()
  await analyzer.analyze(unit('typescript', "import fs from 'node:fs';\nconst rm = fs.rm;\nawait rm('C:/synthetic/work/a.txt');\n"), env)
  assert.equal(operations(facts).length, 1)
})

test('ts: rimraf 调用是递归删除', async (t) => { if (!typescriptReady) return t.skip(typescriptSkipReason);
  const { env, facts } = makeEnv()
  await analyzer.analyze(unit('typescript', "import { rimraf } from 'rimraf';\nawait rimraf('C:/synthetic/work/cache');\n"), env)
  const ops = operations(facts)
  assert.equal(ops.length, 1)
  assert.equal(ops[0].recursive, true)
})

test('ts: fs-extra removeSync 是递归删除；emptyDir 标注仅内容', async (t) => { if (!typescriptReady) return t.skip(typescriptSkipReason);
  const { env, facts } = makeEnv()
  await analyzer.analyze(unit('javascript', "const { removeSync, emptyDirSync } = require('fs-extra');\nremoveSync('C:/synthetic/work/x');\nemptyDirSync('C:/synthetic/work/y');\n"), env)
  const ops = operations(facts)
  assert.equal(ops.length, 2)
  assert.equal(ops[0].recursive, true)
  assert.equal(ops[1].recursive, true)
  assert.match(ops[1].details, /contents/)
})

test('ts: 带字面量命令的 exec 报告 shell 子命令；动态命令为候选', async (t) => { if (!typescriptReady) return t.skip(typescriptSkipReason);
  const { env, facts } = makeEnv()
  await analyzer.analyze(unit('typescript', "import { exec, execSync } from 'node:child_process';\nexec('rm -rf ./tmp/x');\nexecSync(cmd);\n"), env)
  const kids = children(facts)
  assert.equal(kids.length, 1)
  assert.equal(kids[0].input.source.text, 'rm -rf ./tmp/x')
  assert.equal(candidates(facts).length, 1)
  assert.equal(candidates(facts)[0].kind, 'dynamic-execution')
})

test('ts: 运行时 spawn 作为 argv 子命令委托，纯命令报告命令事实', async (t) => { if (!typescriptReady) return t.skip(typescriptSkipReason);
  const { env, facts } = makeEnv()
  await analyzer.analyze(unit('typescript', "import { spawn } from 'node:child_process';\nspawn('node', ['cleanup.js']);\nspawn('rm', ['-rf', './tmp/x']);\n"), env)
  const kids = children(facts)
  assert.equal(kids.length, 1)
  assert.deepEqual(kids[0].input.source, { kind: 'argv', executable: 'node', args: ['cleanup.js'] })
  const cmds = commands(facts)
  assert.equal(cmds.length, 1)
  assert.equal(cmds[0].executable, 'rm')
  assert.deepEqual(cmds[0].args, ['-rf', './tmp/x'])
})

test('ts: fork 报告 node 子脚本', async (t) => { if (!typescriptReady) return t.skip(typescriptSkipReason);
  const { env, facts } = makeEnv()
  await analyzer.analyze(unit('typescript', "import { fork } from 'node:child_process';\nfork('./cleanup.js');\n"), env)
  const kids = children(facts)
  assert.equal(kids.length, 1)
  assert.deepEqual(kids[0].input.source, { kind: 'argv', executable: 'node', args: ['./cleanup.js'] })
})

test('ts: 动态目标与枚举产生带已知范围的候选', async (t) => { if (!typescriptReady) return t.skip(typescriptSkipReason);
  const { env, facts } = makeEnv()
  await analyzer.analyze(unit('typescript', "import fs from 'node:fs';\nfs.rmSync(userInput);\nfor (const f of fs.readdirSync('C:/synthetic/work/logs')) {\n  fs.unlinkSync(f);\n}\n"), env)
  const cands = candidates(facts)
  assert.equal(operations(facts).length, 0)
  assert.equal(cands.length, 2)
  assert.deepEqual(cands[0].knownScope, undefined)
  assert.deepEqual(cands[1].knownScope, ['C:/synthetic/work/logs'])
})

test('ts: 带已验证常量的模板字面量是精确的', async (t) => { if (!typescriptReady) return t.skip(typescriptSkipReason);
  const { env, facts } = makeEnv()
  await analyzer.analyze(unit('typescript', "import { rmSync } from 'node:fs';\nconst base = 'C:/synthetic/work';\nrmSync(`${base}/build`);\n"), env)
  assert.deepEqual(operations(facts)[0].target, { kind: 'exact', paths: ['C:/synthetic/work/build'] })
})

test('ts: 未调用的 sink 函数是缺口；tools SDK 跳过', async (t) => { if (!typescriptReady) return t.skip(typescriptSkipReason);
  const { env, facts } = makeEnv()
  await analyzer.analyze(unit('typescript', "import { rmSync } from 'node:fs';\nfunction neverCalled() {\n  rmSync('C:/synthetic/work/x');\n}\ntools.run('rm -rf ./y');\n"), env)
  assert.equal(operations(facts).length, 0)
  assert.equal(children(facts).length, 0)
  assert.ok(gaps(facts).some(g => g.kind === 'unreached-sink-function'))
})

test('ts: 嵌套 sink 是可能的；move 报告 move-source', async (t) => { if (!typescriptReady) return t.skip(typescriptSkipReason);
  const { env, facts } = makeEnv()
  await analyzer.analyze(unit('typescript', "import { renameSync } from 'node:fs';\nif (flag) {\n  renameSync('C:/synthetic/work/a', 'C:/synthetic/work/b');\n}\n"), env)
  const ops = operations(facts)
  assert.equal(ops.length, 1)
  assert.equal(ops[0].action, 'move-source')
  assert.equal(ops[0].condition, 'possible')
  assert.match(ops[0].details, /C:\/synthetic\/work\/b/)
})

test('ts: 纯计算单元不报告删除事实', async (t) => { if (!typescriptReady) return t.skip(typescriptSkipReason);
  const { env, facts } = makeEnv()
  await analyzer.analyze(unit('typescript', 'const fib = (n) => (n < 2 ? n : fib(n - 1) + fib(n - 2));\nconsole.log(fib(10));\n'), env)
  assert.equal(operations(facts).length, 0)
  assert.equal(candidates(facts).length, 0)
  assert.equal(children(facts).length, 0)
  assert.equal(commands(facts).length, 0)
})

test('js: while 语句遍历其正文且不故障（回归）', async (t) => { if (!typescriptReady) return t.skip(typescriptSkipReason);
  const { env, facts } = makeEnv()
  await analyzer.analyze(unit('javascript', `
    const fs = require('node:fs');
    let done = false;
    while (!done) {
      fs.unlinkSync('C:/synthetic/work/tmp.txt');
      done = true;
    }
  `), env)
  const ops = operations(facts)
  assert.equal(ops.length, 1)
  assert.equal(ops[0].action, 'delete')
  assert.deepEqual(ops[0].target, { kind: 'exact', paths: ['C:/synthetic/work/tmp.txt'] })
  assert.equal(ops[0].condition, 'possible')
})

test('js: while/do/for 控制语句产生可达 sink，绝不故障', async (t) => { if (!typescriptReady) return t.skip(typescriptSkipReason);
  const { env, facts } = makeEnv()
  await analyzer.analyze(unit('javascript', `
    const fs = require('node:fs');
    let guard = 3;
    while (guard > 0) { fs.rmSync('C:/synthetic/work/w', { recursive: true }); guard--; }
    do { fs.rmSync('C:/synthetic/work/d'); } while (false);
    for (let i = 0; i < 2; i++) { fs.unlinkSync('C:/synthetic/work/f'); }
  `), env)
  const ops = operations(facts)
  assert.deepEqual(ops.map(({ action, target, recursive }) => [action, target.paths[0], recursive]), [
    ['delete', 'C:/synthetic/work/w', true],
    ['delete', 'C:/synthetic/work/d', false],
    ['delete', 'C:/synthetic/work/f', false],
  ])
})

// ---------------- require 直链与元素成员（F-20/21/23） ----------------

test('js: require 直链 fs.rmSync 是精确递归删除', async (t) => { if (!typescriptReady) return t.skip(typescriptSkipReason);
  const { env, facts } = makeEnv()
  await analyzer.analyze(unit('javascript', "require('fs').rmSync('C:/synthetic/work/build', { recursive: true });\n"), env)
  const ops = operations(facts)
  assert.equal(ops.length, 1)
  assert.equal(ops[0].action, 'delete')
  assert.deepEqual(ops[0].target, { kind: 'exact', paths: ['C:/synthetic/work/build'] })
  assert.equal(ops[0].recursive, true)
  assert.equal(ops[0].condition, 'certain')
})

test('js: require 直链 fs/promises rm 与 fs-extra remove 到达其 sink', async (t) => { if (!typescriptReady) return t.skip(typescriptSkipReason);
  const { env, facts } = makeEnv()
  await analyzer.analyze(unit('javascript', "require('node:fs/promises').rm('C:/synthetic/work/a.txt');\nrequire('fs-extra').remove('C:/synthetic/work/cache');\n"), env)
  const ops = operations(facts)
  assert.deepEqual(ops.map(({ action, target, recursive }) => [action, target.paths[0], recursive]), [
    ['delete', 'C:/synthetic/work/a.txt', false],
    ['delete', 'C:/synthetic/work/cache', true],
  ])
})

test('js: require 直链 child_process execSync 报告 shell 子命令；动态命令为候选', async (t) => { if (!typescriptReady) return t.skip(typescriptSkipReason);
  const { env, facts } = makeEnv()
  await analyzer.analyze(unit('javascript', "require('child_process').execSync('rm -rf ./tmp/x');\nrequire('child_process').exec(cmdVar);\n"), env)
  const kids = children(facts)
  assert.equal(kids.length, 1)
  assert.equal(kids[0].input.source.text, 'rm -rf ./tmp/x')
  const cands = candidates(facts)
  assert.equal(cands.length, 1)
  assert.equal(cands[0].kind, 'dynamic-execution')
})

test('js: 字符串字面量元素成员 fs[\'rmSync\'] 被解析', async (t) => { if (!typescriptReady) return t.skip(typescriptSkipReason);
  const { env, facts } = makeEnv()
  await analyzer.analyze(unit('javascript', "require('fs')['rmSync']('C:/synthetic/work/a.txt', { recursive: true });\n"), env)
  const ops = operations(facts)
  assert.equal(ops.length, 1)
  assert.deepEqual(ops[0].target, { kind: 'exact', paths: ['C:/synthetic/work/a.txt'] })
  assert.equal(ops[0].recursive, true)
})

test('js: 已解析模块上的计算成员名是动态执行候选', async (t) => { if (!typescriptReady) return t.skip(typescriptSkipReason);
  const { env, facts } = makeEnv()
  await analyzer.analyze(unit('javascript', "const fs = require('fs');\nconst k = 'rmSync';\nfs[k]('C:/synthetic/work/x');\n"), env)
  assert.equal(operations(facts).length, 0)
  const cands = candidates(facts)
  assert.equal(cands.length, 1)
  assert.equal(cands[0].kind, 'dynamic-execution')
})

test('js: 对动态模块的 require 是候选，绝不静默跳过', async (t) => { if (!typescriptReady) return t.skip(typescriptSkipReason);
  const { env, facts } = makeEnv()
  await analyzer.analyze(unit('javascript', "require(m).rmSync('C:/synthetic/work/x');\n"), env)
  assert.equal(operations(facts).length, 0)
  const cands = candidates(facts)
  assert.equal(cands.length, 1)
  assert.equal(cands[0].kind, 'dynamic-execution')
})

test('js: 未建模模块链上的执行 sink 是动态执行候选', async (t) => { if (!typescriptReady) return t.skip(typescriptSkipReason);
  const { env, facts } = makeEnv()
  await analyzer.analyze(unit('javascript', "require('cp').exec(x);\n"), env)
  assert.equal(operations(facts).length, 0)
  const cands = candidates(facts)
  assert.equal(cands.length, 1)
  assert.equal(cands[0].kind, 'dynamic-execution')
})

test('js: 只读直链成员不产生删除操作', async (t) => { if (!typescriptReady) return t.skip(typescriptSkipReason);
  const { env, facts } = makeEnv()
  await analyzer.analyze(unit('javascript', "require('fs').statSync('C:/synthetic/work/a.txt');\nrequire('fs').readFileSync('C:/synthetic/work/b.txt');\n"), env)
  const ops = operations(facts)
  assert.deepEqual(ops.map(op => op.action), ['read-content'])
  assert.equal(candidates(facts).length, 0)
})

test('js: 字面量 require 调用不再报告 opaque-calls', async (t) => { if (!typescriptReady) return t.skip(typescriptSkipReason);
  const { env, facts } = makeEnv()
  await analyzer.analyze(unit('javascript', "const fs = require('fs');\nfs.rmSync('C:/synthetic/work/a.txt');\n"), env)
  assert.equal(operations(facts).length, 1)
  assert.equal(gaps(facts).length, 0)
})

test('js: 常规直链调用不产生候选', async (t) => { if (!typescriptReady) return t.skip(typescriptSkipReason);
  const { env, facts } = makeEnv()
  await analyzer.analyze(unit('javascript', "require('path').join('a', 'b');\nrequire('util').format('x');\n"), env)
  assert.equal(operations(facts).length, 0)
  assert.equal(candidates(facts).length, 0)
  assert.equal(children(facts).length, 0)
})

// ---------------- 契约层行为 ----------------

test('不支持的语言报告缺口且绝不抛出', async () => {
  const { env, facts } = makeEnv()
  await analyzer.analyze(unit('ruby', 'FileUtils.rm_rf("x")\n'), env)
  await analyzer.analyze(unit('bash', 'rm -rf ./x\n'), env)
  const gs = gaps(facts)
  assert.ok(gs.some(g => g.kind === 'no-provider'))
  assert.ok(gs.some(g => g.kind === 'no-program-provider'))
})

test('超限输入报告 input-limit', async () => {
  const { env, facts } = makeEnv({ limits: { timeoutMs: 5000, maxInputBytes: 64, maxOutputBytes: 8388608, maxSteps: 20000 } })
  await analyzer.analyze(unit('python', 'x = "' + 'a'.repeat(200) + '"\n'), env)
  if (!pythonReady) return assert.ok(gaps(facts).some(g => g.kind === 'no-python-runtime') || gaps(facts).some(g => g.kind === 'input-limit'))
  assert.ok(gaps(facts).some(g => g.kind === 'input-limit'))
})

test('预算耗尽报告部分事实加预算缺口', async (t) => { if (!typescriptReady) return t.skip(typescriptSkipReason);
  const { env, facts } = makeEnv({ limits: { timeoutMs: 5000, maxInputBytes: 1 << 20, maxOutputBytes: 8388608, maxSteps: 10 } })
  await analyzer.analyze(unit('typescript', "import { rmSync } from 'node:fs';\nrmSync('C:/a');\nrmSync('C:/b');\n"), env)
  assert.ok(gaps(facts).some(g => g.kind === 'budget-exhausted'))
})

test('已中止信号不报告任何内容', async () => {
  const controller = new AbortController()
  controller.abort()
  const { env, facts } = makeEnv({ signal: controller.signal })
  await analyzer.analyze(unit('python', "import os\nos.remove('C:/x')\n"), env)
  assert.equal(facts.length, 0)
})

test('步数通过 env.step 报告', async (t) => { if (!pythonReady) return t.skip(pythonSkipReason);
  const { env, facts, steps } = makeEnv()
  await analyzer.analyze(unit('python', 'x = 1\n'), env)
  assert.ok(steps() > 0)
})

test('dispose 是终结的：再次 analyze 抛出类型化错误', async () => {
  const disposed = createProgramAnalyzer({ pythonExecutable: explicitPython })
  await disposed.analyze(unit('python', 'x = 1\n'), makeEnv().env)
  disposed.dispose()
  disposed.dispose()
  await assert.rejects(() => disposed.analyze(unit('python', 'x = 1\n'), makeEnv().env), /disposed/)
})

test('畸形单元是调用方错误，而非静默缺口', async () => {
  const { env } = makeEnv()
  await assert.rejects(() => analyzer.analyze({ unitId: 'u', source: { kind: 'argv', executable: 'x' }, language: 'python' }, env), TypeError)
  await assert.rejects(() => analyzer.analyze(unit('python', 'x = 1\n'), undefined), TypeError)
})

function ops_or_empty(list) { return list.length }
