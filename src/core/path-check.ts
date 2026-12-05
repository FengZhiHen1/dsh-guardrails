// path-check — 决策层共享的词法路径辅助函数。
// 文件系统身份由 target adapter 单独观测。

import path from 'node:path'

/** 归一化 Windows 分隔符，同时保留 POSIX 文件名语义。 */
export const slash = (value: string): string => String(value).replace(/\\/g, '/')
/** 识别盘符、UNC 与 POSIX 绝对路径。 */
export const isAbsolutePath = (value: string): boolean => path.win32.isAbsolute(value) || path.posix.isAbsolute(value)
/** 将展示路径拆分为非空的词法路径段。 */
export const segmentsOf = (value: string): string[] =>
  slash(value)
    .split('/')
    .filter((segment) => segment && segment !== '.')
