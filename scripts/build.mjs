// Build the published bundle.
//
//   node scripts/build.mjs
//
// Steps:
//   1. tsc -p tsconfig.build.json -> dist/ (structure preserved: dist/index.js,
//      dist/src/...). TypeScript and JavaScript sources compile together.
//   2. Copy runtime assets that tsc does not emit but the compiled code resolves
//      relative to its own module URL:
//        - vendor/shfmt/           (shell parser binaries + manifest)
//        - src/**/*.py, *.ps1      (python AST helper, powershell parser helper)
//        - src/client/             (browser bundle copied verbatim)
//
// Progress and diagnostics go to stderr so `pnpm pack --json` (which may run this
// through the `prepack` hook) keeps a clean JSON stdout.
import { spawnSync } from 'node:child_process'
import { cpSync, readdirSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = fileURLToPath(new URL('../', import.meta.url))
const dist = join(root, 'dist')
const tscBin = join(root, 'node_modules', 'typescript', 'bin', 'tsc')

// A clean output directory keeps removed sources from lingering in dist/.
rmSync(dist, { recursive: true, force: true })

const compile = spawnSync(process.execPath, [tscBin, '-p', join(root, 'tsconfig.build.json')], { stdio: 'inherit' })
if (compile.error) throw compile.error
if (compile.status !== 0) {
  console.error(`tsc build failed with exit code ${compile.status ?? 'unknown'}`)
  process.exit(compile.status ?? 1)
}

// Copy non-JS/TS runtime assets from src/ into the mirrored dist/ paths.
function copyRunAssets(directory) {
  for (const entry of readdirSync(join(root, directory), { withFileTypes: true })) {
    const relative = `${directory}/${entry.name}`
    if (entry.isDirectory()) copyRunAssets(relative)
    else if (/\.(?:py|ps1)$/.test(entry.name)) cpSync(join(root, relative), join(dist, relative))
  }
}
copyRunAssets('src')

// vendor/ is referenced from dist/src/... via `../../../../vendor`, i.e. dist/vendor.
cpSync(join(root, 'vendor'), join(dist, 'vendor'), { recursive: true })

// src/client is a browser bundle (`window.__ModuleLoader__.load(...)`), not a Node ES
// module. It is copied verbatim so the published client keeps its exact authored
// bytes (compilation would add "use strict" and reformat the embedded CSS/text).
cpSync(join(root, 'src', 'client'), join(dist, 'src', 'client'), { recursive: true })

console.error('Built dist/ (compiled sources + runtime assets).')
