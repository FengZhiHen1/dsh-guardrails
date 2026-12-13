// gitCommonDir 状态映射的确定性单测。
// 多数用例通过既有的 `run` 注入缝隙模拟 Git 探测，不依赖真实 Git 或真实时序；
// 另有一个不传 `run` 的真实仓库用例，锁定 argv/env/timeout 的真实集成路径。
// 成功目录 -> 真实路径；空结果 / 探测失败 / 过期截止 -> null（失败关闭，绝不作身份）。
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { execFileSync } from 'node:child_process'
import { gitCommonDir } from '../dist/src/adapter/evidence/identity.js'

/** 本机是否有可用的 git（缺失时跳过真实仓库用例）。 */
function hasGit() {
  try {
    execFileSync('git', ['--version'], { stdio: 'ignore' })
    return true
  } catch {
    return false
  }
}

async function fixture(t, label) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), `gcd-${label}-`))
  t.after(async () => {
    await fs.rm(root, { recursive: true, force: true })
  })
  return root
}

test('gitCommonDir：解析出的目录返回真实路径', async (t) => {
  const dir = await fixture(t, 'ok')
  const result = await gitCommonDir({ cwd: '/r', run: async () => ({ stdout: `${dir}\n` }) })
  assert.equal(result, await fs.realpath(dir))
})

test('gitCommonDir：空结果 / 探测失败 / 过期截止均返回 null（绝不成为身份）', async () => {
  // 空/空白输出：rev-parse 未报错但答案无法校验 => null。
  assert.equal(await gitCommonDir({ cwd: '/r', run: async () => ({ stdout: '   \n' }) }), null)
  // 明确请求绝对路径后，不能把异常返回的相对路径解析到宿主进程工作目录。
  assert.equal(await gitCommonDir({ cwd: '/r', run: async () => ({ stdout: '.\n' }) }), null)
  // 探测失败（例如非仓库、Git 不可用）：异常被映射为 null。
  assert.equal(
    await gitCommonDir({
      cwd: '/r',
      run: async () => {
        throw Object.assign(new Error('boom'), { code: 128 })
      },
    }),
    null,
  )
  // 已过期截止：直接失败关闭，且根本不调用探测。
  let called = false
  assert.equal(
    await gitCommonDir({
      cwd: '/r',
      deadlineAt: Date.now() - 1_000,
      run: async () => {
        called = true
        return { stdout: '/x' }
      },
    }),
    null,
  )
  assert.equal(called, false)
})

test('gitCommonDir：解析到的路径不是目录时返回 null', async (t) => {
  const dir = await fixture(t, 'file')
  const file = path.join(dir, 'not-a-dir')
  await fs.writeFile(file, 'x')
  assert.equal(await gitCommonDir({ cwd: '/r', run: async () => ({ stdout: file }) }), null)
})

test('gitCommonDir：真实仓库返回 .git 的绝对真实路径（覆盖 runGitCli 真实分支）', async (t) => {
  if (!hasGit()) {
    t.skip('git 不可用，跳过真实仓库用例')
    return
  }
  const repo = await fixture(t, 'real')
  execFileSync('git', ['init', '-q'], { cwd: repo })
  // 不传 run：走 runGitCli 真实子进程，锁定 argv/env/timeout 集成与绝对目录解析。
  const result = await gitCommonDir({ cwd: repo })
  assert.equal(result, await fs.realpath(path.join(repo, '.git')))
})
