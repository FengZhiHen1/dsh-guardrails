// 领域包启停的端到端集成测试（真实分析器 + 真实 decide）。
//
// 这些测试用**真实的分析器 + 真实的 decide**证明可选领域包的启停真正改变“操作事实 +
// 最终裁决”，而不是只断言配置对象：
//
//   - 领域包停用（如 Standard）→ 该包的增量分析不产出事实，形态回到既有处理器的
//     默认行为（放行）；
//   - 领域包启用（如 Extended）→ 增量分析产出删除事实，`decide` 将其确认为
//     `data.delete.dynamic`。
//
// 同时证明：既有默认覆盖（terraform destroy / pulumi stack rm）不因包停用被移除；
// 调用级配置热更新（同一分析器实例、不同调用不同包集合）逐次生效；审批后复查读取
// “当前最新有效配置”并以其重跑分析；旧版扁平配置迁移后仍不启用任何可选包。

import assert from 'node:assert/strict'
import test from 'node:test'

import { Config, resolveProfileConfig } from '../dist/src/adapter/host.js'
import { decide, normalizePolicy, renderDecision } from '../dist/src/core/decision.js'
import { KNOWN_DOMAIN_PACKS, migrateLegacyConfig } from '../dist/src/core/presets.js'
import { createExecutionAnalyzer } from '../dist/src/adapter/analysis/index.js'
import { matchPilotCommand } from '../dist/src/adapter/analysis/native/dispatch.js'
import { installGate } from '../dist/src/adapter/dsh-gate.js'

const ANALYSIS_CONTEXT = { domain: 'host', cwd: process.cwd(), platform: process.platform }
const EMPTY_INVENTORY = { kind: 'exact', count: 0, files: [], links: [], directories: [], roots: [], unknown: [] }

const analyzer = createExecutionAnalyzer()
test.after(() => analyzer.dispose())

/** 一次真实分析 + 真实判定；返回操作事实与最终裁决，作为端到端证据。 */
async function analyzeAndDecide(program, args, domainPacks) {
  const analysis = await analyzer.analyze(
    { source: { kind: 'argv', executable: program, args }, language: 'unknown', context: ANALYSIS_CONTEXT, origin: { entry: 'domain-pack-e2e' } },
    { domainPacks },
  )
  const decision = decide(
    {
      analysisStatus: analysis.status,
      operations: analysis.operations,
      candidates: analysis.candidates,
      gaps: analysis.gaps,
      identities: [],
      inventory: EMPTY_INVENTORY,
      protectedHits: [],
      exemptions: [],
      issues: [],
    },
    {},
  )
  const deletes = (analysis.operations ?? []).filter((operation) => operation.action === 'delete')
  return { analysis, decision, deletes }
}

const packFor = (program) => (program === 'terraform' ? 'native.terraform' : 'native.pulumi')

// ---------------------------------------------------------------------------
// 一、领域包启停真正改变操作事实与最终裁决
// ---------------------------------------------------------------------------

// 既有处理器未建模、仅由领域包增量建模的破坏性形态（同时是 TODO 待评审候选）。
const INCREMENTAL = [
  ['pulumi', ['destroy']],
  ['pulumi', ['destroy', '--yes']],
  ['pulumi', ['state', 'delete', 'urn:pulumi:prod::app::aws:s3/bucket:Bucket::logs']],
  ['terraform', ['state', 'push', 'terraform.tfstate']],
];

for (const [program, args] of INCREMENTAL) {
  test(`停用 ${packFor(program)} 时 ${program} ${args.join(' ')} 不产出增量事实并放行`, async () => {
    const { analysis, decision, deletes } = await analyzeAndDecide(program, args, [])
    assert.equal(deletes.length, 0, '包停用 → 无删除事实')
    assert.ok(analysis.gaps.some((gap) => gap.kind === 'unmodeled-command'), '既有处理器未建模，记覆盖缺口')
    assert.equal(decision.kind, 'allow', '包停用 → 放行（默认覆盖不变，不误报）')
  })

  test(`启用 ${packFor(program)} 时 ${program} ${args.join(' ')} 产出删除事实并确认`, async () => {
    const { decision, deletes } = await analyzeAndDecide(program, args, [packFor(program)])
    assert.equal(deletes.length, 1, '包启用 → 产出删除事实')
    assert.deepEqual(deletes[0].target.kind, 'unknown')
    assert.equal(deletes[0].target.reason, 'remote-target')
    assert.ok(deletes[0].target.knownScope.length > 0, '删除范围可证明')
    assert.equal(decision.kind, 'confirm', '包启用 → 确认 data.delete.dynamic')
    assert.equal(decision.ruleId, 'data.delete.dynamic')
  })
}

test('同一形态在“包停用 → 启用”两种调用间操作事实与最终裁决都改变', async () => {
  const off = await analyzeAndDecide('pulumi', ['destroy'], [])
  const on = await analyzeAndDecide('pulumi', ['destroy'], ['native.pulumi'])
  assert.equal(off.deletes.length, 0)
  assert.equal(on.deletes.length, 1)
  assert.equal(off.decision.kind, 'allow')
  assert.equal(on.decision.kind, 'confirm')
})

// ---------------------------------------------------------------------------
// 二、既有默认覆盖不因包停用被移除（Standard 等价）
// ---------------------------------------------------------------------------

const BASELINE_COVERED = [
  ['terraform', ['destroy']],
  ['terraform', ['apply', '-destroy']],
  ['terraform', ['state', 'rm', 'aws_instance.foo']],
  ['terraform', ['workspace', 'delete', 'prod']],
  ['pulumi', ['stack', 'rm', 'prod-old']],
]

for (const [program, args] of BASELINE_COVERED) {
  test(`既有覆盖 ${program} ${args.join(' ')} 在停用包时仍确认（默认覆盖保留）`, async () => {
    const { decision, deletes } = await analyzeAndDecide(program, args, [])
    assert.equal(deletes.length, 1, '既有默认覆盖仍产出删除事实')
    assert.equal(decision.kind, 'confirm')
    assert.equal(decision.ruleId, 'data.delete.dynamic')
  })
}

// ---------------------------------------------------------------------------
// 三、经 Host `Config`/有效配置解析的真实预设驱动分析（Standard vs Extended）
// ---------------------------------------------------------------------------

test('经有效配置解析：Standard 放行 pulumi destroy，Extended 确认', async () => {
  const standard = resolveProfileConfig(Config({ preset: 'standard' }))
  const extended = resolveProfileConfig(Config({ preset: 'extended' }))
  assert.deepEqual(standard.domainPacks, [])
  assert.deepEqual([...extended.domainPacks].sort(), [...KNOWN_DOMAIN_PACKS].sort())

  const off = await analyzeAndDecide('pulumi', ['destroy'], standard.domainPacks)
  const on = await analyzeAndDecide('pulumi', ['destroy'], extended.domainPacks)
  assert.equal(off.decision.kind, 'allow')
  assert.equal(on.decision.kind, 'confirm')
})

test('Standard 有效策略与 normalizePolicy({}) 逐字段相等（升级不降级）', () => {
  const standard = resolveProfileConfig(Config({ preset: 'standard' }))
  assert.deepEqual(standard.policy, normalizePolicy({}))
  assert.deepEqual(standard.domainPacks, [])
})

test('Extended 逐包开关：显式关闭 pulumi 后该形态回到放行，其余包保留', async () => {
  const effective = resolveProfileConfig(Config({ preset: 'extended', domainPacks: { 'native.pulumi': false } }))
  assert.deepEqual(effective.domainPacks, ['native.terraform'])
  const off = await analyzeAndDecide('pulumi', ['destroy'], effective.domainPacks)
  assert.equal(off.decision.kind, 'allow')
  // terraform 的增量能力仍启用。
  const on = await analyzeAndDecide('terraform', ['state', 'push', 'x.tfstate'], effective.domainPacks)
  assert.equal(on.decision.kind, 'confirm')
})

// ---------------------------------------------------------------------------
// 四、调用级配置热更新（同一分析器实例逐次生效）
// ---------------------------------------------------------------------------

test('同一分析器实例按每次调用传入的领域包逐次生效（热更新）', async () => {
  const first = await analyzeAndDecide('pulumi', ['destroy'], [])
  const second = await analyzeAndDecide('pulumi', ['destroy'], ['native.pulumi'])
  const third = await analyzeAndDecide('pulumi', ['destroy'], [])
  assert.equal(first.decision.kind, 'allow')
  assert.equal(second.decision.kind, 'confirm')
  assert.equal(third.decision.kind, 'allow', '改回停用后再次放行，证明逐调用读取')
})

// ---------------------------------------------------------------------------
// 五、未知 / 非法选项的保护性处理
// ---------------------------------------------------------------------------

test('未知领域包 id 被丢弃并保留 Extended 预设默认包', () => {
  const effective = resolveProfileConfig(Config({ preset: 'extended', domainPacks: { 'native.terrafom': true } }))
  assert.deepEqual([...effective.domainPacks].sort(), [...KNOWN_DOMAIN_PACKS].sort())
  assert.ok(effective.diagnostics.some((issue) => issue.code === 'domain-pack-unknown'))
})

test('非法预设名回退 standard 且不启用任何包', () => {
  const effective = resolveProfileConfig({ preset: 'bogus', domainPacks: [] })
  assert.equal(effective.preset, 'standard')
  assert.deepEqual(effective.domainPacks, [])
})

// ---------------------------------------------------------------------------
// 六、旧版扁平配置迁移：不引入任何可选领域包，行为等价
// ---------------------------------------------------------------------------

test('旧版扁平配置迁移后不启用可选包，pulumi destroy 仍放行（升级不降级）', async () => {
  const legacy = { sensitiveFiles: ['/home/fixture/protected.txt'], alwaysAsk: false, askTimeoutMs: 250 }
  const migrated = migrateLegacyConfig(legacy)
  assert.equal(migrated.migrated, true)
  assert.deepEqual(migrated.effective.domainPacks, [])
  assert.deepEqual(migrated.effective.policy, normalizePolicy(legacy))
  const viaConfig = resolveProfileConfig(Config(legacy))
  assert.deepEqual(viaConfig.domainPacks, [])
  const { decision } = await analyzeAndDecide('pulumi', ['destroy'], viaConfig.domainPacks)
  assert.equal(decision.kind, 'allow')
})

// ---------------------------------------------------------------------------
// 七、前门按启用包过滤（原生增量分析不产出 / 不参与）
// ---------------------------------------------------------------------------

test('matchPilotCommand 仅查询已启用的领域包', () => {
  const base = { program: 'pulumi', args: ['destroy'], dialect: 'posix', domain: 'host', context: { domain: 'host' } }
  assert.equal(matchPilotCommand({ ...base, enabledPacks: [] }), null, '无启用包 → 原生不产出')
  assert.equal(matchPilotCommand({ ...base, enabledPacks: ['native.terraform'] }), null, '他包启用不影响本程序')
  const facts = matchPilotCommand({ ...base, enabledPacks: ['native.pulumi'] })
  assert.ok(facts && facts.length === 1, '本包启用 → 原生产出')
  assert.equal(facts[0].action, 'delete')
})

// ---------------------------------------------------------------------------
// 八、审批后复查读取“当前最新有效配置”并以最新领域包重跑分析
// ---------------------------------------------------------------------------

function fakeCtx({ services = {}, definitions = {} } = {}) {
  const state = { effects: [], guards: [], listeners: [] }
  const ctx = {
    logger: { warn() {} },
    effect(fn) {
      const disposer = fn()
      state.effects.push(disposer)
      return disposer
    },
    on(event, listener) {
      state.listeners.push({ event, listener })
      return () => {
        const index = state.listeners.findIndex((entry) => entry.event === event && entry.listener === listener)
        if (index >= 0) state.listeners.splice(index, 1)
      }
    },
    tools: {
      guard(fn) {
        state.guards.push(fn)
        return () => {}
      },
      executable(name) {
        return definitions[name]
      },
    },
    get(key) {
      return services[key]
    },
  }
  return { ctx, state }
}

function preExecuteOf(state) {
  const entry = state.listeners.find((listener) => listener.event === 'tools/pre-execute')
  assert.ok(entry, '门禁必须注册 tools/pre-execute')
  return entry.listener
}

test('审批后复查重读最新有效配置并用最新领域包重新分析', async () => {
  const { ctx, state } = fakeCtx({
    definitions: {
      bash: {
        name: 'bash',
        execute: async () => 'ok',
        parameters: { type: 'object', properties: { command: { type: 'string' } }, required: ['command'] },
      },
    },
    services: {
      approval: {
        request() {
          return Promise.resolve('allowed-once')
        },
      },
    },
  })

  // 有效配置在两次读取之间“热更新”：首次未启用领域包，复查时启用 pulumi。
  const snapshots = [
    { policy: { askTimeoutMs: 120000 }, domainPacks: [] },
    { policy: { askTimeoutMs: 120000 }, domainPacks: ['native.pulumi'] },
  ]
  let reads = 0
  const domainPacksSeen = []
  const verdicts = ['confirm', 'allow']
  const deps = {
    analyzer: {
      async analyze(_unit, options) {
        domainPacksSeen.push([...(options?.domainPacks ?? [])])
        return { status: 'complete', operations: [], candidates: [], gaps: [] }
      },
      dispose() {},
    },
    collectEvidence(analysis) {
      return { analysis, inventory: { fingerprint: 'fp-1' } }
    },
    decide() {
      return verdicts.length > 1 ? { kind: 'confirm', ruleId: 'data.delete.dynamic', scope: { files: ['./x'] } } : { kind: 'allow' }
    },
    renderDecision,
    readPolicy: () => ({ askTimeoutMs: 120000 }),
    readEffectiveConfig() {
      const snapshot = snapshots[Math.min(reads, snapshots.length - 1)]
      reads += 1
      return snapshot
    },
    isProtectedPath: () => false,
  }
  installGate(ctx, deps)
  const execution = {
    callId: 'c1',
    name: 'bash',
    arguments: { command: 'pulumi destroy' },
    agent: { session: {} },
    signal: new AbortController().signal,
  }
  const decision = await preExecuteOf(state)(execution, async () => ({ kind: 'allow' }))

  assert.equal(decision.kind, 'allow', '用户授予后复查放行')
  assert.equal(reads, 2, '审批前读一次有效配置，复查再读一次最新值')
  assert.deepEqual(domainPacksSeen, [[], ['native.pulumi']], '首次分析用初始配置，复查用更新后的领域包重新分析')
})
