// Source verification never starts a DSH instance or changes a deployment HOME.
// Live activation, UI and startup evidence are recorded separately.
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
    // TypeScript sources (.ts) are validated by `pnpm typecheck` (tsc): `node --check`
    // cannot parse them. Only emitted/hand-written JavaScript is syntax-checked here.
    else if (/\.(?:mjs|js)$/.test(entry.name)) run(['--check', relative])
  }
}

/** Run one test group, echo its output, and return the parsed `tests N` count.
 * A missing count or a zero count is a failure (fail-closed). */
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

// Root entry is TypeScript (index.ts) and is validated by `pnpm typecheck` (tsc);
// `node --check` cannot parse it, so only the legacy JavaScript tree is checked here.
await syntax('src')
// The test suites import the compiled bundle from dist/; building it is a prerequisite
// (the `verify` npm script runs `build` first). Fail closed rather than reporting a
// confusing module-not-found for every suite.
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
