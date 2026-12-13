// resolveClientContext 的契约测试：同包推导优先、显式覆盖须与推导一致、混包/同父错误目录/畸形覆盖记错，
// 显式独立入口（无 host）仍按「两者须同包」生效，严格模式下合法配置不得误报。
// 纯函数测试：只用 mkdtemp 合成的目录骨架，不加载交付物、不启停实例。
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { resolveClientContext } from './delivery-config.mjs'

/** 造一个仅含交付骨架的最小包根（不写真实代码，仅文件存在性与路径形态）。 */
function makePkg() {
  const root = mkdtempSync(join(tmpdir(), 'gr-dc-'))
  mkdirSync(join(root, 'dist', 'src', 'client'), { recursive: true })
  mkdirSync(join(root, 'locale'), { recursive: true })
  writeFileSync(join(root, 'dist', 'index.js'), '')
  writeFileSync(join(root, 'dist', 'src', 'client', 'settings.js'), '')
  writeFileSync(join(root, 'locale', 'en.json'), '{}')
  writeFileSync(join(root, 'locale', 'zh.json'), '{}')
  return root
}

const hostEntryOf = (root) => join(root, 'dist', 'index.js')
const clientEntryOf = (root) => join(root, 'dist', 'src', 'client', 'settings.js')
const localeDirOf = (root) => join(root, 'locale')

test('同包推导：只给合法 host 入口时，客户端与 locale 由同一包根推导且无问题', () => {
  const root = makePkg()
  const r = resolveClientContext({ hostEntry: hostEntryOf(root) })
  assert.deepEqual(r.problems, [])
  assert.deepEqual(r.conflicts, [])
  assert.equal(r.clientEntry, clientEntryOf(root))
  assert.equal(r.localeDir, localeDirOf(root))
})

test('显式覆盖与推导一致时放行（严格模式不误报）', () => {
  const root = makePkg()
  const r = resolveClientContext({
    hostEntry: hostEntryOf(root),
    clientEntry: clientEntryOf(root),
    localeDir: localeDirOf(root),
  })
  assert.deepEqual(r.problems, [])
  assert.deepEqual(r.conflicts, [])
})

test('畸形显式客户端入口（给了有效 host）→ 记为问题，不被静默忽略', () => {
  const root = makePkg()
  const r = resolveClientContext({ hostEntry: hostEntryOf(root), clientEntry: join(root, 'not-a-client.js') })
  assert.equal(r.problems.length, 1)
  assert.match(r.problems[0], /GR_CLIENT_ENTRY 必须精确指向/)
})

test('同父错误 basename 的 locale 目录（给了有效 host）→ 记为冲突，不被静默忽略', () => {
  const root = makePkg()
  mkdirSync(join(root, 'wronglocale'))
  writeFileSync(join(root, 'wronglocale', 'en.json'), '{}')
  writeFileSync(join(root, 'wronglocale', 'zh.json'), '{}')
  const r = resolveClientContext({ hostEntry: hostEntryOf(root), localeDir: join(root, 'wronglocale') })
  assert.deepEqual(r.problems, [])
  assert.equal(r.conflicts.length, 1)
  assert.match(r.conflicts[0], /GR_LOCALE_DIR 必须指向 <pkgRoot>\/locale/)
})

test('混包：显式客户端入口来自另一个包 → 冲突', () => {
  const root = makePkg()
  const other = makePkg()
  const r = resolveClientContext({ hostEntry: hostEntryOf(root), clientEntry: clientEntryOf(other) })
  assert.equal(r.conflicts.length, 1)
  assert.match(r.conflicts[0], /不属于同一个包/)
})

test('显式独立入口合同（无 host）：同包 clientEntry + localeDir 放行', () => {
  const root = makePkg()
  const r = resolveClientContext({ clientEntry: clientEntryOf(root), localeDir: localeDirOf(root) })
  assert.deepEqual(r.problems, [])
  assert.deepEqual(r.conflicts, [])
  assert.equal(r.clientEntry, clientEntryOf(root))
  assert.equal(r.localeDir, localeDirOf(root))
})

test('显式独立入口合同（无 host）：两者来自不同包 → 冲突', () => {
  const root = makePkg()
  const other = makePkg()
  const r = resolveClientContext({ clientEntry: clientEntryOf(root), localeDir: localeDirOf(other) })
  assert.equal(r.conflicts.length, 1)
  assert.match(r.conflicts[0], /不属于同一个包/)
})

test('显式独立入口合同（无 host）：畸形/不存在的客户端入口 → 问题', () => {
  const root = makePkg()
  const r = resolveClientContext({ clientEntry: join(root, 'nope.js'), localeDir: localeDirOf(root) })
  assert.ok(r.problems.some((p) => /客户端入口不存在/.test(p)))
})
