// #12：共享 Git 只读探测基础设施（git-runner）的确定性单元测试。

import assert from 'node:assert/strict'
import test from 'node:test'
import { createGitEnvironment, gitTimeoutRemaining } from '../dist/src/adapter/evidence/git-runner.js'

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
