// Reproducible build for the isolated TS ESM sample.
//   node spike/ts-esm-sample/build.mjs
// Steps: (1) tsc -p tsconfig.json -> dist/, (2) copy assets/banner.txt -> dist/resources/.
// The copy step stands in for the resource-copy step a real bundle needs; `files` in the
// root package.json does not include this spike directory, so none of it is published.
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
  console.error(`tsc failed with exit code ${compile.status}`)
  process.exit(compile.status ?? 1)
}

mkdirSync(join(dist, 'resources'), { recursive: true })
copyFileSync(join(here, 'assets', 'banner.txt'), join(dist, 'resources', 'banner.txt'))
console.log('Built dist/ and copied assets/banner.txt -> dist/resources/banner.txt')
