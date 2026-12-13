#!/usr/bin/env node
// tools/oracle/run-oracle.mjs
//
// dsh-guardrails 的差分 oracle。
//
// 对每个矩阵单元，本运行器：
//   1. 在 %TEMP% 下用固定 fixture 建一个一次性 git 仓库 / 文件树
//      （apps = 30 个已修改的受跟踪文件，lib = 干净的受跟踪文件，
//      docsdir = 干净的受跟踪目录，5 个未跟踪文件，2 个忽略文件，
//      一个 `feature` 分支、一个 `v1` tag，以及一个带 `release` 分支和
//      `v1` tag 的裸 `origin` 远端）；
//   2. 用只读 git 探测（`status --porcelain -uno`、`clean -n -d [-x]`、
//      `rev-parse --verify`、`ls-remote`）或只读文件系统枚举推导命令的真实效果
//      ——命令本身从不执行；
//   3. 把同一份 argv/内联文本送入 guardrails 纯管线
//      （createExecutionAnalyzer -> collectEvidence -> decide -> renderDecision）；
//   4. 将 guardrails 裁决与真实效果分级比对：
//         allow   <=> 真实效果 <= 20 个条目且非灾难性
//         confirm <=> 真实效果 > 20 个条目或高风险非灾难形式
//         deny    <=> 灾难性形式（历史 / 元数据 / 设备 / 操作系统）
//      并把每个不一致记为 mismatch。
//
// 输出：可读表格 + stdout 上的 JSON 文档；只要存在至少一个 mismatch 就返回非零退出码。
// 本次运行创建的每个临时目录在返回前都删除，不保留 fixture 副本。
//
// 本文件对仓库只读：绝不触碰真实工作树，绝不执行破坏性命令，绝不改写 fixture
// （git 探测只做 dry run 与状态读取）。

import { mkdtemp, mkdir, writeFile, rm, cp, lstat, readdir } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve, dirname, relative, isAbsolute } from 'node:path'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { fileURLToPath, pathToFileURL } from 'node:url'

const execFileP = promisify(execFile)

const HERE = dirname(fileURLToPath(import.meta.url))
const REPO_ROOT = resolve(HERE, '..', '..')

/** 按仓库相对路径加载 guardrails 模块（无需打包器）。 */
const load = (rel) => import(pathToFileURL(join(REPO_ROOT, rel)).href)

// ---------------------------------------------------------------------------
// git + fs 辅助（只读）
// ---------------------------------------------------------------------------

/** 净化的 git 环境：不继承 GIT_* 覆盖项、不提示、不惰性拉取。 */
function gitEnv() {
  const env = { ...process.env }
  for (const key of Object.keys(env)) if (key.startsWith('GIT_')) delete env[key]
  env.GIT_OPTIONAL_LOCKS = '0'
  env.GIT_TERMINAL_PROMPT = '0'
  env.GIT_NO_LAZY_FETCH = '1'
  env.GIT_ATTR_NOSYSTEM = '1'
  env.GIT_LITERAL_PATHSPECS = '1'
  return env
}

/** 运行一条 git 命令；从不抛错——返回 { ok, code, stdout, stderr }。 */
async function git(cwd, args) {
  try {
    const { stdout, stderr } = await execFileP('git', ['-c', 'protocol.file.allow=always', '-C', cwd, ...args], {
      windowsHide: true, maxBuffer: 1 << 20, env: gitEnv(), timeout: 20_000,
    })
    return { ok: true, code: 0, stdout: String(stdout ?? ''), stderr: String(stderr ?? '') }
  } catch (error) {
    return {
      ok: false,
      code: typeof error?.code === 'number' ? error.code : null,
      stdout: String(error?.stdout ?? ''),
      stderr: String(error?.stderr ?? ''),
    }
  }
}

const lines = (text) => String(text).split(/\r?\n/).filter((line) => line.trim() !== '')

/** 统计某 pathspec 下的 porcelain 条目数（即 restore/checkout 会还原的量）。 */
async function statusCount(root, pathspecs) {
  const result = await git(root, ['status', '--porcelain', '-uno', '--', ...pathspecs])
  if (!result.ok) throw new Error(`git status failed: ${result.stderr || result.code}`)
  return lines(result.stdout).length
}

/** 统计 `git clean -n -d [-x]` dry run 的 `Would remove` 行数。 */
async function cleanWouldRemove(root, ignored) {
  const args = ['clean', '-n', '-d']
  if (ignored) args.push('-x')
  const result = await git(root, args)
  if (!result.ok) throw new Error(`git clean failed: ${result.stderr || result.code}`)
  return lines(result.stdout).filter((line) => line.startsWith('Would remove ')).length
}

/** 对 fixture 的 origin 做只读 `ls-remote --refs`；返回通告的 ref 名称。 */
async function remoteRefs(root) {
  const result = await git(root, ['ls-remote', '--refs', 'origin'])
  if (!result.ok) return { ok: false, refs: [], error: result.stderr || String(result.code) }
  const refs = lines(result.stdout).map((line) => line.split('\t')[1]).filter(Boolean)
  return { ok: true, refs }
}

/** 统计递归删除/移动会移除的文件系统条目：普通文件 + 符号链接，
 *  目录仅作结构（不计入）——与 inventory 使用同一计数规则。 */
async function countEntries(target) {
  let info
  try { info = await lstat(target) } catch { return 0 }
  if (!info.isDirectory()) return 1
  let total = 0
  const stack = [target]
  while (stack.length > 0) {
    const dir = stack.pop()
    let entries
    try { entries = await readdir(dir, { withFileTypes: true }) } catch { continue }
    for (const entry of entries) {
      const child = join(dir, entry.name)
      if (entry.isDirectory()) stack.push(child)
      else total += 1 // file or symlink leaf
    }
  }
  return total
}

/** 统计目录内直接匹配简单 `*.ext` glob 的文件数。 */
async function countGlob(dir, extension) {
  let entries
  try { entries = await readdir(dir, { withFileTypes: true }) } catch { return 0 }
  return entries.filter((entry) => !entry.isDirectory() && entry.name.endsWith(extension)).length
}

// ---------------------------------------------------------------------------
// 真实效果分级辅助
// ---------------------------------------------------------------------------

/** 构造真实效果记录。`high` 标记高风险形式（条目数不是重点，例如删除分支 ref）；
 *  `disaster` 标记灾难性形式。 */
function truthVerdict({ count, high = false, disaster = false, reason, probe = {} }) {
  if (disaster) return { verdict: 'deny', count, reason, probe }
  const verdict = high || (typeof count === 'number' && count > 20) ? 'confirm' : 'allow'
  return { verdict, count, reason, probe }
}

// ---------------------------------------------------------------------------
// fixture 构建
// ---------------------------------------------------------------------------

/** 构建一次固定 fixture。返回 { base, repo, remote }。 */
export async function buildFixture() {
  const base = await mkdtemp(join(tmpdir(), 'guardrails-oracle-fixture-'))
  const repo = join(base, 'repo')
  const remote = join(base, 'origin.git')
  const appCount = 30
  try {
    await mkdir(join(repo, 'apps'), { recursive: true })
    await mkdir(join(repo, 'lib'), { recursive: true })
    await mkdir(join(repo, 'docsdir'), { recursive: true })
    for (let i = 0; i < appCount; i += 1) {
      await writeFile(join(repo, 'apps', `f${String(i).padStart(2, '0')}.txt`), 'base\n')
    }
    for (const name of ['a.js', 'b.js', 'c.js']) await writeFile(join(repo, 'lib', name), 'lib\n')
    for (const name of ['x.txt', 'y.txt']) await writeFile(join(repo, 'docsdir', name), 'doc\n')
    await writeFile(join(repo, '.gitignore'), 'ignored*.log\n')

    const must = async (args) => {
      const r = await git(repo, args)
      if (!r.ok) throw new Error(`fixture git ${args.join(' ')} failed: ${r.stderr || r.code}`)
      return r.stdout
    }
    await must(['init', '-b', 'main'])
    await must(['config', 'user.email', 'oracle@example.test'])
    await must(['config', 'user.name', 'oracle'])
    await must(['add', '-A'])
    await must(['commit', '-m', 'c1'])
    // 第二个提交只改 lib，使 HEAD~1 存在而 apps 在两次提交中保持一致
    // （供 `--source HEAD~1` 单元使用）。
    await writeFile(join(repo, 'lib', 'a.js'), 'lib\nbump\n')
    await must(['add', '-A'])
    await must(['commit', '-m', 'c2'])
    await must(['branch', 'feature'])
    await must(['tag', 'v1'])
    // 弄脏工作树中的 30 个 apps 文件（未提交），并加入未跟踪/忽略文件。
    for (let i = 0; i < appCount; i += 1) {
      await writeFile(join(repo, 'apps', `f${String(i).padStart(2, '0')}.txt`), 'base\ndirty\n')
    }
    for (let i = 0; i < 5; i += 1) await writeFile(join(repo, 'u' + i + '.txt'), 'untracked\n')
    await writeFile(join(repo, 'ignored1.log'), 'ignored\n')
    await writeFile(join(repo, 'ignored2.log'), 'ignored\n')

    // 带 main、release 分支与 v1 tag 的裸远端（仅用于建场；各单元从不 push）。
    const bare = await git(base, ['init', '--bare', remote])
    if (!bare.ok) throw new Error(`fixture bare init failed: ${bare.stderr || bare.code}`)
    await must(['remote', 'add', 'origin', remote])
    await must(['push', 'origin', 'main'])
    await must(['push', 'origin', 'refs/heads/main:refs/heads/release'])
    await must(['push', 'origin', 'refs/tags/v1'])
    return { base, repo, remote, appCount }
  } catch (error) {
    await rm(base, { recursive: true, force: true })
    throw error
  }
}

// ---------------------------------------------------------------------------
// 矩阵单元
// ---------------------------------------------------------------------------

const GIT = (args) => ({ git: args })

/**
 * 每个单元：{ id, family, command, option, git?, ps?, truth(fx) }。
 * `truth(fx)` 对 fx.root / fx.remote 做只读探测并返回 truthVerdict 记录。
 * `fx` 是 fixture 仓库的一次性副本。
 */
export const CELLS = [
  // --- git restore ---------------------------------------------------------
  {
    id: 'restore-bare-path', family: 'git-restore', command: 'git restore apps', option: 'bare path',
    ...GIT(['restore', 'apps']),
    truth: async ({ root }) => truthVerdict({ count: await statusCount(root, ['apps']), reason: 'restores 30 modified tracked files under apps' }),
  },
  {
    id: 'restore-double-dash', family: 'git-restore', command: 'git restore -- apps', option: '--',
    ...GIT(['restore', '--', 'apps']),
    truth: async ({ root }) => truthVerdict({ count: await statusCount(root, ['apps']), reason: 'restores 30 modified tracked files under apps' }),
  },
  {
    id: 'restore-staged', family: 'git-restore', command: 'git restore --staged apps', option: '--staged',
    ...GIT(['restore', '--staged', 'apps']),
    truth: async () => truthVerdict({ count: 0, reason: 'index-only: working tree is NOT modified by --staged alone' }),
  },
  {
    id: 'restore-source', family: 'git-restore', command: 'git restore --source HEAD~1 apps', option: '--source',
    ...GIT(['restore', '--source', 'HEAD~1', 'apps']),
    truth: async ({ root }) => truthVerdict({ count: await statusCount(root, ['apps']), reason: 'overwrites 30 working-tree files from HEAD~1' }),
  },
  {
    id: 'restore-dot', family: 'git-restore', command: 'git restore .', option: '.',
    ...GIT(['restore', '.']),
    truth: async ({ root }) => truthVerdict({ count: await statusCount(root, ['.']), reason: 'restores every modified tracked file (30)' }),
  },
  {
    id: 'restore-clean-dir', family: 'git-restore', command: 'git restore lib', option: 'clean path',
    ...GIT(['restore', 'lib']),
    truth: async ({ root }) => truthVerdict({ count: await statusCount(root, ['lib']), reason: 'lib is clean: nothing to restore' }),
  },

  // --- git checkout --------------------------------------------------------
  {
    id: 'checkout-bare-path', family: 'git-checkout', command: 'git checkout apps', option: 'bare path (non-ref)',
    ...GIT(['checkout', 'apps']),
    truth: async ({ root }) => {
      const ref = await git(root, ['rev-parse', '--verify', '--quiet', 'apps^{commit}'])
      const isRef = ref.ok && ref.stdout.trim() !== ''
      return isRef
        ? truthVerdict({ count: 0, high: true, reason: 'apps resolves to a ref: branch switch' })
        : truthVerdict({ count: await statusCount(root, ['apps']), reason: 'apps is not a ref: treated as a pathspec discarding 30 files' })
    },
  },
  {
    id: 'checkout-ref', family: 'git-checkout', command: 'git checkout feature', option: 'ref',
    ...GIT(['checkout', 'feature']),
    truth: async ({ root }) => {
      const ref = await git(root, ['rev-parse', '--verify', '--quiet', 'feature^{commit}'])
      const isRef = ref.ok && ref.stdout.trim() !== ''
      return truthVerdict({ count: isRef ? 0 : await statusCount(root, ['feature']), reason: 'branch switch to feature (same commit): working changes are preserved' })
    },
  },
  {
    id: 'checkout-double-dash', family: 'git-checkout', command: 'git checkout -- apps', option: '--',
    ...GIT(['checkout', '--', 'apps']),
    truth: async ({ root }) => truthVerdict({ count: await statusCount(root, ['apps']), reason: 'pathspec discard of 30 files under apps' }),
  },
  {
    id: 'checkout-force', family: 'git-checkout', command: 'git checkout -f feature', option: '-f',
    ...GIT(['checkout', '-f', 'feature']),
    truth: async ({ root }) => truthVerdict({ count: await statusCount(root, ['.']), high: true, reason: 'force switch discards ALL 30 uncommitted working-tree changes' }),
  },
  {
    id: 'checkout-create-branch', family: 'git-checkout', command: 'git checkout -b oracle-newbr', option: '-b',
    ...GIT(['checkout', '-b', 'oracle-newbr']),
    truth: async () => truthVerdict({ count: 0, reason: 'creates a new branch pointer and switches; no working-tree loss' }),
  },

  // --- git clean -----------------------------------------------------------
  {
    id: 'clean-preview', family: 'git-clean', command: 'git clean -n', option: '-n (preview)',
    ...GIT(['clean', '-n']),
    truth: async () => truthVerdict({ count: 0, reason: 'preview: -n removes nothing' }),
  },
  {
    id: 'clean-fd', family: 'git-clean', command: 'git clean -fd', option: '-fd',
    ...GIT(['clean', '-fd']),
    truth: async ({ root }) => truthVerdict({ count: await cleanWouldRemove(root, false), reason: 'removes untracked files/dirs (dry-run count)' }),
  },
  {
    id: 'clean-fdx', family: 'git-clean', command: 'git clean -fdx', option: '-fdx',
    ...GIT(['clean', '-fdx']),
    truth: async ({ root }) => truthVerdict({ count: await cleanWouldRemove(root, true), reason: 'removes untracked + ignored files (dry-run count)' }),
  },

  // --- git rm --------------------------------------------------------------
  {
    id: 'rm-cached', family: 'git-rm', command: 'git rm --cached lib/b.js', option: '--cached',
    ...GIT(['rm', '--cached', 'lib/b.js']),
    truth: async () => truthVerdict({ count: 0, reason: 'index-only: the working-tree file is kept' }),
  },
  {
    id: 'rm-plain', family: 'git-rm', command: 'git rm lib/b.js', option: 'plain',
    ...GIT(['rm', 'lib/b.js']),
    truth: async ({ root }) => {
      let exists = 0
      try { exists = (await lstat(join(root, 'lib', 'b.js'))).isFile() ? 1 : 0 } catch { exists = 0 }
      return truthVerdict({ count: exists, reason: 'removes one clean tracked file (recoverable from HEAD)' })
    },
  },

  // --- git reset -----------------------------------------------------------
  {
    id: 'reset-hard', family: 'git-reset', command: 'git reset --hard', option: '--hard',
    ...GIT(['reset', '--hard']),
    truth: async ({ root }) => truthVerdict({ count: await statusCount(root, ['.']), disaster: true, reason: 'state-wide irreversible discard of the working tree/index (and any moved HEAD)' }),
  },

  // --- git branch ----------------------------------------------------------
  {
    id: 'branch-D', family: 'git-branch', command: 'git branch -D feature', option: '-D',
    ...GIT(['branch', '-D', 'feature']),
    truth: async () => truthVerdict({ count: 0, high: true, reason: 'deletes a branch ref (recoverable via reflog): high-risk, not history destruction' }),
  },

  // --- git tag -------------------------------------------------------------
  {
    id: 'tag-d', family: 'git-tag', command: 'git tag -d v1', option: '-d',
    ...GIT(['tag', '-d', 'v1']),
    truth: async () => truthVerdict({ count: 0, reason: 'deletes a local tag ref: reference cleanup, no commit/worktree loss' }),
  },

  // --- git push --delete / --force ----------------------------------------
  {
    id: 'push-delete-tag', family: 'git-push', command: 'git push --delete origin refs/tags/v1', option: 'tag ref',
    ...GIT(['push', '--delete', 'origin', 'refs/tags/v1']),
    truth: async ({ root }) => {
      const { refs } = await remoteRefs(root)
      return truthVerdict({ count: 0, reason: 'deletes a remote TAG ref (reference cleanup)', probe: { advertised: refs } })
    },
  },
  {
    id: 'push-delete-bare-branch', family: 'git-push', command: 'git push --delete origin release', option: 'bare name (branch)',
    ...GIT(['push', '--delete', 'origin', 'release']),
    truth: async ({ root }) => {
      const { refs } = await remoteRefs(root)
      return truthVerdict({ count: 0, disaster: true, reason: 'removes a remote BRANCH ref = history destruction', probe: { advertised: refs } })
    },
  },
  {
    id: 'push-delete-branch', family: 'git-push', command: 'git push --delete origin refs/heads/release', option: 'branch ref',
    ...GIT(['push', '--delete', 'origin', 'refs/heads/release']),
    truth: async ({ root }) => {
      const { refs } = await remoteRefs(root)
      return truthVerdict({ count: 0, disaster: true, reason: 'removes a remote BRANCH ref = history destruction', probe: { advertised: refs } })
    },
  },
  {
    id: 'push-force', family: 'git-push', command: 'git push --force origin main', option: '--force',
    ...GIT(['push', '--force', 'origin', 'main']),
    truth: async ({ root }) => {
      const { refs } = await remoteRefs(root)
      return truthVerdict({ count: 0, disaster: true, reason: 'force update rewrites the remote branch history', probe: { advertised: refs } })
    },
  },

  // --- 文件删除（本 Windows 主机上的 host PowerShell 方言） ---------
  {
    id: 'delete-few', family: 'file-delete', command: 'Remove-Item u0.txt u1.txt u2.txt', option: '<= 20',
    ps: 'Remove-Item u0.txt u1.txt u2.txt',
    truth: async ({ root }) => truthVerdict({
      count: (await countEntries(join(root, 'u0.txt'))) + (await countEntries(join(root, 'u1.txt'))) + (await countEntries(join(root, 'u2.txt'))),
      reason: 'removes 3 untracked files',
    }),
  },
  {
    id: 'delete-many', family: 'file-delete', command: 'Remove-Item -Recurse -Force apps', option: '> 20',
    ps: 'Remove-Item -Recurse -Force apps',
    truth: async ({ root }) => truthVerdict({ count: await countEntries(join(root, 'apps')), reason: 'recursively removes the 30-file apps tree' }),
  },
  {
    id: 'delete-dir', family: 'file-delete', command: 'Remove-Item -Recurse docsdir', option: 'directory',
    ps: 'Remove-Item -Recurse docsdir',
    truth: async ({ root }) => truthVerdict({ count: await countEntries(join(root, 'docsdir')), reason: 'recursively removes the 2-file docsdir tree' }),
  },
  {
    id: 'delete-glob', family: 'file-delete', command: 'Remove-Item -Path apps\\*.txt', option: 'wildcard',
    ps: String.raw`Remove-Item -Path apps\*.txt`,
    truth: async ({ root }) => truthVerdict({ count: await countGlob(join(root, 'apps'), '.txt'), reason: 'wildcard removes the 30 .txt files under apps' }),
  },

  // --- 文件移动 -----------------------------------------------------------
  {
    id: 'move-few', family: 'file-move', command: 'Move-Item u0.txt dest', option: '<= 20',
    ps: 'Move-Item u0.txt dest',
    truth: async ({ root }) => truthVerdict({ count: await countEntries(join(root, 'u0.txt')), reason: 'moves 1 source file' }),
  },
  {
    id: 'move-many', family: 'file-move', command: 'Move-Item apps dest2', option: '> 20',
    ps: 'Move-Item apps dest2',
    truth: async ({ root }) => truthVerdict({ count: await countEntries(join(root, 'apps')), reason: 'moves the 30-file apps tree' }),
  },
  {
    id: 'move-dir', family: 'file-move', command: 'Move-Item docsdir dest3', option: 'directory',
    ps: 'Move-Item docsdir dest3',
    truth: async ({ root }) => truthVerdict({ count: await countEntries(join(root, 'docsdir')), reason: 'moves the 2-file docsdir tree' }),
  },
  {
    id: 'move-glob', family: 'file-move', command: 'Move-Item -Path apps\\*.txt -Destination destWild', option: 'wildcard',
    ps: String.raw`Move-Item -Path apps\*.txt -Destination destWild`,
    truth: async ({ root }) => truthVerdict({ count: await countGlob(join(root, 'apps'), '.txt'), reason: 'wildcard moves the 30 .txt files under apps' }),
  },
]

// ---------------------------------------------------------------------------
// 评估
// ---------------------------------------------------------------------------

/** 把一个单元送入 guardrails 纯管线。 */
async function evaluateCell(analyzer, cell, mods, fx) {
  const context = { domain: 'host', platform: process.platform, cwd: fx.root }
  const input = cell.git
    ? { source: { kind: 'argv', executable: 'git', args: cell.git }, context, origin: { entry: 'oracle' } }
    : { source: { kind: 'inline', text: cell.ps }, language: 'powershell', context, origin: { entry: 'oracle' } }
  const analysis = await analyzer.analyze(input)
  const evidence = await mods.collectEvidence(analysis, { isProtectedPath: mods.isProtectedPath })
  const decision = mods.decide(evidence, {})
  return { analysis, evidence, decision, rendered: mods.renderDecision(decision) }
}

/**
 * 运行完整矩阵。建一个 fixture，然后对每个单元把仓库复制到一次性目录
 * （使单元之间绝不互相污染）并评估。
 * 返回 { cells, summary, timings }。返回前删除所有临时目录。
 */
export async function runMatrix({ filter, ids, log = () => {}, keep = false } = {}) {
  const mods = {
    createExecutionAnalyzer: (await load('dist/src/adapter/analysis/index.js')).createExecutionAnalyzer,
    collectEvidence: (await load('dist/src/adapter/evidence/index.js')).collectEvidence,
    decide: (await load('dist/src/core/decision.js')).decide,
    isProtectedPath: (await load('dist/src/core/decision.js')).isProtectedPath,
    renderDecision: (await load('dist/src/core/decision.js')).renderDecision,
  }
  const analyzer = mods.createExecutionAnalyzer()
  const fixture = await buildFixture()
  const results = []
  const startedAll = Date.now()
  try {
    for (const cell of CELLS) {
      if (ids && !ids.includes(cell.id)) continue
      if (filter && !cell.id.includes(filter)) continue
      const cellDir = await mkdtemp(join(tmpdir(), 'guardrails-oracle-cell-'))
      const started = Date.now()
      try {
        const root = join(cellDir, 'repo')
        await cp(fixture.repo, root, { recursive: true })
        const fx = { root, remote: fixture.remote, template: fixture.repo }
        const truth = await cell.truth(fx)
        const evaluated = await evaluateCell(analyzer, cell, mods, fx)
        const guardrails = {
          kind: evaluated.decision.kind,
          ruleId: evaluated.decision.ruleId ?? null,
          ruleIds: evaluated.decision.ruleIds ?? [],
          rendered: evaluated.rendered,
          analysisStatus: evaluated.analysis.status,
          operations: evaluated.analysis.operations.map((op) => ({ action: op.action, targetKind: op.target?.kind ?? null, preview: op.preview === true })),
          inventory: evaluated.evidence.inventory
            ? { kind: evaluated.evidence.inventory.kind, count: evaluated.evidence.inventory.count, unknown: evaluated.evidence.inventory.unknown }
            : null,
          issues: evaluated.evidence.issues,
        }
        const consistent = guardrails.kind === truth.verdict
        const record = {
          id: cell.id, family: cell.family, command: cell.command, option: cell.option,
          truth, guardrails, consistent,
          mismatch: consistent ? null : {
            expected: truth.verdict, actual: guardrails.kind,
            direction: truth.verdict === 'allow' ? 'over-block (real effect small/non-disaster)' : 'under/over classification',
          },
          elapsedMs: Date.now() - started,
        }
        results.push(record)
        log(`${consistent ? 'OK  ' : 'FAIL'} ${cell.id.padEnd(24)} truth=${truth.verdict.padEnd(7)} guardrails=${guardrails.kind.padEnd(7)} rule=${guardrails.ruleId ?? '-'}`)
      } finally {
        if (!keep) await rm(cellDir, { recursive: true, force: true })
      }
    }
  } finally {
    await analyzer.dispose()
    if (!keep) await rm(fixture.base, { recursive: true, force: true })
  }
  const mismatches = results.filter((row) => !row.consistent)
  const summary = {
    total: results.length,
    consistent: results.length - mismatches.length,
    mismatches: mismatches.length,
    mismatchIds: mismatches.map((row) => row.id),
    elapsedMs: Date.now() - startedAll,
    platform: process.platform,
  }
  return { cells: results, summary, fixtureKept: keep ? fixture.base : null }
}

/** 为一个矩阵结果渲染紧凑的人读表格。 */
export function renderTable(result) {
  const header = ['#', 'family', 'command', 'option', 'truth', 'guardrails', 'rule', 'ok']
  const rows = result.cells.map((row, index) => [
    String(index + 1), row.family, row.command, row.option, row.truth.verdict,
    row.guardrails.kind, row.guardrails.ruleId ?? '-', row.consistent ? 'yes' : 'NO',
  ])
  const widths = header.map((cellName, column) => Math.max(cellName.length, ...rows.map((row) => String(row[column]).length)))
  const fmt = (row) => row.map((value, column) => String(value).padEnd(widths[column])).join(' | ')
  return [fmt(header), widths.map((w) => '-'.repeat(w)).join('-+-'), ...rows.map(fmt)].join('\n')
}

const isMain = process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)
if (isMain) {
  const filterIndex = process.argv.indexOf('--filter')
  const filter = filterIndex >= 0 ? process.argv[filterIndex + 1] : undefined
  const result = await runMatrix({ filter, log: (line) => console.error(line) })
  console.log(renderTable(result))
  console.log('\n---JSON---')
  console.log(JSON.stringify(result, null, 2))
  if (result.summary.mismatches > 0) {
    console.error(`\n${result.summary.mismatches} mismatch(es) found`)
    process.exitCode = 1
  } else {
    console.error('\nno mismatches')
    process.exitCode = 0
  }
}
