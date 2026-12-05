// #22：文档相对链接有效性回归。docs/ 下每份 Markdown 的相对链接都必须解析到真实文件，
// 防止迁移（如 host.js→host.ts）后遗留失效链接。仅遍历 docs/，不做网络访问。

import assert from 'node:assert/strict'
import { readFile, readdir, stat } from 'node:fs/promises'
import path from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'

const repoRoot = fileURLToPath(new URL('../', import.meta.url))
const docsDir = path.join(repoRoot, 'docs')

async function walk(dir) {
  const out = []
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    const p = path.join(dir, entry.name)
    if (entry.isDirectory()) out.push(...(await walk(p)))
    else if (entry.name.endsWith('.md')) out.push(p)
  }
  return out
}

test('docs 相对链接均解析到真实文件（#22 链接有效性）', async () => {
  const files = await walk(docsDir)
  const missing = []
  for (const file of files) {
    const text = await readFile(file, 'utf8')
    const re = /\]\(([^)]+)\)/g
    let match
    while ((match = re.exec(text))) {
      const link = match[1].trim()
      if (/^(https?:|mailto:|#)/.test(link)) continue
      const target = decodeURIComponent(link.split('#')[0])
      if (!target) continue
      try {
        await stat(path.resolve(path.dirname(file), target))
      } catch {
        missing.push(`${path.relative(repoRoot, file)} -> ${link}`)
      }
    }
  }
  assert.deepEqual(missing, [], `失效的文档链接：\n${missing.join('\n')}`)
})
