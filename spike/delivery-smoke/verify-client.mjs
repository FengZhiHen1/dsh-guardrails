// 客户端交付可行性检查：随包交付的客户端入口与 locale 资源能否
// 在没有浏览器的情况下被导入 / 格式正确？
//
// 运行方式（在插件根目录）：
//   首选：给出交付 Host 入口，客户端与 locale 由同一个包根推导，避免混用不同包：
//     $env:GR_DELIVERY_ENTRY = '<package>/dist/index.js'
//   仅在无法从 GR_DELIVERY_ENTRY 推导时才用下面两项显式指定（各自指向同一包）：
//     $env:GR_CLIENT_ENTRY = '<package>/dist/src/client/settings.js'
//     $env:GR_LOCALE_DIR   = '<package>/locale'
//   node --test spike/delivery-smoke/verify-client.mjs
//
// 显式核验模式：设置 GR_DELIVERY_REQUIRE=1 时，任何所需入口或 locale 资源缺失都会**失败**
// 而不是跳过。未设置该变量时（普通测试），缺少环境会带明确原因跳过并声明覆盖范围。
//
// 本检查证明客户端模块注册了具有预期导出形状的工厂，并证明两份 locale 文件都是合法 JSON、
// 键集一致且完整。它不能也不会渲染 Web 设置页——那仍是用户的视觉走查。
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { existsSync } from 'node:fs'
import { readFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { pathToFileURL } from 'node:url'

const REQUIRE = process.env.GR_DELIVERY_REQUIRE === '1'
const deliveryEntry = process.env.GR_DELIVERY_ENTRY
const explicitClientEntry = process.env.GR_CLIENT_ENTRY
const explicitLocaleDir = process.env.GR_LOCALE_DIR

// 由 Host 交付入口推导同一包的客户端入口与 locale 目录：
//   <pkgRoot>/dist/index.js -> <pkgRoot>/dist/src/client/settings.js + <pkgRoot>/locale
function packageRootOf(entry) {
  const normalized = entry.replace(/\\/g, '/')
  const marker = '/dist/index.js'
  const index = normalized.lastIndexOf(marker)
  if (index < 0) return undefined
  return normalized.slice(0, index) || undefined
}
function packageRootOfClient(entry) {
  const normalized = entry.replace(/\\/g, '/')
  const marker = '/dist/src/client/settings.js'
  const index = normalized.lastIndexOf(marker)
  if (index < 0) return undefined
  return normalized.slice(0, index) || undefined
}

// 选定来源时确保客户端入口与 locale 目录属于同一个包，绝不混用两个包的产物。
function resolveSources() {
  const problems = []
  const conflicts = []
  const derivedRoot = deliveryEntry ? packageRootOf(deliveryEntry) : undefined

  let clientEntry
  let localeDir
  if (derivedRoot) {
    // 首选：从 Host 交付入口推导同一包的客户端与 locale。
    clientEntry = join(derivedRoot, 'dist', 'src', 'client', 'settings.js')
    localeDir = join(derivedRoot, 'locale')
    // 若同时显式给了客户端/locale，必须与推导出的同一包一致，否则视为混用。
    if (explicitClientEntry) {
      const root = packageRootOfClient(explicitClientEntry)
      if (root && root !== derivedRoot) conflicts.push(`GR_CLIENT_ENTRY 包根 ${root} 与 GR_DELIVERY_ENTRY 包根 ${derivedRoot} 不一致`)
    }
    if (explicitLocaleDir) {
      const root = dirname(explicitLocaleDir).replace(/\\/g, '/')
      if (root && root !== derivedRoot) conflicts.push(`GR_LOCALE_DIR 包根 ${root} 与 GR_DELIVERY_ENTRY 包根 ${derivedRoot} 不一致`)
    }
  } else {
    // 无法从交付入口推导时，退回显式指定；两者应指向同一包。
    clientEntry = explicitClientEntry
    localeDir = explicitLocaleDir
    if (clientEntry && localeDir) {
      const clientRoot = packageRootOfClient(clientEntry)
      const localeRoot = dirname(localeDir).replace(/\\/g, '/')
      if (clientRoot && localeRoot && clientRoot !== localeRoot) {
        conflicts.push(`GR_CLIENT_ENTRY 包根 ${clientRoot} 与 GR_LOCALE_DIR 包根 ${localeRoot} 不一致`)
      }
    }
  }

  if (!clientEntry) problems.push('未提供客户端入口：设置 GR_DELIVERY_ENTRY（首选）或 GR_CLIENT_ENTRY')
  else if (!existsSync(clientEntry)) problems.push(`客户端入口不存在：${clientEntry}`)
  if (!localeDir) problems.push('未提供 locale 目录：设置 GR_DELIVERY_ENTRY（首选）或 GR_LOCALE_DIR')
  else if (!existsSync(join(localeDir, 'en.json')) || !existsSync(join(localeDir, 'zh.json'))) {
    problems.push(`locale 缺少 en.json/zh.json：${localeDir}`)
  }
  return { clientEntry, localeDir, problems, conflicts }
}

const resolved = resolveSources()
// 显式核验模式：任何问题（含混用不同包）直接失败，不降级跳过。
if (REQUIRE && (resolved.problems.length || resolved.conflicts.length)) {
  throw new Error(
    `客户端交付核验（GR_DELIVERY_REQUIRE=1）前置条件不满足：\n- ${[...resolved.problems, ...resolved.conflicts].join('\n- ')}`,
  )
}
// 普通模式：环境缺失或混用带明确原因跳过，声明覆盖范围，不计为通过。
const skipReason =
  resolved.problems.length || resolved.conflicts.length
    ? `${[...resolved.problems, ...resolved.conflicts].join('；')}（普通测试无环境跳过：覆盖范围=交付客户端入口与 locale 的静态形状核验，不渲染 Web 设置页）`
    : undefined

test('客户端入口注册了预期的工厂导出形状', { skip: skipReason }, async () => {
  const captured = []
  globalThis.window = { __ModuleLoader__: { load: (entry) => captured.push(entry) } }
  try {
    await import(pathToFileURL(resolved.clientEntry).href)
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

test('locale 文件为合法 JSON，键集一致且完整', { skip: skipReason }, async () => {
  const flatten = (value, prefix = '', out = {}) => {
    if (value && typeof value === 'object' && !Array.isArray(value)) {
      for (const [k, v] of Object.entries(value)) flatten(v, prefix ? `${prefix}.${k}` : k, out)
    } else {
      out[prefix] = value
    }
    return out
  }
  const en = JSON.parse(await readFile(join(resolved.localeDir, 'en.json'), 'utf8'))
  const zh = JSON.parse(await readFile(join(resolved.localeDir, 'zh.json'), 'utf8'))
  assert.ok(en.meta?.title && en.meta?.description, 'en.json 带有 meta.title 与 meta.description')
  assert.ok(zh.meta?.title && zh.meta?.description, 'zh.json 带有 meta.title 与 meta.description')
  const enKeys = Object.keys(flatten(en)).sort()
  const zhKeys = Object.keys(flatten(zh)).sort()
  assert.ok(enKeys.length > 0, 'en.json 非空')
  assert.deepEqual(zhKeys, enKeys, 'zh.json 键集与 en.json 一致')
})
