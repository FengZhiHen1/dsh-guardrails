// R-06（#8/#11）：git worktree remove 的真实隔离 fixture 端到端分档。
// 在临时目录内建真实仓库 + 链接 worktree，验证：干净可移除（count）、脏树拒绝、
// detached HEAD 拒绝、主 worktree 拒绝。仅只读探测，绝不对真实用户仓库执行破坏性操作。

import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { gitWorktreeRemoveDecision } from '../dist/src/adapter/git-evidence.js'
import { createGitEnvironment } from '../dist/src/adapter/evidence/git-runner.js'

function hasGit() {
  try {
    execFileSync('git', ['--version'], { stdio: 'ignore' })
    return true
  } catch {
    return false
  }
}
const git = (args, cwd) => execFileSync('git', args, { cwd, env: createGitEnvironment(), encoding: 'utf8' })
const nearDeadline = () => Date.now() + 30_000

test('git worktree remove 真实仓库分档：干净放行、脏树/分离 HEAD/主工作树拒绝（R-06）', async (t) => {
  if (!hasGit()) {
    t.skip('git 不可用，跳过真实仓库 fixture')
    return
  }
  const base = await fs.mkdtemp(path.join(os.tmpdir(), 'gr-wt-remove-'))
  t.after(() => fs.rm(base, { recursive: true, force: true }))
  const repo = path.join(base, 'repo')
  await fs.mkdir(repo)
  git(['init', '-q'], repo)
  git(['config', 'user.email', 'guardrails@example.invalid'], repo)
  git(['config', 'user.name', 'guardrails-fixture'], repo)
  git(['commit', '-q', '--allow-empty', '-m', 'init'], repo)

  // 1) 干净链接 worktree：可移除，返回计数。
  const wtClean = path.join(base, 'wt-clean')
  git(['worktree', 'add', '-q', '-b', 'feature-clean', wtClean], repo)
  const clean = await gitWorktreeRemoveDecision({ cwd: repo, path: wtClean, deadlineAt: nearDeadline() })
  assert.equal(clean.kind, 'count', '干净 worktree 应返回 count')

  // 2) 脏 worktree（未跟踪文件）：拒绝。
  await fs.writeFile(path.join(wtClean, 'untracked.txt'), 'x')
  const dirty = await gitWorktreeRemoveDecision({ cwd: repo, path: wtClean, deadlineAt: nearDeadline() })
  assert.equal(dirty.kind, 'deny')
  assert.equal(dirty.reason, 'untracked-or-modified')

  // 3) detached HEAD：拒绝。
  const wtDetached = path.join(base, 'wt-detached')
  git(['worktree', 'add', '-q', '-b', 'feature-detached', wtDetached], repo)
  git(['checkout', '-q', '--detach'], wtDetached)
  const detached = await gitWorktreeRemoveDecision({ cwd: repo, path: wtDetached, deadlineAt: nearDeadline() })
  assert.equal(detached.kind, 'deny')
  assert.equal(detached.reason, 'detached-head')

  // 4) 主 worktree（命令所在仓库本身）：拒绝。
  const mainTree = await gitWorktreeRemoveDecision({ cwd: repo, path: repo, deadlineAt: nearDeadline() })
  assert.equal(mainTree.kind, 'deny')
  assert.equal(mainTree.reason, 'main-worktree')
})
