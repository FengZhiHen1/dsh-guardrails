// 工具链配置回归：确保全部自有生产 TypeScript（含入口 index.ts 与解析器）都被
// prettier 实际纳入格式检查（有格式器且未被 .prettierignore 忽略）；并确保解析器已迁为
// TypeScript——不再残留 .mjs/.js 生产源码（唯一保留的 JS 是 src/client 的按字节交付例外）。
// 直接向 prettier 询问每个真实文件的处理结果，覆盖的是实际效果而非配置文本。

import assert from 'node:assert/strict'
import { readdir } from 'node:fs/promises'
import path from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import { getFileInfo } from 'prettier'

const repoRoot = fileURLToPath(new URL('../', import.meta.url))
const ignorePath = path.join(repoRoot, '.prettierignore')

async function collect(dir, suffix) {
  const out = []
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    const p = path.join(dir, entry.name)
    if (entry.isDirectory()) out.push(...(await collect(p, suffix)))
    else if (entry.name.endsWith(suffix)) out.push(p)
  }
  return out
}

test('自有生产 TS 与入口均被 prettier 实际检查（有格式器且未 ignored）', async () => {
  const files = [path.join(repoRoot, 'index.ts'), ...(await collect(path.join(repoRoot, 'src'), '.ts'))]
  assert.ok(files.length > 0, '应至少发现一个自有生产 TS 文件')

  const uncovered = []
  for (const file of files) {
    const info = await getFileInfo(file, { ignorePath })
    if (info.ignored || !info.inferredParser) {
      uncovered.push(`${path.relative(repoRoot, file)} (ignored=${info.ignored}, parser=${info.inferredParser})`)
    }
  }
  assert.deepEqual(uncovered, [], '以下生产 TS 未被格式检查覆盖')
})

test('解析器已迁为 TypeScript：src/adapter/parsers 下不再残留 .mjs/.js', async () => {
  const dir = path.join(repoRoot, 'src', 'adapter', 'parsers')
  const mjs = await collect(dir, '.mjs')
  const js = await collect(dir, '.js')
  assert.deepEqual([...mjs, ...js], [], '解析器目录不应残留 JS/MJS 生产源码')
  const ts = await collect(dir, '.ts')
  assert.ok(ts.length > 0, '解析器应以 TypeScript 形式存在')
})
