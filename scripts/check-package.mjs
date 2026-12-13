// 包清单与发布产物检查。
//
// 守护 `pnpm pack`/`pnpm publish` 依赖的 bundle 契约：
//   1. 每个 `exports` 目标都解析到真实文件（含 `*` 通配）；
//   2. 实际打包的文件与声明的 `files` 列表一致，且排除绝不应发布的源码
//      （spike/、verify/、tmp/、test/、docs/ 维护档等）；
//   3. vendor 的 shfmt 二进制与其清单里的校验和一致；
//   4. `typescript` 保持为运行时依赖（AST 分析器会在运行时加载它）；
//   5. 发布包只含用户必要文档（README/LICENSE/CHANGELOG）；维护档、历史变更与
//      验证快照（docs/decisions、docs/verification、docs/technical-details 等）不进包；
//      包内 markdown 的相对链接必须解析到包内文件，避免产物断链。
//
// 本检查只读：`pnpm pack --dry-run` 不会写出 tarball。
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

// --- 1. exports 目标必须存在 -------------------------------------------------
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

// --- 2. 打包文件与声明的 `files` 列表一致 ------------------------------------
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
// 发布的 bundle 只在 dist/ 下交付编译产物；运行时资源由 scripts/build.mjs
// 复制到编译后的代码旁边。
const requiredInPack = [
  'dist/index.js',
  'dist/src/client/settings.js',
  'dist/src/adapter/parsers/powershell-helper.ps1',
  'dist/src/adapter/analysis/program/python-ast-helper.py',
  'cordis.patch.yml',
  'icon.svg',
  'CHANGELOG.md',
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

// pack 不得泄漏源码：src/ 下的 TypeScript、spike/ 目录或任何 .ts 文件。
const leakedSources = packPaths.filter(
  (filePath) => filePath.startsWith('src/') || filePath.startsWith('spike/') || /\.ts$/.test(filePath),
)
check(leakedSources.length === 0, `packed file must not leak sources: ${leakedSources.join(', ')}`)

const forbiddenPrefixes = [
  'spike/',
  'verify/',
  'tmp/',
  'test/',
  'reports/',
  'docs/',
  '.github/',
  'scripts/',
  'node_modules/',
]
for (const filePath of packPaths) {
  check(!forbiddenPrefixes.some((prefix) => filePath.startsWith(prefix)), `packed file must be excluded: ${filePath}`)
}
for (const entry of declared) {
  check(
    !/^(spike|verify|tmp|test|reports|docs|\.github|scripts)\//.test(entry),
    `package.json "files" must not include: ${entry}`,
  )
}

// --- 5. 发布包只含用户必要文档；包内 markdown 的相对链接必须解析到包内文件 ---------
// 用户面向的文档只有根目录 README（由 npm 自动包含）、LICENSE 与显式声明的
// CHANGELOG.md；维护档（docs/decisions、docs/verification 等）不进包。任何随包
// markdown 的相对链接都必须指向包内文件，否则发布产物会出现断链。
const shippedMarkdown = packPaths.filter((filePath) => filePath.endsWith('.md'))
const packPathSet = new Set(packPaths)
for (const mdPath of shippedMarkdown) {
  const abs = path.join(root, mdPath)
  if (!existsSync(abs)) continue
  const text = readFileSync(abs, 'utf8')
  const linkRe = /\[[^\]]*\]\(([^)]+)\)/g
  let match
  while ((match = linkRe.exec(text))) {
    let target = match[1].trim()
    if (/^(https?:|mailto:|#)/.test(target)) continue
    target = decodeURIComponent(target.split('#')[0])
    if (!target) continue
    const resolved = path.posix.normalize(path.posix.join(path.posix.dirname(mdPath), target))
    check(
      packPathSet.has(resolved),
      `shipped markdown link target is not in the package (would be broken for package users): ${mdPath} -> ${target}`,
    )
  }
}

// --- 3. vendor/shfmt 校验和与清单一致 ----------------------------------------
for (const [platform, binary] of Object.entries(shfmtManifest.binaries)) {
  const binaryPath = path.join(root, 'vendor/shfmt', binary.file)
  if (!existsSync(binaryPath)) {
    check(false, `vendor/shfmt binary missing: ${binary.file}`)
    continue
  }
  const digest = createHash('sha256').update(readFileSync(binaryPath)).digest('hex')
  check(digest === binary.sha256, `vendor/shfmt checksum mismatch for ${platform} (${binary.file})`)
}

// --- 4. typescript 必须保持为运行时依赖 --------------------------------------
check(
  typeof pkg.dependencies?.typescript === 'string',
  'typescript must stay in "dependencies" (the AST analyzer requires it at runtime)',
)
check(pkg.devDependencies?.typescript === undefined, 'typescript must not be moved to "devDependencies"')

// --- 汇总输出 ----------------------------------------------------------------
for (const failure of failures) {
  console.error(`FAIL ${failure}`)
}
console.log(
  `Package check: ${failures.length === 0 ? 'PASS' : 'FAIL'} ` +
    `(${checks.length} checks, ${failures.length} failure${failures.length === 1 ? '' : 's'}; ` +
    `${packPaths.length} packed files).`,
)
process.exit(failures.length === 0 ? 0 : 1)
