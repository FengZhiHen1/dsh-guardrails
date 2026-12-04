// Package manifest and published-artifact checks.
//
// Guards the bundle contract that `pnpm pack`/`pnpm publish` relies on:
//   1. every `exports` target resolves to a real file (including `*` patterns),
//   2. the files actually packed match the declared `files` list and exclude
//      sources that must never ship (spike/, verify/, tmp/, test/, ...),
//   3. the vendored shfmt binaries match the checksums in their manifest,
//   4. `typescript` stays a runtime dependency (the AST analyzer loads it).
//
// It is a read-only check: `pnpm pack --dry-run` does not write a tarball.
import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, readFileSync, readdirSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const root = fileURLToPath(new URL('../', import.meta.url))
const failures = []
const checks = []

function check(ok, message) {
  checks.push({ ok, message })
  if (!ok) failures.push(message)
}

const pkg = JSON.parse(readFileSync(path.join(root, 'package.json'), 'utf8'))

// --- 1. exports targets exist -------------------------------------------------
function expandExport(pattern) {
  const normalized = pattern.replace(/^\.\//, '')
  if (!normalized.includes('*')) return existsSync(path.join(root, normalized)) ? [normalized] : []
  const slash = normalized.lastIndexOf('/')
  const dir = normalized.slice(0, slash)
  const filePattern = normalized.slice(slash + 1)
  const re = new RegExp(`^${filePattern.replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '[^/]*')}$`)
  const dirPath = path.join(root, dir)
  if (!existsSync(dirPath)) return []
  return readdirSync(dirPath, { withFileTypes: true })
    .filter((entry) => entry.isFile() && re.test(entry.name))
    .map((entry) => `${dir}/${entry.name}`)
}

for (const [key, value] of Object.entries(pkg.exports ?? {})) {
  const targets = typeof value === 'string' ? [value] : Object.values(value).filter((v) => typeof v === 'string')
  for (const target of targets) {
    check(expandExport(target).length > 0, `exports["${key}"] target does not exist: ${target}`)
  }
}

// --- 2. packed files match the declared `files` list --------------------------
function packFileList() {
  const args = ['pack', '--dry-run', '--json']
  const result = process.env.npm_execpath
    ? spawnSync(process.execPath, [process.env.npm_execpath, ...args], { cwd: root, encoding: 'utf8' })
    : spawnSync('pnpm', args, { cwd: root, encoding: 'utf8', shell: true })
  if (result.error) throw result.error
  if (result.status !== 0) throw new Error(`pnpm pack --dry-run failed:\n${result.stderr ?? ''}`)
  return JSON.parse(result.stdout).files.map((file) => file.path)
}

const packPaths = packFileList()
const declared = pkg.files ?? []

function matchesDeclared(filePath) {
  return declared.some((entry) => (entry.endsWith('/') ? filePath.startsWith(entry) : filePath === entry))
}

function isAlwaysIncluded(filePath) {
  if (path.dirname(filePath) !== '.') return false
  return filePath === 'package.json' || /^(readme|licen[cs]e)(\..+)?$/i.test(filePath)
}

const unexpected = packPaths.filter((filePath) => !matchesDeclared(filePath) && !isAlwaysIncluded(filePath))
check(unexpected.length === 0, `packed files not covered by package.json "files": ${unexpected.join(', ')}`)

const shfmtManifest = JSON.parse(readFileSync(path.join(root, 'vendor/shfmt/manifest.json'), 'utf8'))
// The published bundle ships compiled output under dist/ only; runtime assets are
// copied next to the compiled code by scripts/build.mjs.
const requiredInPack = [
  'dist/index.js',
  'dist/src/client/settings.js',
  'dist/src/adapter/parsers/powershell-helper.ps1',
  'dist/src/adapter/analysis/program/python-ast-helper.py',
  'cordis.patch.yml',
  'icon.svg',
  'locale/en.json',
  'locale/zh.json',
  'dist/vendor/shfmt/manifest.json',
  'dist/vendor/shfmt/sha256sums.txt',
  'dist/vendor/shfmt/LICENSE',
  ...Object.values(shfmtManifest.binaries).map((binary) => `dist/vendor/shfmt/${binary.file}`),
]
for (const required of requiredInPack) {
  check(packPaths.includes(required), `required file missing from pack: ${required}`)
}

// The pack must not leak TypeScript sources, the legacy src/ tree, or the spike/.
const leakedSources = packPaths.filter(
  (filePath) => filePath.startsWith('src/') || filePath.startsWith('spike/') || /\.ts$/.test(filePath),
)
check(leakedSources.length === 0, `packed file must not leak sources: ${leakedSources.join(', ')}`)

const forbiddenPrefixes = ['spike/', 'verify/', 'tmp/', 'test/', 'reports/', '.github/', 'scripts/', 'node_modules/']
for (const filePath of packPaths) {
  check(!forbiddenPrefixes.some((prefix) => filePath.startsWith(prefix)), `packed file must be excluded: ${filePath}`)
}
for (const entry of declared) {
  check(
    !/^(spike|verify|tmp|test|reports|\.github|scripts)\//.test(entry),
    `package.json "files" must not include: ${entry}`,
  )
}

// --- 3. vendor/shfmt checksums match the manifest ----------------------------
for (const [platform, binary] of Object.entries(shfmtManifest.binaries)) {
  const binaryPath = path.join(root, 'vendor/shfmt', binary.file)
  if (!existsSync(binaryPath)) {
    check(false, `vendor/shfmt binary missing: ${binary.file}`)
    continue
  }
  const digest = createHash('sha256').update(readFileSync(binaryPath)).digest('hex')
  check(digest === binary.sha256, `vendor/shfmt checksum mismatch for ${platform} (${binary.file})`)
}

// --- 4. typescript must remain a runtime dependency --------------------------
check(
  typeof pkg.dependencies?.typescript === 'string',
  'typescript must stay in "dependencies" (the AST analyzer requires it at runtime)',
)
check(pkg.devDependencies?.typescript === undefined, 'typescript must not be moved to "devDependencies"')

// --- report ------------------------------------------------------------------
for (const failure of failures) {
  console.error(`FAIL ${failure}`)
}
console.log(
  `Package check: ${failures.length === 0 ? 'PASS' : 'FAIL'} ` +
    `(${checks.length} checks, ${failures.length} failure${failures.length === 1 ? '' : 's'}; ` +
    `${packPaths.length} packed files).`,
)
process.exit(failures.length === 0 ? 0 : 1)
