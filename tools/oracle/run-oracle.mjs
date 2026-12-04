#!/usr/bin/env node
// tools/oracle/run-oracle.mjs
//
// Differential oracle for dsh-guardrails.
//
// For every matrix cell this runner:
//   1. builds a ONE-SHOT git repository / file tree under %TEMP% with a fixed
//      fixture (apps = 30 modified tracked files, lib = clean tracked files,
//      docsdir = clean tracked dir, 5 untracked files, 2 ignored files, a
//      `feature` branch, a `v1` tag and a bare `origin` remote with a `release`
//      branch and the `v1` tag);
//   2. derives the REAL effect the command would have using read-only git probes
//      (`status --porcelain -uno`, `clean -n -d [-x]`, `rev-parse --verify`,
//      `ls-remote`) or read-only filesystem enumeration — the command itself is
//      NEVER executed;
//   3. feeds the SAME argv/inline text through the guardrails pure pipeline
//      (createExecutionAnalyzer -> collectEvidence -> decide -> renderDecision);
//   4. compares the guardrails verdict with the real-effect classification:
//         allow   <=> real effect <= 20 entries and not catastrophic
//         confirm <=> real effect > 20 entries or a high-risk non-catastrophic form
//         deny    <=> a catastrophic (history / metadata / device / OS) form
//      and records every disagreement as a mismatch.
//
// Output: a readable table + a JSON document on stdout, and a non-zero exit code
// when at least one mismatch is found. Every temp directory this run creates is
// removed before it returns; no copy of the fixture is kept.
//
// This file is read-only with respect to the repository: it never touches the
// real working tree, never executes a destructive command, and never mutates a
// fixture (git probes are dry runs and status reads only).

import { mkdtemp, mkdir, writeFile, rm, cp, lstat, readdir } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve, dirname, relative, isAbsolute } from 'node:path'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { fileURLToPath, pathToFileURL } from 'node:url'

const execFileP = promisify(execFile)

const HERE = dirname(fileURLToPath(import.meta.url))
const REPO_ROOT = resolve(HERE, '..', '..')

/** Load a guardrails module by its repo-relative path (no bundler needed). */
const load = (rel) => import(pathToFileURL(join(REPO_ROOT, rel)).href)

// ---------------------------------------------------------------------------
// git + fs helpers (read-only)
// ---------------------------------------------------------------------------

/** Sanitized git environment: no inherited GIT_* override, no prompts, no lazy fetches. */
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

/** Run one git command; never throws — returns { ok, code, stdout, stderr }. */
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

/** Count the porcelain entries under a pathspec (what a restore/checkout would revert). */
async function statusCount(root, pathspecs) {
  const result = await git(root, ['status', '--porcelain', '-uno', '--', ...pathspecs])
  if (!result.ok) throw new Error(`git status failed: ${result.stderr || result.code}`)
  return lines(result.stdout).length
}

/** Count `Would remove` lines of a `git clean -n -d [-x]` dry run. */
async function cleanWouldRemove(root, ignored) {
  const args = ['clean', '-n', '-d']
  if (ignored) args.push('-x')
  const result = await git(root, args)
  if (!result.ok) throw new Error(`git clean failed: ${result.stderr || result.code}`)
  return lines(result.stdout).filter((line) => line.startsWith('Would remove ')).length
}

/** Read-only `ls-remote --refs` of the fixture's origin; returns the advertised ref names. */
async function remoteRefs(root) {
  const result = await git(root, ['ls-remote', '--refs', 'origin'])
  if (!result.ok) return { ok: false, refs: [], error: result.stderr || String(result.code) }
  const refs = lines(result.stdout).map((line) => line.split('\t')[1]).filter(Boolean)
  return { ok: true, refs }
}

/** Count filesystem entries a recursive delete/move would remove: regular files + symlinks,
 *  directories are structural (not counted) — the same counting rule the inventory uses. */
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

/** Count files matching a simple `*.ext` glob directly inside a directory. */
async function countGlob(dir, extension) {
  let entries
  try { entries = await readdir(dir, { withFileTypes: true }) } catch { return 0 }
  return entries.filter((entry) => !entry.isDirectory() && entry.name.endsWith(extension)).length
}

// ---------------------------------------------------------------------------
// truth classification helpers
// ---------------------------------------------------------------------------

/** Build a truth record. `high` marks a high-risk form whose entry count is not the
 *  point (e.g. a branch-ref deletion); `disaster` marks a catastrophic form. */
function truthVerdict({ count, high = false, disaster = false, reason, probe = {} }) {
  if (disaster) return { verdict: 'deny', count, reason, probe }
  const verdict = high || (typeof count === 'number' && count > 20) ? 'confirm' : 'allow'
  return { verdict, count, reason, probe }
}

// ---------------------------------------------------------------------------
// fixture builder
// ---------------------------------------------------------------------------

/** Build the fixed fixture once. Returns { base, repo, remote }. */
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
    // Second commit touches only lib, so HEAD~1 exists while apps is identical in
    // both commits (used by the `--source HEAD~1` cell).
    await writeFile(join(repo, 'lib', 'a.js'), 'lib\nbump\n')
    await must(['add', '-A'])
    await must(['commit', '-m', 'c2'])
    await must(['branch', 'feature'])
    await must(['tag', 'v1'])
    // Dirty the 30 apps files in the working tree (uncommitted) and add untracked/ignored files.
    for (let i = 0; i < appCount; i += 1) {
      await writeFile(join(repo, 'apps', `f${String(i).padStart(2, '0')}.txt`), 'base\ndirty\n')
    }
    for (let i = 0; i < 5; i += 1) await writeFile(join(repo, 'u' + i + '.txt'), 'untracked\n')
    await writeFile(join(repo, 'ignored1.log'), 'ignored\n')
    await writeFile(join(repo, 'ignored2.log'), 'ignored\n')

    // Bare remote with main, a release branch and the v1 tag (setup only; cells never push).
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
// matrix cells
// ---------------------------------------------------------------------------

const GIT = (args) => ({ git: args })

/**
 * Every cell: { id, family, command, option, git?, ps?, truth(fx) }.
 * `truth(fx)` uses read-only probes against fx.root / fx.remote and returns a
 * truthVerdict record. `fx` is a throwaway copy of the fixture repo.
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

  // --- file deletion (host PowerShell dialect on this Windows host) ---------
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

  // --- file move -----------------------------------------------------------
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
// evaluation
// ---------------------------------------------------------------------------

/** Feed one cell through the guardrails pure pipeline. */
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
 * Run the full matrix. Builds one fixture, then for each cell copies the repo to a
 * throwaway directory (so a cell can never contaminate another) and evaluates it.
 * Returns { cells, summary, timings }. Removes all temp directories before returning.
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

/** Render a compact human table for one matrix result. */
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
