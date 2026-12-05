// #11/#12：identity.gitCommonDir 的状态映射确定性单测。
// 通过既有的 `run` 注入缝隙模拟 Git 探测，不依赖真实 Git 或真实间歇：
// 成功目录 -> 真实路径；空结果 / 探测失败 / 过期截止 -> null（失败关闭，绝不作身份）。
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { gitCommonDir } from '../dist/src/adapter/evidence/identity.js'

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
