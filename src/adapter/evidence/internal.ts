// internal.js — evidence 适配器内部共享的纯辅助函数。
// 边界：不访问文件系统、进程或网络；每个辅助函数只检查其参数，因此可在任何宿主机上同步测试。

import path from 'node:path'

/**
 * 身份/相等检查的比较形式：仅当卷不区分大小写（Windows）时才做大小写折叠。
 * 两侧都是 realpath 或已证实的拼写，因此折叠只可能合并同一目录的拼写，绝不会合并不同条目。
 */
export function comparable(value: unknown, windows: boolean): string {
  return windows ? String(value).toLowerCase() : String(value)
}

/**
 * 当 `child` 等于 `parent` 或位于其内部时为 true，依据分隔符归一化后精确的路径段前缀判定。
 * 用于授予侧（可重建豁免的边界包含），因此默认必须保持大小写敏感：NTFS 可承载区分大小写的目录，
 * 而 Node 的 `path.relative` 在 Windows 上会折叠大小写——折叠大小写的包含检查可能错误地把豁免
 * 授予外部项目。无法证明的大小写别名直接判为“不包含”（安全方向）。
 */
export function withinExact(parent: unknown, child: unknown, foldCase = false): boolean {
  const norm = (value: unknown): string => {
    let p = String(value).replace(/\\/g, '/')
    p = p.replace(/\/{2,}/g, '/')
    if (p.length > 1 && p.endsWith('/')) p = p.slice(0, -1)
    return p
  }
  const fold = (value: string): string => (foldCase ? value.toLowerCase() : value)
  const a = fold(norm(parent))
  const b = fold(norm(child))
  if (b === a) return true
  const withSep = a.endsWith('/') ? a : `${a}/`
  return b.startsWith(withSep)
}

/**
 * 当目录条目名为可表示且格式良好的字符串时为 true。替换字符（U+FFFD）意味着操作系统字节无法
 * 解码为真实名称，未配对的代理项意味着 JS 字符串格式不良；由任一情况构建的路径都无法指向实际
 * 条目，因此调用方不得声称已观察到它。
 */
export function isWellFormedName(name: unknown): boolean {
  if (typeof name !== 'string' || name.length === 0) return false
  if (name.includes('\uFFFD')) return false
  const candidate = name as string & { isWellFormed?: () => boolean }
  if (
    typeof candidate.isWellFormed === 'function'
      ? !candidate.isWellFormed()
      : /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(^|[^\uD800-\uDBFF])[\uDC00-\uDFFF]/.test(name)
  )
    return false
  return true
}

/** 当任一路径段为 `..` 时为 true：词法解析可能掩盖链接逃逸。 */
export function hasDotDot(value: unknown): boolean {
  return String(value)
    .split(/[\\/]/)
    .some((segment) => segment === '..')
}

/** 可用的执行 cwd：绝对、不含 `..`、已归一化。 */
export function absoluteCwd(raw: unknown): string | null {
  if (typeof raw !== 'string' || raw.length === 0 || !path.isAbsolute(raw) || hasDotDot(raw)) return null
  return path.normalize(raw)
}

/**
 * 依据域 cwd 将原始 target 解析为本地绝对路径。拒绝 NUL 和 `..` 段（词法解析可能掩盖
 * 链接逃逸）；当相对 target 没有可证明的基准目录时返回 null。
 */
export function resolveLocal(raw: unknown, cwd?: string | null): string | null {
  if (typeof raw !== 'string' || raw === '' || raw.includes('\u0000') || hasDotDot(raw)) return null
  if (path.isAbsolute(raw)) return path.normalize(raw)
  return cwd ? path.resolve(cwd, raw) : null
}

/** 读取未知错误对象的字段（code/message），不收窄 catch 值。 */
export function errorField(error: unknown, key: 'code' | 'message'): unknown {
  return (error as Record<string, unknown> | null | undefined)?.[key]
}
