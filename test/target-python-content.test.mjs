// Python 内容访问事实（read-content / write-content）的作用域测试，
// 这些事实由 python-ast-helper.py 产出。仅使用合成内联源码；分析器
// 绝不执行源码，且这些测试不创建任何文件。本文件与
// target-program.test.mjs 相互独立，互不重叠。
import test from 'node:test'
import assert from 'node:assert/strict'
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

const operations = facts => facts.filter(f => f.t === 'operation')
const candidates = facts => facts.filter(f => f.t === 'candidate')
const gaps = facts => facts.filter(f => f.t === 'gap')

const analyzer = createProgramAnalyzer({ pythonExecutable: explicitPython })
test.after(() => analyzer.dispose())

let pythonReady = false
let pythonSkipReason = 'python runtime unavailable'
test.before(async () => {
  const { env, facts } = makeEnv()
  await analyzer.analyze(unit('python', 'x = 1\n'), env)
  pythonReady = !gaps(facts).some(g => g.kind === 'no-python-runtime')
})

const pyTest = (name, fn) => test(name, async (t) => { if (!pythonReady) return t.skip(pythonSkipReason); await fn(t) })

pyTest('builtins.open 用默认模式报告 read-content，带字面量路径', async () => {
  const { env, facts } = makeEnv()
  await analyzer.analyze(unit('python', "open('C:/synthetic/work/config.txt')\n"), env)
  const ops = operations(facts)
  assert.equal(ops.length, 1)
  assert.equal(ops[0].action, 'read-content')
  assert.deepEqual(ops[0].target, { kind: 'exact', paths: ['C:/synthetic/work/config.txt'] })
  assert.equal(ops[0].details, 'mode: r')
  assert.equal(ops[0].condition, 'certain')
})

pyTest('显式 r/rb 保持 read-content', async () => {
  const { env, facts } = makeEnv()
  await analyzer.analyze(unit('python', "open('C:/synthetic/work/a.bin', 'rb')\nopen('C:/synthetic/work/b.txt', mode='rt')\n"), env)
  const ops = operations(facts)
  assert.equal(ops.length, 2)
  assert.ok(ops.every(op => op.action === 'read-content'))
  assert.equal(ops[0].details, 'mode: rb')
  assert.equal(ops[1].details, 'mode: rt')
})

pyTest('w/a/x/+ 报告 write-content，并保留字面模式', async () => {
  const { env, facts } = makeEnv()
  await analyzer.analyze(unit('python', "open('C:/synthetic/work/a.txt', 'w')\nopen('C:/synthetic/work/b.log', 'ab')\nopen('C:/synthetic/work/c.tmp', 'x')\nopen('C:/synthetic/work/d.txt', 'r+')\n"), env)
  const ops = operations(facts)
  assert.equal(ops.length, 4)
  assert.ok(ops.every(op => op.action === 'write-content'))
  assert.deepEqual(ops.map(op => op.details), ['mode: w', 'mode: ab', 'mode: x', 'mode: r+'])
})

pyTest('关键字 mode 与拼接后的字面目标均被保留', async () => {
  const { env, facts } = makeEnv()
  await analyzer.analyze(unit('python', "base = 'C:/synthetic/work'\nopen(base + '/state.json', mode='w+b')\n"), env)
  const ops = operations(facts)
  assert.equal(ops.length, 1)
  assert.equal(ops[0].action, 'write-content')
  assert.deepEqual(ops[0].target, { kind: 'exact', paths: ['C:/synthetic/work/state.json'] })
  assert.equal(ops[0].details, 'mode: w+b')
})

pyTest('io.open 与被导入的别名都能产出内容事实', async () => {
  const { env, facts } = makeEnv()
  await analyzer.analyze(unit('python', "import io\nio.open('C:/synthetic/work/a.txt', 'a')\nfrom io import open as iopen\niopen('C:/synthetic/work/b.txt')\n"), env)
  const ops = operations(facts)
  assert.equal(ops.length, 2)
  assert.equal(ops[0].action, 'write-content')
  assert.equal(ops[1].action, 'read-content')
})

pyTest('非字面模式报告有界缺口，且不声明操作', async () => {
  const { env, facts } = makeEnv()
  await analyzer.analyze(unit('python', "open('C:/synthetic/work/a.txt', mode_flag)\n"), env)
  assert.equal(operations(facts).length, 0)
  assert.ok(gaps(facts).some(g => g.kind === 'content-mode-unknown'))
})

pyTest('非法模式字符报告有界缺口，且不声明操作', async () => {
  const { env, facts } = makeEnv()
  await analyzer.analyze(unit('python', "open('C:/synthetic/work/a.txt', 'zz')\n"), env)
  assert.equal(operations(facts).length, 0)
  assert.ok(gaps(facts).some(g => g.kind === 'content-mode-unknown'))
})

pyTest('动态目标报告有界缺口，且不声明操作', async () => {
  const { env, facts } = makeEnv()
  await analyzer.analyze(unit('python', "open(user_supplied)\n"), env)
  assert.equal(operations(facts).length, 0)
  assert.ok(gaps(facts).some(g => g.kind === 'content-target-unknown'))
})

pyTest('嵌套 open 为 possible 而非 certain', async () => {
  const { env, facts } = makeEnv()
  await analyzer.analyze(unit('python', "if flag:\n    open('C:/synthetic/work/a.txt', 'w')\n"), env)
  assert.equal(operations(facts)[0].condition, 'possible')
})

pyTest('Path.read_text/read_bytes 报告 read-content；write_text/write_bytes 报告 write-content', async () => {
  const { env, facts } = makeEnv()
  await analyzer.analyze(unit('python', "from pathlib import Path\nPath('C:/synthetic/work/a.txt').read_text()\nPath('C:/synthetic/work/a.bin').read_bytes()\nPath('C:/synthetic/work/b.txt').write_text('fixture')\nPath('C:/synthetic/work/b.bin').write_bytes(b'x')\n"), env)
  const ops = operations(facts)
  assert.equal(ops.length, 4)
  assert.deepEqual(ops.map(op => op.action), ['read-content', 'read-content', 'write-content', 'write-content'])
  assert.deepEqual(ops[0].target, { kind: 'exact', paths: ['C:/synthetic/work/a.txt'] })
  assert.match(ops[3].details, /write_bytes/)
})

pyTest('Path.open 遵循模式默认值与字面量', async () => {
  const { env, facts } = makeEnv()
  await analyzer.analyze(unit('python', "from pathlib import Path\nPath('C:/synthetic/work/a.txt').open()\nPath('C:/synthetic/work/b.txt').open('w')\nPath('C:/synthetic/work/c.txt').open(mode='a')\n"), env)
  const ops = operations(facts)
  assert.equal(ops.length, 3)
  assert.deepEqual(ops.map(op => op.action), ['read-content', 'write-content', 'write-content'])
  assert.equal(ops[0].details, 'mode: r (open)')
  assert.equal(ops[2].details, 'mode: a (open)')
})

pyTest('由已核实常量得到的 Path 值接收者被保留', async () => {
  const { env, facts } = makeEnv()
  await analyzer.analyze(unit('python', "from pathlib import Path\ntarget = Path('C:/synthetic/work/state.json')\ntarget.write_text('fixture')\n"), env)
  const ops = operations(facts)
  assert.equal(ops.length, 1)
  assert.deepEqual(ops[0].target, { kind: 'exact', paths: ['C:/synthetic/work/state.json'] })
})

pyTest('未核实的 Path 接收者报告有界缺口，且不声明操作', async () => {
  const { env, facts } = makeEnv()
  await analyzer.analyze(unit('python', "from pathlib import Path\nPath(user_supplied).read_text()\n"), env)
  assert.equal(operations(facts).length, 0)
  assert.ok(gaps(facts).some(g => g.kind === 'content-target-unknown'))
})

pyTest('支持 file= 与 mode= 命名参数', async () => {
  const { env, facts } = makeEnv()
  await analyzer.analyze(unit('python', "open(file='C:/synthetic/work/a.txt', mode='w')\n"), env)
  const ops = operations(facts)
  assert.equal(ops.length, 1)
  assert.equal(ops[0].action, 'write-content')
  assert.deepEqual(ops[0].target, { kind: 'exact', paths: ['C:/synthetic/work/a.txt'] })
  assert.equal(ops[0].details, 'mode: w')
})

pyTest('被遮蔽的 open 绑定是不透明的，不是内建', async () => {
  const { env, facts } = makeEnv()
  await analyzer.analyze(unit('python', "def open(path):\n    return path\nopen('C:/synthetic/work/a.txt')\n"), env)
  assert.equal(operations(facts).length, 0)
  assert.equal(candidates(facts).length, 0)
})

pyTest('被重新赋值的 open 名称是不透明的，不是内建', async () => {
  const { env, facts } = makeEnv()
  await analyzer.analyze(unit('python', "import os\nopen = os.fdopen\nopen('C:/synthetic/work/a.txt')\n"), env)
  assert.equal(operations(facts).length, 0)
})

pyTest('内容事实不干扰同一单元内的 delete-sink 分析', async () => {
  const { env, facts } = makeEnv()
  await analyzer.analyze(unit('python', "import os\nopen('C:/synthetic/work/a.txt')\nos.remove('C:/synthetic/work/b.txt')\n"), env)
  const ops = operations(facts)
  assert.equal(ops.length, 2)
  assert.deepEqual(ops.map(op => op.action), ['read-content', 'delete'])
})

test('纯计算型 python 仍报告无内容事实', async (t) => {
  if (!pythonReady) return t.skip(pythonSkipReason)
  const { env, facts } = makeEnv()
  await analyzer.analyze(unit('python', 'value = 40 + 2\n'), env)
  assert.equal(operations(facts).length, 0)
  assert.equal(gaps(facts).length, 0)
})
