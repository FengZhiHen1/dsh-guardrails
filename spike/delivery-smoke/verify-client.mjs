// Issue #2 任务 (f) 的可行性检查：随包交付的客户端入口与 locale 资源能否
// 在没有浏览器的情况下被导入 / 格式正确？
//
// 运行方式（在插件根目录）：
//   $env:GR_CLIENT_ENTRY = '<指向 package/src/client/settings.js 的绝对路径>'
//   $env:GR_LOCALE_DIR   = '<指向 package/locale 的绝对路径>'
//   node --test spike/delivery-smoke/verify-client.mjs
//
// 本检查证明客户端模块注册了具有预期导出形状的工厂，并证明两份 locale 文件都是合法 JSON、
// 键集一致且完整。它不能也不会渲染 Web 设置页——那仍是用户的视觉走查。
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'

const clientEntry = process.env.GR_CLIENT_ENTRY
const localeDir = process.env.GR_LOCALE_DIR
const skip = !clientEntry ? '设置 GR_CLIENT_ENTRY 指向交付的客户端入口' : undefined

test('客户端入口注册了预期的工厂导出形状', { skip }, async () => {
  const captured = []
  globalThis.window = { __ModuleLoader__: { load: (entry) => captured.push(entry) } }
  try {
    await import(pathToFileURL(clientEntry).href)
  } finally {
    delete globalThis.window
  }
  assert.equal(captured.length, 1, '模块恰好注册一个 loader 入口')
  const entry = captured[0]
  assert.equal(entry.id, 'dsh-guardrails', 'loader 入口 id 即插件命名空间')
  assert.equal(typeof entry.factory, 'function', '入口暴露工厂函数')
  // 极简 React 桩：工厂在构造期只需要 createElement。
  const React = { createElement: () => ({}) }
  const mod = entry.factory((name) => {
    if (name === 'react') return React
    throw new Error(`unexpected client require: ${name}`)
  })
  assert.deepEqual(mod.inject, ['slots', 'locale'], '客户端声明了 slots + locale 注入')
  for (const key of ['apply', 'toDraft', 'parseDraft', 'selectGuardrailsApproval']) {
    assert.equal(typeof mod[key], 'function', `客户端导出了 ${key}`)
  }
  // 一个不匹配的待处理交互不应被本插件接管。
  assert.equal(mod.selectGuardrailsApproval({ kind: 'question', questions: [] }), null)
})

test('locale 文件为合法 JSON，键集一致且完整', { skip: !localeDir && '设置 GR_LOCALE_DIR' }, async () => {
  const flatten = (value, prefix = '', out = {}) => {
    if (value && typeof value === 'object' && !Array.isArray(value)) {
      for (const [k, v] of Object.entries(value)) flatten(v, prefix ? `${prefix}.${k}` : k, out)
    } else {
      out[prefix] = value
    }
    return out
  }
  const en = JSON.parse(await readFile(join(localeDir, 'en.json'), 'utf8'))
  const zh = JSON.parse(await readFile(join(localeDir, 'zh.json'), 'utf8'))
  assert.ok(en.meta?.title && en.meta?.description, 'en.json 带有 meta.title 与 meta.description')
  assert.ok(zh.meta?.title && zh.meta?.description, 'zh.json 带有 meta.title 与 meta.description')
  const enKeys = Object.keys(flatten(en)).sort()
  const zhKeys = Object.keys(flatten(zh)).sort()
  assert.ok(enKeys.length > 0, 'en.json 非空')
  assert.deepEqual(zhKeys, enKeys, 'zh.json 键集与 en.json 一致')
})
