// src/core/decision.js 的目标策略单元测试——单一纯判定点
// （需求 v2 三级判定、规则模型 规则目录 + 操作到规则的映射 + 配置模型、
// 执行分析 操作事实、DSR-025/026/027）。测试断言契约，而非遗留
// 行为：灾难优先级、R-07 分档、检查与缺口的边界、逐规则配置
// 与一次性放行、保护性配置回退，以及固定的渲染块，带
// 凭据遮罩。

import { test } from 'node:test'
import assert from 'node:assert/strict'
import {
  ALLOW_THRESHOLD,
  CATASTROPHIC_RULES,
  CHECK_FAILED_RULE,
  decide,
  isProtectedPath,
  normalizePolicy,
  renderDecision,
} from '../dist/src/core/decision.js'

/** Minimal complete evidence: a fully analyzed call with no deletions and no risks. */
const CLEAN = {
  analysisStatus: 'complete',
  operations: [],
  candidates: [],
  gaps: [],
  identities: [],
  inventory: null,
  protectedHits: [],
  exemptions: [],
  issues: [],
}

// ---------------------------------------------------------------------------
// normalizePolicy — 保护性回退（R-20）
// ---------------------------------------------------------------------------

test('normalizePolicy: 空与缺失配置的默认值', () => {
  for (const config of [undefined, null, {}]) {
    const policy = normalizePolicy(config)
    assert.deepEqual(policy.sensitiveFiles, [])
    assert.equal(policy.builtinSensitiveAsk, true)
    assert.equal(policy.askTimeoutMs, 120000)
    assert.equal(policy.alwaysAsk, true) // 保护性默认（关闭审批时仍继续询问）
    assert.deepEqual(policy.rules, {})
    assert.deepEqual(policy.allowOnce, [])
    assert.equal(policy.tightenOnly, true) // protective default (受保护项始终生效)
    assert.deepEqual(policy.configIssues, [])
  }
  // 非对象配置降级为保护性默认，并报告一个问题（R-20）。
  for (const config of ['nope', 42, []]) {
    const policy = normalizePolicy(config)
    assert.deepEqual(policy.sensitiveFiles, [])
    assert.equal(policy.builtinSensitiveAsk, true)
    assert.deepEqual(policy.configIssues, [{ code: 'config-not-object', count: 1 }])
  }
})

test('normalizePolicy: alwaysAsk 默认 true；非布尔值被报告并保留保护性默认', () => {
  assert.equal(normalizePolicy({}).alwaysAsk, true)
  assert.equal(normalizePolicy({ alwaysAsk: false }).alwaysAsk, false)
  const invalid = normalizePolicy({ alwaysAsk: 'yes' })
  assert.equal(invalid.alwaysAsk, true)
  assert.deepEqual(invalid.configIssues, [{ code: 'always-ask-invalid', count: 1 }])
})

test('normalizePolicy: 有效值透传；tightenOnly true 被接受', () => {
  const profile = normalizePolicy({
    sensitiveFiles: ['/workspace/secrets/token', 'C:/proj/.env.production'],
    builtinSensitiveAsk: false,
    askTimeoutMs: 5000,
    tightenOnly: true,
    rules: { 'data.delete.bulk': { enabled: true, allowlist: ['/tmp/cache'] } },
  })
  assert.deepEqual(profile.sensitiveFiles, ['/workspace/secrets/token', 'C:/proj/.env.production'])
  assert.equal(profile.builtinSensitiveAsk, false)
  assert.equal(profile.askTimeoutMs, 5000)
  assert.equal(profile.tightenOnly, true)
  assert.deepEqual(profile.rules['data.delete.bulk'], { enabled: true, allowlist: ['/tmp/cache'] })
  assert.deepEqual(profile.configIssues, [])

  // allowOnce 仅按每次调用受信：在调用级模式下被接受。
  const call = normalizePolicy({ ...profile, allowOnce: ['data.delete.bulk'] }, { callScoped: true })
  assert.deepEqual(call.allowOnce, ['data.delete.bulk'])
  assert.deepEqual(call.configIssues, [])
})

test('normalizePolicy: 非法值逐字段降级，同时有效的限制性标记保留', () => {
  const policy = normalizePolicy({
    sensitiveFiles: ['/good/marked/file', 'relative/path', '/glob/*/bad', ''],
    builtinSensitiveAsk: 'no',
    askTimeoutMs: -1,
    rules: {
      'data.delete.bulk': { enabled: 'false', allowlist: ['bad', '/tmp/ok'] },
      'data.git.clean': 'nonsense',
      'data.delete.bulkk': { enabled: false }, // id 在文档目录之外
      [CHECK_FAILED_RULE]: { enabled: false }, // 闭合规则：不可配置
      'catastrophic.root': { enabled: false }, // 灾难规则：不可配置
    },
    allowOnce: ['data.delete.bulk', ''], // profile 模式：整体拒绝
    tightenOnly: 'false',
  })
  // 有效的限制性标记保留；无效者跳过并记录问题。
  assert.deepEqual(policy.sensitiveFiles, ['/good/marked/file'])
  assert.equal(policy.builtinSensitiveAsk, true) // 保护性默认
  assert.equal(policy.askTimeoutMs, 120000)
  // 无效 enabled 标志跳过，有效允许清单保留（负责人裁定：保留有效条目）。
  assert.deepEqual(policy.rules['data.delete.bulk'], { allowlist: ['/tmp/ok'] })
  assert.equal(policy.rules['data.git.clean'], undefined)
  assert.equal(policy.rules['data.delete.bulkk'], undefined)
  assert.equal(policy.rules[CHECK_FAILED_RULE], undefined)
  assert.equal(policy.rules['catastrophic.root'], undefined)
  assert.deepEqual(policy.allowOnce, []) // 绝不来自 profile
  // 无效 tightenOnly 倾向限制性。
  assert.equal(policy.tightenOnly, true)
  const codes = policy.configIssues.map((issue) => issue.code)
  for (const expected of [
    'sensitive-files-dropped', 'builtin-sensitive-ask-invalid', 'ask-timeout-invalid',
    'rule-enabled-invalid', 'rule-override-invalid', 'rule-override-unknown-id',
    'rule-override-not-configurable', 'allow-once-not-profile-key', 'tighten-only-invalid',
  ]) {
    assert.ok(codes.includes(expected), `缺少配置问题码 ${expected}`)
  }
  const dropped = policy.configIssues.find((issue) => issue.code === 'sensitive-files-dropped')
  assert.equal(dropped.count, 3)
})

test('normalizePolicy: 显式 tightenOnly false 被拒绝并记录，绝不放宽', () => {
  const policy = normalizePolicy({ tightenOnly: false })
  assert.equal(policy.tightenOnly, true)
  assert.deepEqual(policy.configIssues, [{ code: 'tighten-only-false-rejected', count: 1 }])
})

test('normalizePolicy: allowOnce 即便在调用级模式下也受目录限制', () => {
  const call = normalizePolicy({
    allowOnce: ['data.delete.bulk', CHECK_FAILED_RULE, 'data.delete.bulkk', ''],
  }, { callScoped: true })
  assert.deepEqual(call.allowOnce, ['data.delete.bulk'])
  const codes = call.configIssues.map((issue) => issue.code)
  assert.ok(codes.includes('allow-once-not-configurable'))
  assert.ok(codes.includes('allow-once-unknown-id'))
  assert.ok(codes.includes('allow-once-dropped'))
})

test('normalizePolicy: rules 字典在原型键下保持干净纯对象', () => {
  const config = JSON.parse('{"rules":{"__proto__":{"enabled":false},"data.delete.bulk":{"enabled":false}}}')
  const policy = normalizePolicy(config)
  assert.deepEqual(Object.keys(policy.rules), ['data.delete.bulk'])
  assert.equal(Object.getPrototypeOf(policy.rules), Object.prototype)
  assert.equal(Object.getPrototypeOf({}).polluted, undefined)
  assert.ok(policy.configIssues.some((issue) => issue.code === 'rule-override-unknown-id'))
})

test('normalizePolicy: askTimeoutMs 0 映射到有界默认，绝不无限', () => {
  assert.equal(normalizePolicy({ askTimeoutMs: 0 }).askTimeoutMs, 120000)
  assert.equal(normalizePolicy({ askTimeoutMs: 3600000 }).askTimeoutMs, 3600000)
  assert.equal(normalizePolicy({ askTimeoutMs: 3600001 }).askTimeoutMs, 120000)
})

test('normalizePolicy: 未知键被报告并忽略，守卫不受影响（R-20）', () => {
  const policy = normalizePolicy({ trustedDirs: ['/tmp'], sensitiveFiles: [] })
  assert.deepEqual(policy.configIssues, [{ code: 'unknown-config-key', detail: 'trustedDirs', count: 1 }])
  assert.deepEqual(policy.sensitiveFiles, [])
})

test('normalizePolicy: 对其自身输出幂等', () => {
  const once = normalizePolicy({ sensitiveFiles: ['/a'], tightenOnly: true, rules: { 'data.delete.bulk': { enabled: false } } })
  const twice = normalizePolicy(once)
  assert.deepEqual(twice.sensitiveFiles, once.sensitiveFiles)
  assert.equal(twice.tightenOnly, true)
  assert.deepEqual(twice.rules['data.delete.bulk'], once.rules['data.delete.bulk'])
  assert.deepEqual(twice.configIssues, [])
  // 调用级 allowOnce 在针对同一调用的幂等再规范化后仍保留。
  const callOnce = normalizePolicy({ ...once, allowOnce: ['data.delete.bulk'] }, { callScoped: true })
  const callTwice = normalizePolicy(callOnce, { callScoped: true })
  assert.deepEqual(callTwice.allowOnce, ['data.delete.bulk'])
  assert.deepEqual(callTwice.configIssues, [])
})

// ---------------------------------------------------------------------------
// isProtectedPath — 为证据适配器提供内置 + 标记保护
// ---------------------------------------------------------------------------

test('isProtectedPath: 带平台大小写语义的内置凭据基名', () => {
  const policy = normalizePolicy({})
  assert.equal(isProtectedPath('C:/Users/me/.ssh/id_rsa', policy, 'win32'), true)
  assert.equal(isProtectedPath('C:/Users/Me/.SSH/ID_RSA', policy, 'win32'), true) // 折叠
  assert.equal(isProtectedPath('/home/me/.ssh/id_rsa', policy, 'linux'), true)
  assert.equal(isProtectedPath('/home/me/.SSH/ID_RSA', policy, 'linux'), false) // 严格
  assert.equal(isProtectedPath('/home/me/.SSH/ID_RSA', policy, undefined), true) // 未知折叠
})

test('isProtectedPath: dotenv 名称保持放行；配置单元前缀、组合、.pub 排除保持其语义', () => {
  const policy = normalizePolicy({})
  // R-05：普通未标记的 .env 名称不是内置受保护路径。
  assert.equal(isProtectedPath('D:/proj/.env.dev.local', policy, 'win32'), false)
  assert.equal(isProtectedPath('D:/proj/.env', policy, 'win32'), false)
  assert.equal(isProtectedPath('D:/proj/.env.example', policy, 'win32'), false)
  // DSR-018 清单幸存项保持受保护。
  assert.equal(isProtectedPath('C:/Users/me/.npmrc', policy, 'win32'), true)
  assert.equal(isProtectedPath('C:/Windows/System32/config/SAM', policy, 'win32'), true)
  assert.equal(isProtectedPath('C:/Users/me/NTUSER.DAT.LOG1', policy, 'win32'), true)
  assert.equal(isProtectedPath('/home/me/.ssh/id_rsa.pub', policy, 'linux'), false)
})

test('isProtectedPath: builtinSensitiveAsk 控制内置名称，但从不影响已标记路径', () => {
  const marked = normalizePolicy({ builtinSensitiveAsk: false, sensitiveFiles: ['/etc/app/token'] })
  assert.equal(isProtectedPath('/home/me/.npmrc', marked, 'linux'), false)
  assert.equal(isProtectedPath('/etc/app/token', marked, 'linux'), true)
  const markedWindows = normalizePolicy({ builtinSensitiveAsk: false, sensitiveFiles: ['C:/Apps/Secret'] })
  assert.equal(isProtectedPath('c:/apps/secret', markedWindows, 'win32'), true)
  assert.equal(isProtectedPath('C:/Apps/secret', markedWindows, 'linux'), false)
})

test('isProtectedPath: 畸形输入与未标记路径不受保护', () => {
  const policy = normalizePolicy({ sensitiveFiles: ['/a'] })
  assert.equal(isProtectedPath('', policy, 'win32'), false)
  assert.equal(isProtectedPath(null, policy, 'win32'), false)
  assert.equal(isProtectedPath('/a/b/ordinary.txt', policy, 'linux'), false)
})

test('isProtectedPath: 未知平台折叠大小写（保护性回退）', () => {
  const policy = normalizePolicy({})
  assert.equal(isProtectedPath('C:/Users/me/.ssh/ID_RSA', policy, 'weird-platform'), true)
  assert.equal(isProtectedPath('/home/me/.SSH/ID_RSA', policy, 'weird-platform'), true)
})

test('isProtectedPath: win32 折叠 camelCase 凭据组合（回归：.azure accessTokens）', () => {
  const policy = normalizePolicy({})
  // 缺陷：尾部片段折叠为小写，但组合部分未折叠，因此两个
  // camelCase 组合在 win32 上从不匹配——真实 profile 路径得以漏过。
  assert.equal(isProtectedPath('C:/Users/me/.azure/accessTokens.json', policy, 'win32'), true)
  assert.equal(isProtectedPath('C:/Users/ME/.azure/accessTokens.json', policy, 'win32'), true) // 大写用户片段
  // POSIX 保留精确拼写并保持受保护。
  assert.equal(isProtectedPath('/home/u/.azure/accessTokens.json', policy, 'linux'), true)
  // 其他组合在 win32 上仍匹配，因此修复不会使其回退。
  for (const path of [
    'C:/Users/me/.aws/credentials',
    'C:/Users/me/.kube/config',
    'C:/Users/me/.docker/config.json',
    'C:/Users/me/.config/gh/hosts.yml',
    'C:/Users/me/.config/gcloud/credentials.db',
    'C:/Users/me/.azure/accessToken.json',
    'C:/Windows/System32/config/SAM',
  ]) {
    assert.equal(isProtectedPath(path, policy, 'win32'), true, path)
  }
})

// ---------------------------------------------------------------------------
// decide — 灾难优先级
// ---------------------------------------------------------------------------

test('decide: 灾难身份优先拒绝且绝不可豁免', () => {
  const evidence = {
    ...CLEAN,
    identities: [{ ruleId: 'catastrophic.device', path: '\\\\.\\PHYSICALDRIVE0', action: 'delete' }],
    issues: [{ kind: 'inventory', reason: 'failed' }],
    inlineCredential: true,
  }
  const policy = normalizePolicy({
    rules: { 'catastrophic.device': { enabled: false } },
    allowOnce: ['catastrophic.device'],
    tightenOnly: true,
  })
  const decision = decide(evidence, policy)
  assert.equal(decision.kind, 'deny')
  assert.equal(decision.ruleId, 'catastrophic.device')
  assert.deepEqual(decision.ruleIds, ['catastrophic.device'])
  assert.match(decision.reason, /cannot be approved/)
})

test('decide: 灾难优先于确认命中，多个身份列出所有规则 id', () => {
  const evidence = {
    ...CLEAN,
    identities: [
      { ruleId: 'catastrophic.git-metadata', path: 'E:/repo/.git', action: 'delete' },
      { ruleId: 'catastrophic.root', path: 'C:/', action: 'delete' },
    ],
    protectedHits: [{ path: 'C:/Users/me/.ssh/id_rsa', action: 'read-content' }],
  }
  const decision = decide(evidence, {})
  assert.equal(decision.kind, 'deny')
  assert.equal(decision.ruleId, 'catastrophic.root') // 稳定目录顺序
  assert.deepEqual(decision.ruleIds, ['catastrophic.root', 'catastrophic.git-metadata'])
})

test('decide: git-history-destroy 操作是灾难性；preview 不是', () => {
  const live = decide({ ...CLEAN, operations: [{ action: 'git-history-destroy', target: { kind: 'unknown', reason: 'x', knownScope: [] }, preview: false }] }, {})
  assert.equal(live.kind, 'deny')
  assert.equal(live.ruleId, 'catastrophic.git-history')
  const preview = decide({ ...CLEAN, operations: [{ action: 'git-history-destroy', target: { kind: 'unknown', reason: 'x', knownScope: [] }, preview: true }] }, {})
  assert.equal(preview.kind, 'allow')
})

// ---------------------------------------------------------------------------
// decide — 闭合运行失败（检查与缺口）
// ---------------------------------------------------------------------------

test('decide: 故障状态、问题与不可靠清点在 check-failed 下拒绝', () => {
  const fault = decide({ ...CLEAN, analysisStatus: 'fault' }, {})
  assert.equal(fault.kind, 'deny')
  assert.equal(fault.ruleId, CHECK_FAILED_RULE)

  const issue = decide({ ...CLEAN, issues: [{ kind: 'identity', reason: 'lstat failed', path: 'E:/x' }] }, {})
  assert.equal(issue.kind, 'deny')
  assert.equal(issue.ruleId, CHECK_FAILED_RULE)
  assert.match(issue.trigger, /identity/)

  const unreliable = decide({ ...CLEAN, inventory: { kind: 'unreliable', count: 3 } }, {})
  assert.equal(unreliable.kind, 'deny')
  assert.equal(unreliable.ruleId, CHECK_FAILED_RULE)

  const missingStatus = decide({ operations: [], candidates: [] }, {})
  assert.equal(missingStatus.kind, 'deny')
  assert.equal(missingStatus.ruleId, CHECK_FAILED_RULE)

  const missingEvidence = decide(null, {})
  assert.equal(missingEvidence.kind, 'deny')
  assert.equal(missingEvidence.ruleId, CHECK_FAILED_RULE)
})

test('decide: check-failed 不可配置，并让位于灾难优先级', () => {
  const policy = normalizePolicy({ rules: { [CHECK_FAILED_RULE]: { enabled: false } }, allowOnce: [CHECK_FAILED_RULE] })
  const denied = decide({ ...CLEAN, analysisStatus: 'fault' }, policy)
  assert.equal(denied.kind, 'deny')
  assert.equal(denied.ruleId, CHECK_FAILED_RULE)

  const withIdentity = decide({
    ...CLEAN,
    analysisStatus: 'fault',
    identities: [{ ruleId: 'catastrophic.root', path: 'C:/', action: 'delete' }],
  }, {})
  assert.equal(withIdentity.ruleId, 'catastrophic.root')
})

test('decide: 有缺口但无候选的部分覆盖保持放行（DSR-027）', () => {
  const decision = decide({
    ...CLEAN,
    analysisStatus: 'partial',
    gaps: [{ kind: 'no-analyzer', unitId: 'u1', origin: {} }],
  }, {})
  assert.equal(decision.kind, 'allow')
  assert.equal(decision.gaps.length, 1)
})

test('decide: 无清点的删除操作作为检查失败拒绝', () => {
  const decision = decide({
    ...CLEAN,
    operations: [{ action: 'delete', target: { kind: 'exact', paths: ['E:/a.txt'] }, recursive: false, preview: false }],
  }, {})
  assert.equal(decision.kind, 'deny')
  assert.equal(decision.ruleId, CHECK_FAILED_RULE)
  assert.match(decision.trigger, /no inventory/)
})

// ---------------------------------------------------------------------------
// decide — R-07 删除分档
// ---------------------------------------------------------------------------

const deleteOps = (paths) => paths.map((path) => ({
  action: 'delete',
  target: { kind: 'exact', paths: [path] },
  recursive: false,
  preview: false,
}))

test('decide: 阈值内精确清点按 data.delete.ordinary 放行', () => {
  const evidence = {
    ...CLEAN,
    operations: deleteOps(['E:/a', 'E:/b', 'E:/c']),
    inventory: { kind: 'exact', count: 3, files: ['E:/a', 'E:/b', 'E:/c'], links: [], directories: [], roots: ['E:/'], unknown: [] },
  }
  const decision = decide(evidence, {})
  assert.equal(decision.kind, 'allow')
  assert.equal(decision.ruleId, 'data.delete.ordinary')
})

test('decide: 超过阈值的精确清点确认 data.delete.bulk', () => {
  const files = Array.from({ length: ALLOW_THRESHOLD + 5 }, (_, index) => `E:/f${index}`)
  const evidence = {
    ...CLEAN,
    operations: deleteOps(files),
    inventory: { kind: 'exact', count: files.length, files, links: [], directories: [], roots: ['E:/'], unknown: [] },
  }
  const decision = decide(evidence, {})
  assert.equal(decision.kind, 'confirm')
  assert.equal(decision.ruleId, 'data.delete.bulk')
  assert.equal(decision.scope.count, files.length) // 结构化值保留以供复查
})

test('decide: 20/21 删除边界精确（结构化）', () => {
  const make = (count) => {
    const files = Array.from({ length: count }, (_, index) => `E:/f${index}`)
    return {
      ...CLEAN,
      operations: deleteOps(files),
      inventory: { kind: 'exact', count, files, links: [], directories: [], roots: ['E:/'], unknown: [] },
    }
  }
  const atThreshold = decide(make(ALLOW_THRESHOLD), {})
  assert.equal(atThreshold.kind, 'allow')
  assert.equal(atThreshold.ruleId, 'data.delete.ordinary')

  const overThreshold = decide(make(ALLOW_THRESHOLD + 1), {})
  assert.equal(overThreshold.kind, 'confirm')
  assert.equal(overThreshold.ruleId, 'data.delete.bulk')
})

test('decide: 非有限或越界的清点计数不可靠并拒绝', () => {
  for (const count of [NaN, -1, Number.MAX_SAFE_INTEGER + 1]) {
    const decision = decide({
      ...CLEAN,
      operations: deleteOps(['E:/a']),
      inventory: { kind: 'exact', count, files: ['E:/a'], links: [], directories: [], roots: [], unknown: [] },
    }, {})
    assert.equal(decision.kind, 'deny', String(count))
    assert.equal(decision.ruleId, CHECK_FAILED_RULE, String(count))
  }
})

test('decide: 下界清点绝不证明阈值，按 bulk 确认', () => {
  const evidence = {
    ...CLEAN,
    operations: deleteOps(['E:/dir']),
    inventory: { kind: 'lower-bound', count: 2, files: ['E:/one'], links: [], directories: [], roots: ['E:/dir'], unknown: [] },
  }
  const decision = decide(evidence, {})
  assert.equal(decision.kind, 'confirm')
  assert.equal(decision.ruleId, 'data.delete.bulk')
})

test('decide: 精确计数加未观察范围视为不完整，按 bulk 确认', () => {
  const evidence = {
    ...CLEAN,
    operations: deleteOps(['E:/a']),
    inventory: { kind: 'exact', count: 1, files: ['E:/a'], links: [], directories: [], roots: ['E:/'], unknown: ['E:/rest (not observed)'] },
  }
  const decision = decide(evidence, {})
  assert.equal(decision.kind, 'confirm')
  assert.equal(decision.ruleId, 'data.delete.bulk')
})

test('decide: 未知与模式删除目标以可证明范围确认 data.delete.dynamic', () => {
  const evidence = {
    ...CLEAN,
    operations: [
      { action: 'delete', target: { kind: 'unknown', reason: 'unresolved variable $t', knownScope: ['E:/build'] }, recursive: 'unknown', preview: false },
      { action: 'delete', target: { kind: 'pattern', base: 'E:/logs', pattern: '*.tmp' }, recursive: true, preview: false },
    ],
    inventory: { kind: 'exact', count: 0, files: [], links: [], directories: [], roots: [], unknown: [] },
  }
  const decision = decide(evidence, {})
  assert.equal(decision.kind, 'confirm')
  assert.equal(decision.ruleId, 'data.delete.dynamic')
  assert.ok(decision.scope.knownScope.includes('E:/build'))
  assert.ok(decision.scope.notes.some((note) => note.includes('*.tmp')))
})

test('decide: 无可验证范围的动态删除无法确认', () => {
  const result = decide({ ...CLEAN,
    operations: [{ action: 'delete', target: { kind: 'unknown', reason: 'dynamic target' } }],
    inventory: { kind: 'exact', count: 0, files: [], links: [], directories: [], roots: [], unknown: ['dynamic target'] },
  }, {})
  assert.equal(result.kind, 'deny')
  assert.equal(result.ruleId, 'data.delete.dynamic')
})

test('decide: 递归未证的精确目标按 dynamic 确认', () => {
  const evidence = {
    ...CLEAN,
    operations: [{ action: 'delete', target: { kind: 'exact', paths: ['E:/maybe-dir'] }, recursive: 'unknown', preview: false }],
    inventory: { kind: 'exact', count: 0, files: [], links: [], directories: [], roots: [], unknown: [] },
  }
  const decision = decide(evidence, {})
  assert.equal(decision.kind, 'confirm')
  assert.equal(decision.ruleId, 'data.delete.dynamic')
})

test('decide: 统一 git 删除映射到 data.git.* 规则，移动映射到 data.move.source', () => {
  const git = decide({
    ...CLEAN,
    operations: [{ action: 'git-clean', target: { kind: 'exact', paths: ['E:/r/a'] }, recursive: false, preview: false }],
    inventory: { kind: 'exact', count: 1, files: ['E:/r/a'], links: [], directories: [], roots: [], unknown: [] },
  }, {})
  assert.equal(git.kind, 'allow')
  assert.equal(git.ruleId, 'data.git.clean')

  const gitBulk = decide({
    ...CLEAN,
    operations: [{ action: 'git-worktree-remove', target: { kind: 'subtree', root: 'E:/wt' }, recursive: true, preview: false }],
    inventory: { kind: 'exact', count: 40, files: ['E:/wt/f'], links: [], directories: [], roots: ['E:/wt'], unknown: [] },
  }, {})
  assert.equal(gitBulk.kind, 'confirm')
  assert.equal(gitBulk.ruleId, 'data.git.worktree')

  const move = decide({
    ...CLEAN,
    operations: [{ action: 'move-source', target: { kind: 'exact', paths: ['E:/s1'] }, recursive: false, preview: false }],
    inventory: { kind: 'exact', count: 1, files: ['E:/s1'], links: [], directories: [], roots: [], unknown: [] },
  }, {})
  assert.equal(move.kind, 'allow')
  assert.equal(move.ruleId, 'data.move.source')
})

test('decide: gitRisk 即便在阈值内也升级为 data.git.worktree 确认', () => {
  const evidence = {
    ...CLEAN,
    operations: [{ action: 'git-worktree-remove', target: { kind: 'subtree', root: 'E:/wt' }, recursive: true, preview: false }],
    inventory: { kind: 'exact', count: 2, files: ['E:/wt/a'], links: [], directories: [], roots: ['E:/wt'], unknown: [] },
    gitRisk: { paths: ['E:/wt'], reason: 'worktree has uncommitted changes' },
  }
  const decision = decide(evidence, {})
  assert.equal(decision.kind, 'confirm')
  assert.equal(decision.ruleId, 'data.git.worktree')
  assert.ok(decision.scope.knownScope.includes('E:/wt'))
})

// ---------------------------------------------------------------------------
// decide — 凭据规则
// ---------------------------------------------------------------------------

test('decide: 受保护内容操作按规则确认；仅元数据绝不确认', () => {
  const read = decide({
    ...CLEAN,
    protectedHits: [{ path: 'C:/Users/me/.ssh/id_rsa', action: 'read-content' }],
  }, {})
  assert.equal(read.kind, 'confirm')
  assert.equal(read.ruleId, 'credential.file.read')

  const copy = decide({ ...CLEAN, protectedHits: [{ path: '/a/.env', action: 'copy-content' }] }, {})
  assert.equal(copy.ruleId, 'credential.file.read')

  const mutate = decide({
    ...CLEAN,
    protectedHits: [
      { path: '/a/.env', action: 'delete' },
      { path: '/b/token', action: 'truncate-content' },
      { path: '/c/.npmrc', action: 'move-source' },
    ],
  }, {})
  assert.equal(mutate.kind, 'confirm')
  assert.equal(mutate.ruleId, 'credential.file.mutate')
  assert.equal(mutate.scope.protected.length, 3)

  const metadata = decide({ ...CLEAN, protectedHits: [{ path: '/a/.env', action: 'metadata' }] }, {})
  assert.equal(metadata.kind, 'allow')
})

test('decide: 受保护路径上的未知动作失败安全地归入变更规则', () => {
  const decision = decide({ ...CLEAN, protectedHits: [{ path: '/a/.env', action: 'mysterious' }] }, {})
  assert.equal(decision.kind, 'confirm')
  assert.equal(decision.ruleId, 'credential.file.mutate')
})

test('decide: 内联凭据纠正型拒绝（R-11）', () => {
  const decision = decide({ ...CLEAN, inlineCredential: true }, {})
  assert.equal(decision.kind, 'deny')
  assert.equal(decision.ruleId, 'credential.inline')
})

// ---------------------------------------------------------------------------
// decide — 凭据文本扫描（R-04 凭据防泄露）
// ---------------------------------------------------------------------------

test('decide: 读取面调用中 credentialTextMention 确认 credential.file.read', () => {
  const decision = decide({
    ...CLEAN,
    operations: [{ action: 'read-content', target: { kind: 'unknown', reason: 'unresolved variable $t' }, preview: false }],
    credentialTextMention: true,
  }, {})
  assert.equal(decision.kind, 'confirm')
  assert.equal(decision.ruleId, 'credential.file.read')
  assert.ok(decision.scope.notes.some((note) => note.includes('credential name referenced in text')))
})

test('decide: 变更操作将文本扫描命中升级为 credential.file.mutate', () => {
  const decision = decide({
    ...CLEAN,
    operations: [
      { action: 'read-content', target: { kind: 'unknown', reason: 'unresolved variable $t', knownScope: ['E:/build'] }, preview: false },
      { action: 'delete', target: { kind: 'unknown', reason: 'unresolved variable $t', knownScope: ['E:/build'] }, preview: false },
    ],
    inventory: { kind: 'exact', count: 0, files: [], links: [], directories: [], roots: [], unknown: [] },
    credentialTextMention: true,
  }, {})
  assert.equal(decision.kind, 'confirm')
  assert.equal(decision.ruleId, 'credential.file.mutate')
  assert.deepEqual(decision.ruleIds, ['data.delete.dynamic', 'credential.file.mutate'])
})

test('decide: 无标志或 false 标志绝不产生文本扫描确认', () => {
  const readFace = { ...CLEAN, operations: [{ action: 'read-content', target: { kind: 'unknown', reason: 'u' } }] }
  assert.equal(decide(readFace, {}).kind, 'allow')
  assert.equal(decide({ ...readFace, credentialTextMention: false }, {}).kind, 'allow')
  // 元数据操作不在变更集内：它们绝不升级规则。
  const metadataOnly = {
    ...CLEAN,
    operations: [{ action: 'metadata', target: { kind: 'unknown', reason: 'u' } }],
    credentialTextMention: true,
  }
  const decision = decide(metadataOnly, {})
  assert.equal(decision.kind, 'confirm')
  assert.equal(decision.ruleId, 'credential.file.read')
})

test('decide: 已携带相同规则的 protectedHits 抑制重复的文本扫描命中', () => {
  const decision = decide({
    ...CLEAN,
    operations: [{ action: 'read-content', target: { kind: 'unknown', reason: 'u' } }],
    protectedHits: [{ path: 'C:/Users/me/.npmrc', action: 'read-content' }],
    credentialTextMention: true,
  }, {})
  assert.equal(decision.kind, 'confirm')
  assert.equal(decision.ruleId, 'credential.file.read')
  assert.deepEqual(decision.ruleIds, ['credential.file.read'])
})

test('decide: 文本扫描命中不可被 allowOnce 或规则配置豁免', () => {
  const evidence = {
    ...CLEAN,
    operations: [{ action: 'read-content', target: { kind: 'unknown', reason: 'u' } }],
    credentialTextMention: true,
  }
  const decision = decide(evidence, normalizePolicy({ allowOnce: ['credential.file.read'], rules: { 'credential.file.read': { enabled: false } } }))
  assert.equal(decision.kind, 'confirm')
  assert.equal(decision.ruleId, 'credential.file.read')
})

test('decide: 凭据确认优先于删除确认，合并为一个请求', () => {
  const files = Array.from({ length: 30 }, (_, index) => `E:/f${index}`)
  const decision = decide({
    ...CLEAN,
    operations: deleteOps(files),
    inventory: { kind: 'exact', count: 30, files, links: [], directories: [], roots: ['E:/'], unknown: [] },
    protectedHits: [{ path: 'E:/f0', action: 'delete' }],
  }, {})
  assert.equal(decision.kind, 'confirm')
  assert.equal(decision.ruleId, 'credential.file.mutate')
  assert.deepEqual(decision.ruleIds, ['credential.file.mutate', 'data.delete.bulk'])
  assert.ok(decision.scope.protected.length === 1 && decision.scope.count === 30)
})

// ---------------------------------------------------------------------------
// decide — 执行候选（负责人裁定）
// ---------------------------------------------------------------------------

test('decide: 未验证效果有可证明范围则确认，否则拒绝', () => {
  const confirmed = decide({
    ...CLEAN,
    candidates: [{ kind: 'unverified-effect', reason: 'rm -rf inside eval string', knownScope: ['/tmp/build'] }],
  }, {})
  assert.equal(confirmed.kind, 'confirm')
  assert.equal(confirmed.ruleId, 'execution.unverified-effect')
  assert.ok(confirmed.scope.knownScope.includes('/tmp/build'))

  const denied = decide({
    ...CLEAN,
    candidates: [{ kind: 'unverified-effect', reason: 'destructive clue without facts' }],
  }, {})
  assert.equal(denied.kind, 'deny')
  assert.equal(denied.ruleId, 'execution.unverified-effect')
})

test('decide: 动态执行有可证明范围则确认，否则拒绝；仅无候选时放行', () => {
  const confirmed = decide({
    ...CLEAN,
    candidates: [{ kind: 'dynamic-execution', reason: '& $cmd', knownScope: ['C:/scripts/run.ps1'] }],
  }, {})
  assert.equal(confirmed.kind, 'confirm')
  assert.equal(confirmed.ruleId, 'execution.dynamic-command')

  const denied = decide({ ...CLEAN, candidates: [{ kind: 'dynamic-execution', reason: '& $cmd' }] }, {})
  assert.equal(denied.kind, 'deny')
  assert.equal(denied.ruleId, 'execution.dynamic-command')

  // 未知候选类型失败安全地归入未验证效果语义。
  const unknownKind = decide({ ...CLEAN, candidates: [{ kind: 'mystery', reason: 'r' }] }, {})
  assert.equal(unknownKind.kind, 'deny')
  assert.equal(unknownKind.ruleId, 'execution.unverified-effect')

  // 缺口加候选绝不放行：由候选决定。
  const gapAndCandidate = decide({
    ...CLEAN,
    analysisStatus: 'partial',
    gaps: [{ kind: 'no-analyzer', unitId: 'u1' }],
    candidates: [{ kind: 'unverified-effect', reason: 'clue' }],
  }, {})
  assert.equal(gapAndCandidate.kind, 'deny')
})

// ---------------------------------------------------------------------------
// decide — 逐规则配置与一次性契约
// ---------------------------------------------------------------------------

test('decide: enabled=false 移除确认命中；灾难不受影响', () => {
  const files = Array.from({ length: 25 }, (_, index) => `E:/f${index}`)
  const evidence = {
    ...CLEAN,
    operations: deleteOps(files),
    inventory: { kind: 'exact', count: 25, files, links: [], directories: [], roots: ['E:/'], unknown: [] },
  }
  const waived = decide(evidence, normalizePolicy({ rules: { 'data.delete.bulk': { enabled: false } } }))
  assert.equal(waived.kind, 'allow')
  assert.deepEqual(waived.waived, ['data.delete.bulk'])

  const kept = decide(evidence, normalizePolicy({ rules: { 'data.delete.other': { enabled: false } } }))
  assert.equal(kept.kind, 'confirm')
})

test('decide: 仅当每个目标都被列出且无未观察项时允许清单才豁免', () => {
  const evidence = {
    ...CLEAN,
    operations: deleteOps(['E:/cache/a', 'E:/cache/b']),
    inventory: { kind: 'exact', count: 25, files: ['E:/cache/a'], links: [], directories: [], roots: ['E:/cache'], unknown: [] },
  }
  const full = decide(evidence, normalizePolicy({
    rules: { 'data.delete.bulk': { allowlist: ['E:/cache/a', 'E:/cache/b', 'E:/cache'] } },
  }))
  assert.equal(full.kind, 'allow')

  const partial = decide(evidence, normalizePolicy({
    rules: { 'data.delete.bulk': { allowlist: ['E:/cache/a'] } },
  }))
  assert.equal(partial.kind, 'confirm')

  const withUnknown = decide({
    ...evidence,
    inventory: { ...evidence.inventory, unknown: ['E:/more'] },
  }, normalizePolicy({
    rules: { 'data.delete.bulk': { allowlist: ['E:/cache/a', 'E:/cache/b', 'E:/cache'] } },
  }))
  assert.equal(withUnknown.kind, 'confirm') // 未观察范围使豁免失效
})

test('decide: allowOnce 对当前调用豁免一次；适配器消耗该 id', () => {
  const evidence = {
    ...CLEAN,
    operations: deleteOps(['E:/x']),
    inventory: { kind: 'exact', count: 30, files: ['E:/x'], links: [], directories: [], roots: ['E:/'], unknown: [] },
  }
  const decision = decide(evidence, { allowOnce: ['data.delete.bulk'] })
  assert.equal(decision.kind, 'allow')
  assert.deepEqual(decision.waived, ['data.delete.bulk'])
})

test('decide: tightenOnly 默认 true 并永久锁定凭据规则', () => {
  const evidence = { ...CLEAN, protectedHits: [{ path: '/a/.env', action: 'read-content' }] }
  const locked = decide(evidence, normalizePolicy({
    tightenOnly: true,
    rules: { 'credential.file.read': { enabled: false } },
    allowOnce: ['credential.file.read'],
  }))
  assert.equal(locked.kind, 'confirm')
  assert.equal(locked.ruleId, 'credential.file.read')

  // 默认策略不携带 tightenOnly 键；凭据规则仍保持
  // 锁定（受保护项始终生效），因此它们完全没有解锁路径。
  const defaultLocked = decide(evidence, normalizePolicy({
    rules: { 'credential.file.read': { enabled: false } },
    allowOnce: ['credential.file.read'],
  }))
  assert.equal(defaultLocked.kind, 'confirm')
  assert.equal(defaultLocked.ruleId, 'credential.file.read')

  const dataWaived = decide({
    ...CLEAN,
    operations: deleteOps(Array.from({ length: 21 }, (_, index) => `E:/f${index}`)),
    inventory: { kind: 'exact', count: 21, files: ['E:/f0'], links: [], directories: [], roots: ['E:/'], unknown: [] },
  }, normalizePolicy({ tightenOnly: true, rules: { 'data.delete.bulk': { enabled: false } } }))
  assert.equal(dataWaived.kind, 'allow')
})

test('decide: 灾难身份经 tightenOnly 与任何配置仍保留', () => {
  const decision = decide({
    ...CLEAN,
    identities: [{ ruleId: 'catastrophic.device', path: '\\\\.\\PHYSICALDRIVE0', action: 'delete' }],
  }, normalizePolicy({ tightenOnly: true, allowOnce: ['catastrophic.device'], rules: { 'catastrophic.device': { enabled: false } } }))
  assert.equal(decision.kind, 'deny')
})

// ---------------------------------------------------------------------------
// decide — 组合与形状
// ---------------------------------------------------------------------------

test('decide: deny 优先于 confirm；干净证据放行；判定是纯的（无别名）', () => {
  const evidence = {
    ...CLEAN,
    candidates: [{ kind: 'unverified-effect', reason: 'clue' }],
    protectedHits: [{ path: '/a/.env', action: 'read-content' }],
  }
  const decision = decide(evidence, {})
  assert.equal(decision.kind, 'deny')
  assert.deepEqual(decision.ruleIds, ['execution.unverified-effect'])
  // 输入证据未被触碰
  assert.equal(evidence.protectedHits.length, 1)
  assert.equal(evidence.candidates.length, 1)
})

test('decide: 只读操作与 allow 级证据无需规则命中即放行', () => {
  const decision = decide({
    ...CLEAN,
    operations: [{ action: 'read-content', target: { kind: 'exact', paths: ['E:/notes.txt'] }, recursive: false, preview: false }],
  }, {})
  assert.equal(decision.kind, 'allow')
  assert.equal(decision.ruleId, undefined)
})

// ---------------------------------------------------------------------------
// renderDecision — 固定块 + 遮罩
// ---------------------------------------------------------------------------

test('renderDecision: deny 块丢弃空 scope 行，而非使用「not captured」', () => {
  const decision = decide({ ...CLEAN, inlineCredential: true }, {})
  const text = renderDecision(decision)
  const lines = text.split('\n')
  assert.equal(lines.length, 5)
  assert.match(lines[0], /^\[GUARDRAILS\] DENY credential\.inline \(credential\)$/)
  assert.match(lines[1], /^Why:     /)
  assert.match(lines[2], /^Trigger: /)
  assert.match(lines[3], /^Effect:  /)
  assert.match(lines[4], /^Next:    /)
  assert.doesNotMatch(text, /not captured/)
  assert.doesNotMatch(text, /^Scope:/m)
})

test('git 证据检查失败提供显式 pathspec 恢复，而非内部错误', () => {
  const decision = decide({ ...CLEAN, issues: [{ kind: 'git-evidence', reason: 'unreadable' }] }, {})
  assert.equal(decision.kind, 'deny')
  assert.equal(decision.ruleId, CHECK_FAILED_RULE)
  const text = renderDecision(decision)
  assert.match(text, /explicit pathspecs/)
  assert.match(text, /run the Git operation manually/)
  assert.doesNotMatch(text, /internal guard failure/)
})

test('data.git.restore 的 next 接受目录并说明目录可以', () => {
  const files = Array.from({ length: 25 }, (_, index) => `E:/f${index}`)
  const decision = decide({
    ...CLEAN,
    operations: files.map((path) => ({ action: 'git-restore', target: { kind: 'exact', paths: [path] }, recursive: false, preview: false })),
    inventory: { kind: 'exact', count: 25, files, links: [], directories: [], roots: ['E:/'], unknown: [] },
  }, {})
  assert.equal(decision.kind, 'confirm')
  assert.equal(decision.ruleId, 'data.git.restore')
  assert.match(renderDecision(decision), /Restore explicit paths \(a directory is fine\) and verify with git status first\./)
})

test('未知内部故障只指向将其报告给用户', () => {
  const fallback = decide({ ...CLEAN, analysisStatus: 'fault', gaps: [{ kind: 'no-analyzer' }] }, {})
  assert.match(renderDecision(fallback),
    /Next:    Nothing was executed\. This is an internal guard failure with no action available to you; report it to the user with this rule id\./)
})

test('recheck/disposed/missing 各阶段各自携带其特定替代', () => {
  const cases = [
    ['GUARD_RECHECK_FAILED', /split the operation into explicit literal targets so the re-check can enumerate them\./],
    ['ANALYSIS_DISPOSED', /Retry in a new turn \(the guard reloads automatically\); report it if it keeps happening\./],
    ['ANALYSIS_MISSING', /Re-issue the call unchanged; if it repeats, report it with this rule id \(the guard lost its check state\)\./],
  ]
  for (const [stage, pattern] of cases) {
    const text = renderDecision({
      kind: 'deny',
      ruleId: CHECK_FAILED_RULE,
      reason: `execution.check-failed (stage ${stage}): x`,
      trigger: `check failure: ${stage}`,
    })
    assert.match(text, pattern, stage)
  }
})

test('credential.file.read 的 next 说明审批仅在确认后适用', () => {
  const decision = decide({ ...CLEAN, protectedHits: [{ path: '/a/.env', action: 'read-content' }] }, {})
  assert.equal(decision.kind, 'confirm')
  assert.match(renderDecision(decision), /if confirmed, approval applies only to this call\./)
})

test('故障指明真实缺口码，而非崩溃/协议猜测（N4/R8）', () => {
  const named = decide({ ...CLEAN, analysisStatus: 'fault', gaps: [{ code: 'GUARD_PATCH_PARSE_FAILED' }] }, {})
  const namedText = renderDecision(named)
  assert.match(namedText, /Trigger: check failure: GUARD_PATCH_PARSE_FAILED/)
  assert.doesNotMatch(namedText, /crash, protocol damage/)
  assert.doesNotMatch(namedText, /deny without an allow fallback/)

  const fallback = decide({ ...CLEAN, analysisStatus: 'fault', gaps: [{ kind: 'no-analyzer' }] }, {})
  assert.match(fallback.trigger, /analysis fault \(crash, protocol damage, or deadline miss\)/)
  assert.match(renderDecision(fallback), /crash, protocol damage/)
})

test('renderDecision: check-failed 在 Trigger 中携带真实缺口码并省略空 Scope', () => {
  const decision = decide({
    ...CLEAN,
    analysisStatus: 'fault',
    gaps: [{ code: 'GUARD_PATCH_PARSE_FAILED' }],
  }, {})
  assert.equal(decision.kind, 'deny')
  assert.equal(decision.ruleId, CHECK_FAILED_RULE)
  assert.match(decision.trigger, /codes: GUARD_PATCH_PARSE_FAILED/)
  const text = renderDecision(decision)
  assert.match(text, /Trigger: .*GUARD_PATCH_PARSE_FAILED/)
  assert.doesNotMatch(text, /not captured/)
  assert.doesNotMatch(text, /^Scope:/m)
})

test('catastrophic.git-history 提供具体的 tag/branch 替代', () => {
  const decision = decide({
    ...CLEAN,
    operations: [{ action: 'git-history-destroy', target: { kind: 'unknown', reason: 'x', knownScope: [] }, preview: false }],
  }, {})
  const text = renderDecision(decision)
  assert.match(text, /git restore <path> or git checkout -- <path>/)
  assert.match(text, /git tag -d <name>/)
  assert.match(text, /refs\/tags\//)
  assert.match(text, /Deleting a branch is also refused here; do not attempt it\./)
  assert.doesNotMatch(text, /refs\/heads\//)
})

test('credential.file.mutate 提供手工替代', () => {
  const decision = decide({ ...CLEAN, protectedHits: [{ path: '/a/.env', action: 'delete' }] }, {})
  assert.equal(decision.kind, 'confirm')
  assert.match(renderDecision(decision), /or ask the user to make the change manually\./)
})

test('每个 deny 块恰好声明一次「Nothing was executed」', () => {
  const catastrophic = decide({ ...CLEAN, identities: [{ ruleId: 'catastrophic.device', path: '\\\\.\\PHYSICALDRIVE0', action: 'delete' }] }, {})
  const catText = renderDecision(catastrophic)
  assert.match(catText, /Next:    Nothing was executed\. /)
  assert.equal((catText.match(/Nothing was executed\./g) ?? []).length, 1)

  const unknownStage = renderDecision({
    kind: 'deny',
    ruleId: CHECK_FAILED_RULE,
    reason: 'execution.check-failed (stage SOME_UNKNOWN_STAGE): x',
    trigger: 'check failure: SOME_UNKNOWN_STAGE',
  })
  assert.match(unknownStage, /Next:    Nothing was executed\. /)
  assert.equal((unknownStage.match(/Nothing was executed\./g) ?? []).length, 1)

  const checkFailed = decide({ ...CLEAN, analysisStatus: 'fault' }, {})
  const checkText = renderDecision(checkFailed)
  assert.match(checkText, /Next:    Nothing was executed\. This is an internal guard failure with no action available to you/)
  assert.equal((checkText.match(/Nothing was executed\./g) ?? []).length, 1)
})

test('renderDecision: GUARD_SCOPE_CHANGED 阶段替换通用效果与 next', () => {
  const text = renderDecision({
    kind: 'deny',
    ruleId: CHECK_FAILED_RULE,
    reason: 'execution.check-failed (stage GUARD_SCOPE_CHANGED): the confirmed scope changed',
    trigger: 'check failure: GUARD_SCOPE_CHANGED; codes: GUARD_SCOPE_CHANGED',
    scope: { knownScope: ['E:/build'] },
  })
  assert.match(text, /Effect:  The operation or its target set changed between the confirmation and dispatch/)
  assert.match(text, /Next:    Nothing was executed\. Re-issue the call and confirm the scope shown at that time\./)
  assert.doesNotMatch(text, /A required check did not finish/)
})

test('renderDecision: confirm 块指明规则并列出范围', () => {
  const decision = decide({ ...CLEAN, protectedHits: [{ path: '/a/.env', action: 'delete' }] }, {})
  const lines = renderDecision(decision).split('\n')
  assert.match(lines[0], /^\[GUARDRAILS\] CONFIRM credential\.file\.mutate \(credential\)$/)
  assert.match(renderDecision(decision), /Scope:.*\/a\/\.env/)
  assert.match(renderDecision(decision), /Next:/)
})

test('renderDecision: bulk 范围表述为至少 21，绝不精确总数', () => {
  const files = Array.from({ length: 35 }, (_, index) => `E:/f${index}`)
  const decision = decide({
    ...CLEAN,
    operations: deleteOps(files),
    inventory: { kind: 'exact', count: 35, files, links: [], directories: [], roots: ['E:/'], unknown: [] },
  }, {})
  const text = renderDecision(decision)
  assert.match(text, /at least 21/)
  assert.doesNotMatch(text, /35/)
})

test('renderDecision: 在 Trigger 与 Scope 中遮罩类凭据字符串，allow 渲染 null', () => {
  const decision = decide({
    ...CLEAN,
    candidates: [{ kind: 'unverified-effect', reason: 'token sk-abcdefghijklmnopqrstuvwxyz012345 passed around', knownScope: ['/tmp'] }],
  }, {})
  const text = renderDecision(decision)
  assert.match(text, /\[REDACTED(?::[a-z]+)?\]/)
  assert.doesNotMatch(text, /sk-abcdefghijklmnopqrstuvwxyz012345/)

  assert.equal(renderDecision({ kind: 'allow', ruleId: 'data.delete.ordinary' }), null)
  assert.equal(renderDecision(null), null)
  assert.equal(renderDecision(undefined), null)
})

test('renderDecision: check-failed 块使用稳定 id 与执行类别', () => {
  const decision = decide({ ...CLEAN, analysisStatus: 'fault' }, {})
  const lines = renderDecision(decision).split('\n')
  assert.match(lines[0], /^\[GUARDRAILS\] DENY execution\.check-failed \(execution\)$/)
})
