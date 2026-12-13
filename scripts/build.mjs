// 构建发布用的 bundle。
//
//   node scripts/build.mjs
//
// 步骤：
//   1. tsc -p tsconfig.build.json -> dist/（保持目录结构：dist/index.js、dist/src/...）。
//      全部自有生产源码均为 TypeScript（含解析器 src/adapter/parsers/*.ts）。
//   2. 复制 tsc 不会产出、但编译后的代码会相对自身模块 URL 解析的运行时资源：
//        - vendor/shfmt/           （shell 解析器二进制 + 清单）
//        - src/**/*.py、*.ps1      （Python AST helper、PowerShell 解析 helper）
//        - src/client/             （浏览器包，按原字节复制）
//
// 进度与诊断写入 stderr，好让 `pnpm pack --json`（可能经 `prepack` 钩子触发本脚本）
// 的 stdout 保持为干净 JSON。
import { spawnSync } from 'node:child_process'
import { cpSync, readdirSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { generateClientPresetData } from './gen-client-preset-data.mjs'

const root = fileURLToPath(new URL('../', import.meta.url))
const dist = join(root, 'dist')
const tscBin = join(root, 'node_modules', 'typescript', 'bin', 'tsc')

// 先清空输出目录，避免已删除的源文件残留在 dist/。
rmSync(dist, { recursive: true, force: true })

const compile = spawnSync(process.execPath, [tscBin, '-p', join(root, 'tsconfig.build.json')], { stdio: 'inherit' })
if (compile.error) throw compile.error
if (compile.status !== 0) {
  console.error(`tsc build failed with exit code ${compile.status ?? 'unknown'}`)
  process.exit(compile.status ?? 1)
}

// 把 src/ 下非 JS/TS 的运行时资源复制到镜像的 dist/ 路径。
function copyRunAssets(directory) {
  for (const entry of readdirSync(join(root, directory), { withFileTypes: true })) {
    const relative = `${directory}/${entry.name}`
    if (entry.isDirectory()) copyRunAssets(relative)
    else if (/\.(?:py|ps1)$/.test(entry.name)) cpSync(join(root, relative), join(dist, relative))
  }
}
copyRunAssets('src')

// vendor/ 由 dist/src/... 通过 `../../../../vendor` 引用，即 dist/vendor。
cpSync(join(root, 'vendor'), join(dist, 'vendor'), { recursive: true })

// src/client 是浏览器包（`window.__ModuleLoader__.load(...)`），不是 Node ES 模块。
// 按原字节复制，让发布的客户端保留作者写就的确切字节（编译会注入 "use strict"
// 并重排内嵌的 CSS/文本）。
cpSync(join(root, 'src', 'client'), join(dist, 'src', 'client'), { recursive: true })

// 构建期把设置页的预设/领域包数据从单一权威（dist/src/core/presets.js）生成进
// 已复制的客户端 bundle，消除手写重复表与 presets.ts 漂移（Issue #7 §9）。
await generateClientPresetData({ dist })

console.error('Built dist/ (compiled sources + runtime assets).')
