// 交付冒烟脚本共享的路径/模式判定（verify-delivery 与 verify-client 同用）。
// - 包根只由入口按精确布局推导：<pkgRoot>/dist/index.js、<pkgRoot>/dist/src/client/settings.js；
//   用 path.resolve 规范化后按路径段精确比较，不做模糊后缀匹配。
// - 给了入口却不合精确布局 => 记为问题且不回退到其它环境变量。
// - 普通日志里的问题信息只含环境变量名与相对布局，不含绝对目录。
import { existsSync, realpathSync } from 'node:fs'
import { createRequire, registerHooks } from 'node:module'
import { dirname, join, resolve, sep } from 'node:path'
import { pathToFileURL } from 'node:url'

export const REQUIRE = process.env.GR_DELIVERY_REQUIRE === '1'
export const PEERS = ['@deepseek-ai/schemastery', '@deepseek-ai/cordis', '@deepseek-ai/dsh-settings']

// 交付产物必须存在的文件（相对包根）。
export const REQUIRED_ARTIFACTS = [
  'package.json',
  'dist/index.js',
  'dist/src/client/settings.js',
  'dist/src/adapter/parsers/powershell-helper.ps1',
  'dist/src/adapter/analysis/program/python-ast-helper.py',
  'dist/vendor/shfmt',
  'locale/en.json',
  'locale/zh.json',
  'cordis.patch.yml',
]

const HOST_ENTRY = join('dist', 'index.js')
const CLIENT_ENTRY = join('dist', 'src', 'client', 'settings.js')

/** entry 规范化后恰好以 "<sep><rel>" 结尾时返回前缀包根，否则 undefined。 */
function rootEndingWith(entry, rel) {
  const full = resolve(entry)
  const tail = sep + rel.split(/[\\/]/).join(sep)
  return full.endsWith(tail) ? full.slice(0, full.length - tail.length) || undefined : undefined
}
export const packageRootOfHost = (entry) => (entry ? rootEndingWith(entry, HOST_ENTRY) : undefined)
export const packageRootOfClient = (entry) => (entry ? rootEndingWith(entry, CLIENT_ENTRY) : undefined)

/** 宿主交付上下文：入口、包根、必需产物。问题信息不含绝对目录。 */
export function resolveHostContext({ entry, runtime }) {
  const problems = []
  const pkgRoot = packageRootOfHost(entry)
  if (!entry) problems.push('未设置 GR_DELIVERY_ENTRY（应指向 <pkgRoot>/dist/index.js）')
  else if (!existsSync(entry)) problems.push('GR_DELIVERY_ENTRY 指向的入口不存在')
  else if (!pkgRoot) problems.push('GR_DELIVERY_ENTRY 必须精确指向 <pkgRoot>/dist/index.js')
  if (!runtime) problems.push('未设置 DSH_RUNTIME_PATH（应指向宿主的 package.json）')
  else if (!existsSync(runtime)) problems.push('DSH_RUNTIME_PATH 指向的宿主 package.json 不存在')
  if (pkgRoot) {
    const missing = REQUIRED_ARTIFACTS.filter((rel) => !existsSync(join(pkgRoot, rel)))
    if (missing.length) problems.push(`交付产物缺少文件：${missing.join(', ')}`)
  }
  return { pkgRoot, hostEntry: pkgRoot ? join(pkgRoot, HOST_ENTRY) : undefined, problems }
}

/** 客户端交付上下文：同包推导优先；给了 host 入口却不合布局不回退；显式覆盖须与推导一致，混用记冲突。 */
export function resolveClientContext({ hostEntry, clientEntry, localeDir }) {
  const problems = []
  const conflicts = []
  const hostRoot = packageRootOfHost(hostEntry)
  let entry
  let locale
  if (hostEntry) {
    if (!hostRoot) problems.push('GR_DELIVERY_ENTRY 必须精确指向 <pkgRoot>/dist/index.js')
    else {
      entry = join(hostRoot, CLIENT_ENTRY)
      locale = join(hostRoot, 'locale')
      // 显式 clientEntry：形态畸形记问题；属于其它包记冲突；与推导入口一致则放行。
      if (clientEntry) {
        const clientRoot = packageRootOfClient(clientEntry)
        if (!clientRoot) problems.push('GR_CLIENT_ENTRY 必须精确指向 <pkgRoot>/dist/src/client/settings.js')
        else if (clientRoot !== hostRoot) conflicts.push('GR_CLIENT_ENTRY 与 GR_DELIVERY_ENTRY 不属于同一个包')
      }
      // 显式 localeDir：必须精确等于同包推导的 <pkgRoot>/locale；同父但 basename 错误（或其它目录）记冲突。
      if (localeDir && resolve(localeDir) !== resolve(locale)) {
        conflicts.push('GR_LOCALE_DIR 必须指向 <pkgRoot>/locale（与 GR_DELIVERY_ENTRY 同一包）')
      }
    }
  } else {
    entry = clientEntry
    locale = localeDir
    const clientRoot = packageRootOfClient(clientEntry)
    const localeRoot = localeDir && dirname(resolve(localeDir))
    if (clientRoot && localeRoot && clientRoot !== localeRoot) {
      conflicts.push('GR_CLIENT_ENTRY 与 GR_LOCALE_DIR 不属于同一个包')
    }
  }
  if (!entry) problems.push('未提供客户端入口（设置 GR_DELIVERY_ENTRY，或 GR_CLIENT_ENTRY）')
  else if (!existsSync(entry)) problems.push('客户端入口不存在（期望 <pkgRoot>/dist/src/client/settings.js）')
  if (!locale) problems.push('未提供 locale 目录（设置 GR_DELIVERY_ENTRY，或 GR_LOCALE_DIR）')
  else if (!existsSync(join(locale, 'en.json')) || !existsSync(join(locale, 'zh.json'))) {
    problems.push('locale 目录缺少 en.json/zh.json')
  }
  return { clientEntry: entry, localeDir: locale, problems, conflicts }
}

/** 统一前置处理：显式核验抛错失败；普通模式返回带覆盖范围的跳过原因。 */
export function settle(errors, { require: requireMode = REQUIRE, label, scope }) {
  const list = errors.filter(Boolean)
  if (!list.length) return {}
  if (requireMode) throw new Error(`${label}（GR_DELIVERY_REQUIRE=1）前置条件不满足：\n- ${list.join('\n- ')}`)
  return { skip: `${list.join('；')}（普通测试无环境跳过：覆盖范围=${scope}）` }
}

/** 仿 DSH loader：只把"给定包根目录内模块"的对等依赖解析到宿主真实副本（按路径边界，不按目录名）。 */
export function installPeerResolution({ runtime, pkgRoot }) {
  if (!runtime || !pkgRoot) return
  const host = createRequire(realpathSync(runtime))
  const peerSet = new Set(PEERS)
  let root = pkgRoot
  try {
    root = realpathSync(pkgRoot)
  } catch {
    // 用未解析的 pkgRoot 兜底。
  }
  const boundary = pathToFileURL(root + sep).href
  registerHooks({
    resolve(id, context, next) {
      const parent = context.parentURL
      if (peerSet.has(id) && typeof parent === 'string' && parent.startsWith(boundary)) {
        return { url: pathToFileURL(host.resolve(id)).href, shortCircuit: true }
      }
      return next(id, context)
    },
  })
}
