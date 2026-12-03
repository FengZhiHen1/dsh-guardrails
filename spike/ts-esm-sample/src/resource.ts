// 读取构建步骤复制到编译输出目录的资源文件
// （assets/banner.txt -> dist/resources/banner.txt）。这证明编译后的插件在构建之后
// 能通过 import.meta.url 解析随包资源，这正是真实 bundle 为非代码资源采用的同一路径机制。
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'

export const RESOURCE_FILE = fileURLToPath(new URL('./resources/banner.txt', import.meta.url))

export function readResource(): string {
  return readFileSync(RESOURCE_FILE, 'utf8').trim()
}
