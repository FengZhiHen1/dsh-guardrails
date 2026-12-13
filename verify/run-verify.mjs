// 源码验证从不启动 DSH 实例，也不改动部署 HOME。
// 实时激活、UI 与启动证据另行记录。
import { spawnSync } from 'node:child_process'
import { existsSync } from 'node:fs'
import { readdir } from 'node:fs/promises'
import { fileURLToPath } from 'node:url'
import path from 'node:path'

const root = fileURLToPath(new URL('../', import.meta.url))
let failures = 0
function run(args) {
  const result = spawnSync(process.execPath, args, { cwd: root, stdio: 'inherit', timeout: 120000 })
  if (result.error) throw result.error
  if (result.status !== 0) failures += 1
}
async function syntax(directory) {
  for (const entry of await readdir(path.join(root, directory), { withFileTypes: true })) {
    const relative = path.join(directory, entry.name)
    if (entry.isDirectory()) await syntax(relative)
    // TypeScript 源码（.ts）由 `pnpm typecheck`（tsc）校验：`node --check`
    // 无法解析它们。这里只对已产出/手写的 JavaScript 做语法检查。
    else if (/\.(?:mjs|js)$/.test(entry.name)) run(['--check', relative])
  }
}

/** 运行一个测试组，回显其输出，并返回解析到的 `tests N` 计数。
 * 缺失计数或计数为零都算失败（fail-closed）。 */
function runGroup(label, files) {
  const result = spawnSync(process.execPath, ['--test', ...files], { cwd: root, encoding: 'utf8', timeout: 300000 })
  if (result.error) throw result.error
  if (result.stdout) process.stdout.write(result.stdout)
  if (result.stderr) process.stderr.write(result.stderr)
  if (result.status !== 0) failures += 1
  const output = `${result.stdout ?? ''}\n${result.stderr ?? ''}`
  const match = /(?:^|\n)\s*(?:ℹ\s*)?tests\s+(\d+)/.exec(output)
  if (!match) {
    failures += 1
    console.error(`Could not parse a test count for ${label}; treating as failure.`)
    return 0
  }
  const count = Number(match[1])
  if (!(count > 0)) {
    failures += 1
    console.error(`No test cases ran for ${label}.`)
  }
  return count
}

// 根入口是 TypeScript（index.ts），由 `pnpm typecheck`（tsc）校验；
// `node --check` 无法解析它，因此这里只检查遗留的 JavaScript 树。
await syntax('src')
// 测试套件从 dist/ 导入编译后的 bundle；构建它是前置条件
// （`verify` npm 脚本会先跑 `build`）。fail-closed，避免为每个套件报出
// 令人困惑的 module-not-found。
if (!existsSync(path.join(root, 'dist', 'index.js'))) {
  failures += 1
  console.error('dist/index.js is missing; run `pnpm build` before `pnpm verify`.')
}
if (!process.argv.includes('--syntax-only')) {
  const collect = async (directory) => (await readdir(path.join(root, directory), { withFileTypes: true }))
    .filter((entry) => entry.isFile() && /\.test\.mjs$/.test(entry.name))
    .map((entry) => path.join(directory, entry.name))
  const core = await collect('test')
  const acceptance = await collect('test/acceptance')
  const oracle = await collect('test/oracle')
  console.log(`Test suites: core=${core.length}, acceptance=${acceptance.length}, oracle=${oracle.length}`)
  if (core.length === 0 || acceptance.length === 0 || oracle.length === 0) {
    failures += 1
    console.error('Verification must include core, acceptance and oracle test suites.')
  }
  const coreCases = runGroup('core', core)
  const acceptanceCases = runGroup('acceptance', acceptance)
  const oracleCases = runGroup('oracle', oracle)
  const total = coreCases + acceptanceCases + oracleCases
  console.log(`Test cases: core=${coreCases}, acceptance=${acceptanceCases}, oracle=${oracleCases}, total=${total}`)
  if (!(total > 0)) {
    failures += 1
    console.error('Verification must execute at least one test case in total.')
  }
}
console.log(`Source verification: ${failures ? 'FAIL' : 'PASS'}. No instance started; live deployment gate is separate.`)
process.exitCode = failures ? 1 : 0
