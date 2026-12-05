// #12：共享 Git 只读探测基础设施（git-runner）的确定性单元测试。

import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { checkoutRefState, createGitEnvironment, gitTimeoutRemaining, runGitCli } from '../dist/src/adapter/evidence/git-runner.js'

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

test('runGitCli 在临时仓库执行真实只读 git 并归一化 stdout（#12）', async (t) => {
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

test('checkoutRefState 经注入 run 判定 ref/not-ref/unknown/超时（#12）', async () => {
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
