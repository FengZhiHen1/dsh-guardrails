// 保护路径匹配的发布门禁基准：比较两个独立构建的包根。
//
// 用法：
//   node verify/bench-path-protection.mjs <oldPackageRoot> <newPackageRoot>
//
// 两个根都必须包含已构建的 dist/src/core/decision.js 与
// dist/src/adapter/evidence/index.js。脚本在临时目录创建 120 个合成文件，
// 每轮 240 次匹配；先做 2 次预热，再交替运行 7 次并取中位数。旧实现通过
// isProtectedPath 逐路径规范化，新实现通过 prepareProtection 每轮构造一次。
// 输出为带 node、platform、样本数和毫秒中位数的 JSON 行，不启动 DSH 实例。
import assert from 'node:assert/strict'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { pathToFileURL } from 'node:url'

const [oldRoot, newRoot] = process.argv.slice(2)
if (!oldRoot || !newRoot) throw new Error('usage: node verify/bench-path-protection.mjs <oldPackageRoot> <newPackageRoot>')
const load = async (root, relative) => import(pathToFileURL(path.join(path.resolve(root), relative)).href)
const oldPolicy = await load(oldRoot, 'dist/src/core/decision.js')
const oldEvidence = await load(oldRoot, 'dist/src/adapter/evidence/index.js')
const newPolicy = await load(newRoot, 'dist/src/core/decision.js')
const newEvidence = await load(newRoot, 'dist/src/adapter/evidence/index.js')
assert.equal(oldPolicy.prepareProtection, undefined, '旧包不应导出 prepareProtection')
assert.equal(typeof newPolicy.prepareProtection, 'function', '新包必须导出 prepareProtection')

const fixture = await mkdtemp(path.join(tmpdir(), 'guardrails-path-bench-'))
try {
  const files = Array.from({ length: 120 }, (_, index) => path.join(fixture, `sample-${index}.txt`))
  await Promise.all(files.map((file) => writeFile(file, 'x')))
  const context = { domain: 'host', cwd: fixture, platform: process.platform }
  const analysis = {
    status: 'complete',
    operations: files.map((file) => ({
      action: 'read-content',
      target: { kind: 'exact', paths: [file] },
      context,
      recursive: false,
      condition: 'certain',
      preview: false,
    })),
    gaps: [],
    candidates: [],
  }
  const series = Array.from({ length: 1000 }, (_, index) => files[index % files.length])
  const median = (values) => values.slice().sort((a, b) => a - b)[3].toFixed(2)

  for (const size of [0, 64, 512]) {
    const policy = {
      sensitiveFiles: Array.from({ length: size }, (_, index) =>
        index % 41 === 0 && index < 120 ? files[index] : path.join(fixture, `absent-${index}.txt`),
      ),
    }
    const results = [[], [], [], []]
    let before = 0
    let matched = 0
    for (let iteration = -2; iteration < 7; iteration += 1) {
      const evidence = []
      const outcomes = []
      before = 0
      matched = 0
      for (const variant of iteration % 2 === 0 ? [0, 1] : [1, 0]) {
        let view
        const prepared = variant ? newPolicy.prepareProtection(policy, process.platform) : undefined
        const started = performance.now()
        outcomes[variant] = series.map((file) =>
          variant ? prepared.matches(file) : oldPolicy.isProtectedPath(file, policy, process.platform),
        )
        const matcherMs = performance.now() - started
        const options = {
          platform: process.platform,
          policy,
          isProtectedPath: variant
            ? (value) => {
                matched += 1
                return view.matches(value)
              }
            : (...args) => {
                before += 1
                return oldPolicy.isProtectedPath(...args)
              },
        }
        // variant=1 的视图在收集前构造一次，供逐路径复用。
        if (variant) view = prepared
        const evidenceStarted = performance.now()
        evidence[variant] = await (variant ? newEvidence : oldEvidence).collectEvidence(analysis, options)
        const evidenceMs = performance.now() - evidenceStarted
        if (iteration >= 0) {
          results[variant].push(matcherMs)
          results[variant + 2].push(evidenceMs)
        }
      }
      assert.deepEqual(outcomes[0], outcomes[1], `size=${size}: 匹配结果不一致`)
      assert.deepEqual(evidence[0].protectedHits, evidence[1].protectedHits, `size=${size}: protectedHits 不一致`)
      assert.deepEqual(evidence[0].issues, evidence[1].issues, `size=${size}: issues 不一致`)
      assert.equal(evidence[0].issues.length, 0, `size=${size}: 合成 fixture 不应产生 issue`)
      assert.equal(before, matched, `size=${size}: 两版本匹配调用次数不同`)
      assert.equal(matched, 240, `size=${size}: 每轮应有 240 次匹配`)
    }
    console.log(
      JSON.stringify({
        size,
        rounds: 7,
        series: series.length,
        medianMs: results.map((values) => median(values)),
        matchesPerRound: matched,
        node: process.version,
        platform: process.platform,
      }),
    )
  }
} finally {
  await rm(fixture, { recursive: true, force: true })
}
