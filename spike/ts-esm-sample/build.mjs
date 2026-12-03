// 独立 TS ESM 样例的可复现构建。
//   node spike/ts-esm-sample/build.mjs
// 步骤：(1) tsc -p tsconfig.json -> dist/，(2) 复制 assets/banner.txt -> dist/resources/。
// 复制步骤对应真实 bundle 所需的资源复制；根 package.json 的 `files` 不包含本 spike 目录，
// 因此这里的内容不会发布。
import { spawnSync } from 'node:child_process'
import { copyFileSync, mkdirSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const here = dirname(fileURLToPath(import.meta.url))
const repoRoot = join(here, '..', '..')
const tscBin = join(repoRoot, 'node_modules', 'typescript', 'bin', 'tsc')
const dist = join(here, 'dist')

const compile = spawnSync(process.execPath, [tscBin, '-p', join(here, 'tsconfig.json')], { stdio: 'inherit' })
if (compile.status !== 0) {
  console.error(`tsc 编译失败，退出码 ${compile.status}`)
  process.exit(compile.status ?? 1)
}

mkdirSync(join(dist, 'resources'), { recursive: true })
copyFileSync(join(here, 'assets', 'banner.txt'), join(dist, 'resources', 'banner.txt'))
console.log('已构建 dist/，并复制 assets/banner.txt -> dist/resources/banner.txt')
