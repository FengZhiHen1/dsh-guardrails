// git-evidence 测试。每个用例都会在
// 操作系统临时目录（os.tmpdir()）下用本地用户配置构建一个真实的临时 git 仓库，随后用 t.after 删除。
// 不触碰任何项目源码，无网络，无 push/merge。唯一的外部程序是
// 只读的 `git`（试运行探测）。超时/不可解析的路径注入伪造的 `run`。
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import path from 'node:path'
import os from 'node:os'
import { execFileSync } from 'node:child_process'
import { gitWorktreeRemoveDecision } from '../dist/src/adapter/git-evidence.js'

const FIXTURE_BASE = os.tmpdir()

async function fixture(t, label) {
  await fs.mkdir(FIXTURE_BASE, { recursive: true })
  const root = await fs.mkdtemp(path.join(FIXTURE_BASE, `git-ev-${label}-`))
  t.after(async () => {
    await fs.rm(root, { recursive: true, force: true, maxRetries: 3 })
  })
  return root
}

function git(cwd, args) {
  return execFileSync('git', ['-C', cwd, '-c', 'user.email=t@example.com', '-c', 'user.name=t', ...args], {
    stdio: 'ignore',
  })
}

function gitOut(cwd, args) {
  return execFileSync('git', ['-C', cwd, '-c', 'user.email=t@example.com', '-c', 'user.name=t', ...args], {
    encoding: 'utf8',
  })
}

async function write(root, relative, content = 'x\n') {
  const target = path.join(root, ...relative.split('/'))
  await fs.mkdir(path.dirname(target), { recursive: true })
  await fs.writeFile(target, content)
  return target
}

/** Create a repository with one commit and a .gitignore. */
async function repo(t, label, gitignoreLines = []) {
  const root = await fixture(t, label)
  git(root, ['init', '-q'])
  git(root, ['config', 'user.email', 't@example.com'])
  git(root, ['config', 'user.name', 't'])
  if (gitignoreLines.length > 0) {
    await write(root, '.gitignore', gitignoreLines.join('\n') + '\n')
  }
  await write(root, 'tracked.txt', 'original\n')
  git(root, ['add', '-A'])
  git(root, ['commit', '-q', '-m', 'init'])
  return root
}

/** Main repository plus one linked worktree. Returns { main, worktree }. */
async function worktreeFixture(t, label, gitignoreLines = ['*.env', 'node_modules/', 'dist/']) {
  const main = await repo(t, label, gitignoreLines)
  const worktree = path.join(path.dirname(main), `${path.basename(main)}-wt`)
  t.after(async () => {
    await fs.rm(worktree, { recursive: true, force: true, maxRetries: 3 })
  })
  git(main, ['worktree', 'add', '-q', worktree, '-b', `wt-${path.basename(main)}`])
  return { main, worktree }
}

// --- worktree remove -------------------------------------------------------

test('worktree remove: 干净的链接 worktree 放行，计数为 0', async (t) => {
  const { main, worktree } = await worktreeFixture(t, 'wt-clean')
  const result = await gitWorktreeRemoveDecision({ cwd: main, path: worktree })
  assert.equal(result.kind, 'count', JSON.stringify(result))
  assert.equal(result.count, 0)
})

test('worktree remove: 任何未跟踪文件都拒绝（零容忍）', async (t) => {
  const { main, worktree } = await worktreeFixture(t, 'wt-untracked')
  await write(worktree, 'surprise.txt')
  const result = await gitWorktreeRemoveDecision({ cwd: main, path: worktree })
  assert.equal(result.kind, 'deny', JSON.stringify(result))
  assert.equal(result.reason, 'untracked-or-modified')
})

test('worktree remove: 已暂存或未暂存的修改都拒绝（零容忍）', async (t) => {
  const { main, worktree } = await worktreeFixture(t, 'wt-modified')
  await write(worktree, 'tracked.txt', 'locally modified\n')
  const unstaged = await gitWorktreeRemoveDecision({ cwd: main, path: worktree })
  assert.equal(unstaged.kind, 'deny', JSON.stringify(unstaged))
  assert.equal(unstaged.reason, 'untracked-or-modified')

  git(worktree, ['add', 'tracked.txt'])
  const staged = await gitWorktreeRemoveDecision({ cwd: main, path: worktree })
  assert.equal(staged.kind, 'deny', JSON.stringify(staged))
  assert.equal(staged.reason, 'untracked-or-modified')
})

test('worktree remove: 分离 HEAD 拒绝', async (t) => {
  const { main, worktree } = await worktreeFixture(t, 'wt-detached')
  git(worktree, ['checkout', '-q', '--detach'])
  const result = await gitWorktreeRemoveDecision({ cwd: main, path: worktree })
  assert.equal(result.kind, 'deny', JSON.stringify(result))
  assert.equal(result.reason, 'detached-head')
})

test('worktree remove: 21 个不可重建的已忽略文件拒绝，20 个放行', async (t) => {
  const over = await worktreeFixture(t, 'wt-ignored-21')
  for (let i = 1; i <= 21; i += 1) await write(over.worktree, `secret-${String(i).padStart(2, '0')}.env`)
  const denied = await gitWorktreeRemoveDecision({ cwd: over.main, path: over.worktree })
  assert.equal(denied.kind, 'deny', JSON.stringify(denied))
  assert.equal(denied.reason, 'ignored-over-limit')
  assert.equal(denied.count, 21)

  const within = await worktreeFixture(t, 'wt-ignored-20')
  for (let i = 1; i <= 20; i += 1) await write(within.worktree, `secret-${String(i).padStart(2, '0')}.env`)
  const allowed = await gitWorktreeRemoveDecision({ cwd: within.main, path: within.worktree })
  assert.equal(allowed.kind, 'count', JSON.stringify(allowed))
  assert.equal(allowed.count, 20)
})

test('worktree remove: 可重建的已忽略条目不计入，但未忽略的仍拒绝', async (t) => {
  // 零容忍规则优先：未被忽略的可重建目录
  // 仍属未跟踪条目，仍会拒绝。
  const loose = await worktreeFixture(t, 'wt-rebuildable-loose')
  await write(loose.worktree, '__pycache__/mod.cpython-312.pyc', 'bytecode')
  const looseDecision = await gitWorktreeRemoveDecision({ cwd: loose.main, path: loose.worktree })
  assert.equal(looseDecision.kind, 'deny', JSON.stringify(looseDecision))
  assert.equal(looseDecision.reason, 'untracked-or-modified')

  // 当它们确实被忽略时，可重建的构建产物/缓存会从计数中跳过。
  const { main, worktree } = await worktreeFixture(t, 'wt-rebuildable', [
    '*.env', 'node_modules/', 'dist/', '__pycache__/', '*.pyc',
  ])
  await write(worktree, 'node_modules/pkg/index.js')
  await write(worktree, 'dist/app.js')
  await write(worktree, '__pycache__/mod.cpython-312.pyc', 'bytecode')
  const result = await gitWorktreeRemoveDecision({ cwd: main, path: worktree })
  assert.equal(result.kind, 'count', JSON.stringify(result))
  assert.equal(result.count, 0)
})

test('worktree remove: 主/当前 worktree 拒绝', async (t) => {
  const { main, worktree } = await worktreeFixture(t, 'wt-main')
  // 移除主 worktree。
  const primary = await gitWorktreeRemoveDecision({ cwd: main, path: main })
  assert.equal(primary.kind, 'deny', JSON.stringify(primary))
  assert.equal(primary.reason, 'main-worktree')

  // 移除命令运行所在的 worktree。
  const own = await gitWorktreeRemoveDecision({ cwd: worktree, path: worktree })
  assert.equal(own.kind, 'deny', JSON.stringify(own))
  assert.equal(own.reason, 'main-worktree')
})

test('worktree remove: 锁定 worktree 拒绝', async (t) => {
  const { main, worktree } = await worktreeFixture(t, 'wt-locked')
  git(main, ['worktree', 'lock', worktree])
  const result = await gitWorktreeRemoveDecision({ cwd: main, path: worktree })
  assert.equal(result.kind, 'deny', JSON.stringify(result))
  assert.equal(result.reason, 'locked')
})

test('worktree remove: 未注册或缺失的路径为未知', async (t) => {
  const { main } = await worktreeFixture(t, 'wt-missing')
  const absent = await gitWorktreeRemoveDecision({ cwd: main, path: path.join(path.dirname(main), 'never-created') })
  assert.equal(absent.kind, 'unknown', JSON.stringify(absent))

  const empty = await gitWorktreeRemoveDecision({ cwd: main, path: '' })
  assert.equal(empty.kind, 'unknown', JSON.stringify(empty))
})

test('worktree remove: 任何 git 失败或超时都为未知', async (t) => {
  const { main, worktree } = await worktreeFixture(t, 'wt-timeout')
  const timeout = await gitWorktreeRemoveDecision({
    cwd: main,
    path: worktree,
    run: async () => { throw Object.assign(new Error('timeout'), { code: 'ETIMEDOUT' }) },
  })
  assert.equal(timeout.kind, 'unknown', JSON.stringify(timeout))

  const expired = await gitWorktreeRemoveDecision({ cwd: main, path: worktree, deadlineAt: Date.now() - 1000 })
  assert.equal(expired.kind, 'unknown', JSON.stringify(expired))
  assert.equal(expired.reason, 'deadline')
})

test('worktree remove: 不可解析的 worktree 列表为未知', async (t) => {
  const { main, worktree } = await worktreeFixture(t, 'wt-garbage')
  const result = await gitWorktreeRemoveDecision({
    cwd: main,
    path: worktree,
    run: async () => ({ stdout: 'not a porcelain listing\n' }),
  })
  assert.equal(result.kind, 'unknown', JSON.stringify(result))
})

test('worktree remove: 取消信号被尊重（前中止不启动 git，中途 abort 重新抛出）', async (t) => {
  const { main, worktree } = await worktreeFixture(t, 'wt-cancel')
  // 前中止：直接以 signal.reason 拒绝，绝不启动注入的 run。
  const pre = new AbortController()
  const reason = new Error('cancel-before-probe')
  pre.abort(reason)
  let called = false
  await assert.rejects(
    gitWorktreeRemoveDecision({
      cwd: main,
      path: worktree,
      signal: pre.signal,
      run: async () => {
        called = true
        return { stdout: '' }
      },
    }),
    (error) => error === reason,
  )
  assert.equal(called, false, '前中止不得启动任何 git 探测')

  // 中途取消：注入的 run 在收到 signal 后 abort 并拒绝——决策必须以取消原因抛出，而非 unknown。
  const mid = new AbortController()
  const midReason = new Error('cancel-mid-probe')
  await assert.rejects(
    gitWorktreeRemoveDecision({
      cwd: main,
      path: worktree,
      signal: mid.signal,
      run: async () => {
        mid.abort(midReason)
        throw Object.assign(new Error('killed'), { code: 143 })
      },
    }),
    (error) => error === midReason,
  )
})
