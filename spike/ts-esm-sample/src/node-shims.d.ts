// 仅供该独立样例使用的最小 Node 核心类型声明。
//
// 已发布的包不声明 @types/node，而本样例不能改动已发布的依赖集合，
// 因此样例用到的两个 Node API 在此就地声明。
// 生产用的 TypeScript 插件应改为把 @types/node 加为 devDependency。
interface URL {
  readonly href: string
}
declare const URL: { new (input: string, base?: string | URL): URL }

declare module 'node:fs' {
  export function readFileSync(path: string | URL, encoding: 'utf8'): string
}

declare module 'node:url' {
  export function fileURLToPath(url: string | URL): string
}
