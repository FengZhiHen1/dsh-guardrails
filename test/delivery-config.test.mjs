import { test } from 'node:test'
import assert from 'node:assert/strict'
import { fileURLToPath } from 'node:url'
import { join } from 'node:path'
import { resolveClientContext, settle } from '../spike/delivery-smoke/delivery-config.mjs'

// 用本轮构建产物验证布局。错误入口也可指向实际存在的文件，不能只检查存在性。
const root = fileURLToPath(new URL('../', import.meta.url))
const hostEntry = join(root, 'dist', 'index.js')
const clientEntry = join(root, 'dist', 'src', 'client', 'settings.js')
const localeDir = join(root, 'locale')
const strict = { require: true, label: '客户端交付核验', scope: '客户端入口与语言文件' }

for (const input of [{ hostEntry }, { hostEntry, clientEntry, localeDir }, { clientEntry, localeDir }]) {
  test(`同包入口可通过严格核验（${Object.keys(input).join('、')}）`, () => {
    const result = resolveClientContext(input)
    assert.equal(result.clientEntry, clientEntry)
    assert.equal(result.localeDir, localeDir)
    assert.deepEqual(settle([...result.problems, ...result.conflicts], strict), {})
  })
}

for (const [name, input, expected] of [
  ['宿主入口布局错误', { hostEntry: clientEntry, clientEntry, localeDir }, /GR_DELIVERY_ENTRY 必须精确指向/],
  ['显式客户端入口布局错误', { hostEntry, clientEntry: hostEntry }, /GR_CLIENT_ENTRY 必须精确指向/],
  ['独立客户端入口布局错误', { clientEntry: hostEntry, localeDir }, /GR_CLIENT_ENTRY 必须精确指向/],
  ['同父目录但名称错误', { hostEntry, localeDir: join(root, 'dist') }, /GR_LOCALE_DIR 必须指向同一包/],
  ['宿主与客户端混包', { hostEntry, clientEntry: join(root, 'other', 'dist', 'src', 'client', 'settings.js') }, /不属于同一个包/],
  ['独立客户端与语言文件混包', { clientEntry, localeDir: join(root, 'other', 'locale') }, /GR_LOCALE_DIR 必须指向同一包/],
]) {
  test(`交付路径拒绝${name}`, () => {
    const { problems, conflicts } = resolveClientContext(input)
    const errors = [...problems, ...conflicts]
    assert.throws(() => settle(errors, strict), expected)
    assert.match(settle(errors, { ...strict, require: false }).skip, expected)
  })
}
