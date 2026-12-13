// 共享 Git 只读探测基础设施（git-runner）的确定性单元测试。

import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { checkoutRefState, createGitEnvironment, gitTimeoutRemaining, runGitCli, runGitProbe } from '../dist/src/adapter/evidence/git-runner.js'

test('createGitEnvironment 净化继承的 GIT_* 并设置只读约束', () => {
  const prev = process.env.GIT_DIR
  process.env.GIT_DIR = '/should-be-stripped'
  try {
    const env = createGitEnvironment()
    assert.equal(env.GIT_DIR, undefined, 'GIT_DIR 必须被移除')
    assert.equal(env.GIT_OPTIONAL_LOCKS, '0')
    assert.equal(env.GIT_TERMINAL_PROMPT, '0')
    assert.equal(env.GIT_NO_LAZY_FETCH, '1')
    assert.equal(env.GIT_ATTR_NOSYSTEM, '1')
    assert.equal(env.GIT_LITERAL_PATHSPECS, undefined, '默认不设字面 pathspec')
    assert.equal(createGitEnvironment({ literalPathspec: true }).GIT_LITERAL_PATHSPECS, '1')
  } finally {
    if (prev === undefined) delete process.env.GIT_DIR
    else process.env.GIT_DIR = prev
  }
})

test('gitTimeoutRemaining 有界、裁剪与过期语义', () => {
  // 无有效 deadline：直接用上限。
  assert.equal(gitTimeoutRemaining(undefined, 10_000), 10_000)
  // 剩余时间有界为正数且不超过剩余与上限。
  const bounded = gitTimeoutRemaining(Date.now() + 5_000, 10_000)
  assert.ok(bounded > 0 && bounded <= 5_000, `应为有界正数，实际 ${bounded}`)
  // 过期：默认下限 1ms；zeroWhenExpired 时归零。
  assert.equal(gitTimeoutRemaining(Date.now() - 1_000, 10_000), 1)
  assert.equal(gitTimeoutRemaining(Date.now() - 1_000, 10_000, { zeroWhenExpired: true }), 0)
  // 上限裁剪：远未来不超过上限。
  assert.equal(gitTimeoutRemaining(Date.now() + 10_000_000, 2_000), 2_000)
})

/** 本机是否有可用的 git（CI 通常有；缺失时跳过真实仓库用例）。 */
function hasGit() {
  try {
    execFileSync('git', ['--version'], { stdio: 'ignore' })
    return true
  } catch {
    return false
  }
}

test('runGitCli 在临时仓库执行真实只读 git 并归一化 stdout', async (t) => {
  if (!hasGit()) {
    t.skip('git 不可用，跳过真实仓库子进程用例')
    return
  }
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'gr-git-runner-'))
  t.after(() => fs.rm(dir, { recursive: true, force: true }))
  execFileSync('git', ['init', '-q'], { cwd: dir })
  // 只读 rev-parse：确认在工作树内且返回归一化字符串 stdout。
  const out = await runGitCli(['-C', dir, 'rev-parse', '--is-inside-work-tree'], {
    timeout: 10_000,
    env: createGitEnvironment(),
  })
  assert.equal(out.trim(), 'true')
  // 失败退出码以异常抛出，交由各探测映射（绝不把失败读成空结果）。
  await assert.rejects(
    runGitCli(['-C', dir, 'rev-parse', '--verify', 'refs/heads/does-not-exist'], {
      timeout: 10_000,
      env: createGitEnvironment(),
    }),
    '不存在的 ref 应抛错而非返回空',
  )
})

test('checkoutRefState 经注入 run 判定 ref/not-ref/unknown/超时', async () => {
  const base = { cwd: '/r', name: 'main', deadlineAt: Date.now() + 10_000 }
  // 有输出 -> ref；空/空白输出 -> not-ref。
  assert.deepEqual(await checkoutRefState({ ...base, run: async () => ({ stdout: 'abc\n' }) }), { state: 'ref' })
  assert.deepEqual(await checkoutRefState({ ...base, run: async () => ({ stdout: '' }) }), { state: 'not-ref' })
  assert.deepEqual(await checkoutRefState({ ...base, run: async () => ({ stdout: '  \n' }) }), { state: 'not-ref' })
  // 退出 1 -> 已证实的非 ref；其他退出码 -> unknown（失败关闭）。
  const code1 = Object.assign(new Error('x'), { code: 1 })
  assert.deepEqual(
    await checkoutRefState({
      ...base,
      run: async () => {
        throw code1
      },
    }),
    { state: 'not-ref' },
  )
  const code128 = Object.assign(new Error('x'), { code: 128 })
  assert.deepEqual(
    await checkoutRefState({
      ...base,
      run: async () => {
        throw code128
      },
    }),
    { state: 'unknown', reason: 'rev-parse exit 128' },
  )
  // 截止已过期：直接 unknown(deadline)，且不调用 run。
  let called = false
  assert.deepEqual(
    await checkoutRefState({
      cwd: '/r',
      name: 'main',
      deadlineAt: Date.now() - 1_000,
      run: async () => {
        called = true
        return { stdout: 'x' }
      },
    }),
    { state: 'unknown', reason: 'deadline' },
  )
  assert.equal(called, false)
})

// --- runGitProbe：统一有界执行与可注入 runner 契约 -------------------

const PROBE_OPTS = { timeoutCapMs: 10_000, maxBuffer: 1 << 20, env: createGitEnvironment() }

test('runGitProbe：注入 run 提供字符串 stdout 才算成功', async () => {
  const ok = await runGitProbe(['x'], {
    ...PROBE_OPTS,
    run: async () => ({ stdout: 'hello\n' }),
  })
  assert.deepEqual(ok, { ok: true, stdout: 'hello\n' })
})

test('runGitProbe：非字符串/缺失 stdout 归为失败，绝不转换成有效空结果', async () => {
  // 数字、对象、undefined 等异常输出都必须是失败（ok:false），不得冒充“已证明的空结果”。
  for (const stdout of [42, {}, undefined, null, ['a'], true]) {
    const result = await runGitProbe(['x'], { ...PROBE_OPTS, run: async () => ({ stdout }) })
    assert.deepEqual(result, { ok: false, code: null, deadline: false }, `stdout=${JSON.stringify(stdout)} 必须失败`)
  }
  // 注入 run 解析出未带 stdout 的普通对象也必须是失败。
  const missing = await runGitProbe(['x'], { ...PROBE_OPTS, run: async () => ({}) })
  assert.deepEqual(missing, { ok: false, code: null, deadline: false })
})

test('runGitProbe 按 UTF-8 字节数判断注入结果是否超过缓冲上限', async () => {
  const run = async () => ({ stdout: '中' })
  const below = await runGitProbe(['x'], { ...PROBE_OPTS, maxBuffer: 2, run })
  assert.deepEqual(below, { ok: false, code: null, deadline: false })
  const exact = await runGitProbe(['x'], { ...PROBE_OPTS, maxBuffer: 3, run })
  assert.deepEqual(exact, { ok: true, stdout: '中' })
})

test('runGitProbe：注入 run 收到与真实路径相同的 options（timeout/signal/maxBuffer/env）', async () => {
  const controller = new AbortController()
  const env = createGitEnvironment()
  let seen
  await runGitProbe(['x'], {
    ...PROBE_OPTS,
    deadlineAt: Date.now() + 30_000,
    signal: controller.signal,
    maxBuffer: 4096,
    env,
    run: async (_argv, options) => {
      seen = options
      return { stdout: 'ok' }
    },
  })
  assert.ok(seen, 'run 必须被调用')
  assert.equal(typeof seen.timeout, 'number')
  assert.ok(seen.timeout > 0 && seen.timeout <= 10_000)
  assert.equal(seen.signal, controller.signal, 'signal 必须透传给注入 run')
  assert.equal(seen.maxBuffer, 4096, 'maxBuffer 必须透传给注入 run')
  assert.equal(seen.env, env, 'env 必须透传给注入 run')
})

test('runGitProbe：注入 run 在收到 signal 后 abort，即使解析成功也按取消抛出', async () => {
  const controller = new AbortController()
  const reason = new Error('cancel-after-success')
  await assert.rejects(
    runGitProbe(['x'], {
      ...PROBE_OPTS,
      signal: controller.signal,
      run: async () => {
        controller.abort(reason)
        // 已经取消却仍“成功”返回——绝不能当作成功采纳。
        return { stdout: 'should-not-be-used' }
      },
    }),
    (error) => error === reason,
  )
})

test('runGitProbe：注入 run 抛异常→失败并带数字 code（非数字 code 归一为 null）', async () => {
  const numCode = await runGitProbe(['x'], {
    ...PROBE_OPTS,
    run: async () => {
      throw Object.assign(new Error('boom'), { code: 128 })
    },
  })
  assert.deepEqual(numCode, { ok: false, code: 128, deadline: false })
  // 字符串 code（如 ETIMEDOUT）不当作数字退出码，保持 null 而非伪造。
  const strCode = await runGitProbe(['x'], {
    ...PROBE_OPTS,
    run: async () => {
      throw Object.assign(new Error('timeout'), { code: 'ETIMEDOUT' })
    },
  })
  assert.deepEqual(strCode, { ok: false, code: null, deadline: false })
  const noErrorObject = await runGitProbe(['x'], { ...PROBE_OPTS, run: () => Promise.reject(null) })
  assert.deepEqual(noErrorObject, { ok: false, code: null, deadline: false })
})

test('runGitProbe：短预算下注入 run 收到被裁剪的有界 timeout', async () => {
  let seen
  await runGitProbe(['x'], {
    ...PROBE_OPTS,
    deadlineAt: Date.now() + 300, // 远小于 10s 上限
    run: async (_argv, options) => {
      seen = options
      return { stdout: 'ok' }
    },
  })
  assert.ok(seen, 'run 必须被调用')
  assert.ok(seen.timeout > 0 && seen.timeout <= 300, `timeout 必须被裁剪到剩余预算内，实际 ${seen.timeout}`)
})

test('runGitProbe 丢弃恰在计划截止时才返回的输出', async (t) => {
  let now = 1_000
  t.mock.method(Date, 'now', () => now)
  const result = await runGitProbe(['x'], {
    ...PROBE_OPTS,
    deadlineAt: 1_100,
    run: async () => {
      now = 1_100
      return { stdout: 'late' }
    },
  })
  assert.deepEqual(result, { ok: false, code: null, deadline: true })
})

test('runGitProbe：已过期截止时间不启动 run，直接返回 deadline', async () => {
  let called = false
  const result = await runGitProbe(['x'], {
    ...PROBE_OPTS,
    deadlineAt: Date.now() - 1_000,
    run: async () => {
      called = true
      return { stdout: 'x' }
    },
  })
  assert.deepEqual(result, { ok: false, code: null, deadline: true })
  assert.equal(called, false)
})

test('runGitProbe：取消前已 abort 不启动 run，重新抛出 signal.reason', async () => {
  const controller = new AbortController()
  const reason = new Error('cancel-before')
  controller.abort(reason)
  let called = false
  await assert.rejects(
    runGitProbe(['x'], {
      ...PROBE_OPTS,
      signal: controller.signal,
      run: async () => {
        called = true
        return { stdout: 'x' }
      },
    }),
    (error) => error === reason,
  )
  assert.equal(called, false)
})

test('runGitProbe：中途取消（run 期间 abort 后抛出）重新抛出 signal.reason，而非当作失败码', async () => {
  const controller = new AbortController()
  const reason = new Error('cancel-mid')
  const result = runGitProbe(['x'], {
    ...PROBE_OPTS,
    signal: controller.signal,
    run: async () => {
      // 模拟 git 因收到终止信号而拒绝：此时 signal 已 abort。
      controller.abort(reason)
      throw Object.assign(new Error('killed'), { code: 143 })
    },
  })
  await assert.rejects(result, (error) => error === reason)
})

test('runGitProbe：真实路径输出上限触发失败（maxBuffer），绝不读成空结果', async (t) => {
  if (!hasGit()) {
    t.skip('git 不可用，跳过真实子进程用例')
    return
  }
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'gr-git-cap-'))
  t.after(() => fs.rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }))
  execFileSync('git', ['init', '-q'], { cwd: dir })
  execFileSync('git', ['-c', 'user.email=t@e.invalid', '-c', 'user.name=t', 'commit', '-q', '--allow-empty', '-m', 'init'], {
    cwd: dir,
  })
  // 用极小的 maxBuffer 强制超出（单条提交哈希输出远超 8 字节），断言以失败返回而非静默空 stdout。
  const result = await runGitProbe(['-C', dir, 'log', '--format=%H'], {
    timeoutCapMs: 10_000,
    maxBuffer: 8,
    env: createGitEnvironment(),
  })
  assert.equal(result.ok, false, '超出输出上限必须失败关闭')
  assert.equal(result.deadline, false)
})

test('createGitEnvironment：Windows GIT_ 大小写不敏感剥离，POSIX 仅精确匹配', () => {
  const prevLower = process.env.git_dir
  const prevMixed = process.env.Git_Dir
  process.env.git_dir = '/leak-lower'
  process.env.Git_Dir = '/leak-mixed'
  try {
    const env = createGitEnvironment()
    if (process.platform === 'win32') {
      // Windows 上 Git 大小写不敏感地读取环境变量：任何大小写变体都必须被剥离。
      const survivors = Object.keys(env).filter((key) => key.toLowerCase() === 'git_dir')
      assert.deepEqual(survivors, [], `Windows 上 git_dir 变体必须全部剥离，实际残留 ${survivors}`)
    } else {
      // POSIX 环境变量大小写敏感：Git 只认精确的 GIT_DIR，大小写变体不构成改写风险。
      assert.equal(env.GIT_DIR, undefined)
    }
  } finally {
    if (prevLower === undefined) delete process.env.git_dir
    else process.env.git_dir = prevLower
    if (prevMixed === undefined) delete process.env.Git_Dir
    else process.env.Git_Dir = prevMixed
  }
})
