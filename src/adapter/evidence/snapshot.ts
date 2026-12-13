// 证据快照装配与冻结：纯装配逻辑——把盘存状态与分析事实
// 组装成只读的结构化 EvidenceSnapshot。纯函数、无 I/O（finalizeInventory 只读累积状态）。

import { finalizeInventory } from './inventory.js'
import type { EvidenceOperation, EvidenceSnapshot, InventoryState } from './types.js'
import type { EmittedRiskFinding, ReadonlyAnalysisResult } from '../../core/facts.js'

/** 装配所需的分析事实输入——公共契约 `ReadonlyAnalysisResult` 的只读投影：操作以
 * 证据层读取视图 `EvidenceOperation` 呈现，风险发现保留分析层发出的动态形态。
 * 不在此另立一套字段；`status`/`operations`/`candidates`/`gaps`/凭据标志均取自契约。 */
export type SnapshotAnalysis = ReadonlyAnalysisResult<EvidenceOperation, EmittedRiskFinding>

/** 递归冻结对象图（容忍循环与已冻结值）。 */
function deepFreeze<T>(value: T): T {
  if (value && typeof value === 'object' && !Object.isFrozen(value)) {
    Object.freeze(value)
    for (const key of Object.keys(value as Record<string, unknown>)) {
      deepFreeze((value as Record<string, unknown>)[key])
    }
  }
  return value
}

/** 冻结证据快照里由证据层自身产出的裁决/展示数据，防止下游误改。
 * 只冻结观察结果；上游分析事实（operations/candidates/gaps）与外部输入不在冻结之列——
 * 下游通过只读视图消费它们，但冻结会污染上游对象。 */
function freezeEvidenceSnapshot(snapshot: EvidenceSnapshot): void {
  deepFreeze(snapshot.inventory)
  deepFreeze(snapshot.identities)
  deepFreeze(snapshot.protectedHits)
  deepFreeze(snapshot.exemptions)
  deepFreeze(snapshot.issues)
  deepFreeze(snapshot.operationScopes)
  deepFreeze(snapshot.operationGitEvidence)
  if (snapshot.gitRisk) deepFreeze(snapshot.gitRisk)
}

/**
 * 深拷贝一份证据快照自有的事实数组，使快照与上游分析结果**不共享任何可变嵌套值**
 *（数组、元素对象、`target`/`knownScope`/`details`/`gaps` 等嵌套结构全部隔开）。
 *
 * 用 `structuredClone`：它正确处理嵌套对象/数组、循环引用与 `undefined`，且对不支持的
 * 值（函数、符号等）**抛出 `DataCloneError`**，而不是静默降级或走 JSON（JSON 会丢
 * undefined/特殊值、把循环拍平、把非字符串键转字符串）。分析层产出的操作/候选/缺口都是
 * 纯数据（对象/数组/字符串/数字/布尔/null），故不会触发该异常；若未来某提供者传入不可克隆
 * 值，异常会如实上抛而不是被吞掉。拷贝后再 `deepFreeze`，因此快照只读而**不冻结上游**。
 */
function cloneFacts<T>(value: readonly T[]): T[] {
  const cloned = structuredClone(value) as T[]
  deepFreeze(cloned)
  return cloned
}

/**
 * 把盘存状态与分析事实组装成只读的结构化证据快照（单一快照装配点，降低 collect 耦合）。
 * 证据层自身产出的观察结果在此深冻结；上游分析事实与外部输入**深拷贝后**再冻结（快照
 * 独占、递归只读），既隔离嵌套可变值，又不冻结上游持有对象——上游保持原样、可继续使用。
 */
export function assembleEvidenceSnapshot(
  state: InventoryState,
  analysis: SnapshotAnalysis,
  extras: {
    identities: EvidenceSnapshot['identities']
    protectedHits: EvidenceSnapshot['protectedHits']
    issues: EvidenceSnapshot['issues']
    operationScopes: (readonly string[])[]
    operationGitEvidence: boolean[]
    gitRisk: EvidenceSnapshot['gitRisk']
  },
): EvidenceSnapshot {
  const snapshot: EvidenceSnapshot = {
    analysisStatus: analysis.status,
    // 明晰所有权：深拷贝操作/候选/缺口（隔离嵌套可变值），并冻结副本使其递归只读。
    // 上游分析结果不被冻结、不被改写，装配后任意改动源（含嵌套 target/knownScope/... 或
    // 重排/push/reassign）都不会改变快照，判定也因此不漂移。
    operations: cloneFacts(analysis.operations),
    candidates: cloneFacts(analysis.candidates),
    gaps: cloneFacts(analysis.gaps),
    identities: extras.identities,
    inventory: finalizeInventory(state),
    protectedHits: extras.protectedHits,
    exemptions: state.exemptions,
    issues: extras.issues,
    operationScopes: extras.operationScopes,
    operationGitEvidence: extras.operationGitEvidence,
    // 宿主机收集原样转发分析凭据标志（凭据面）。
    ...(analysis.inlineCredential !== undefined ? { inlineCredential: analysis.inlineCredential } : {}),
    ...(analysis.credentialTextMention !== undefined ? { credentialTextMention: analysis.credentialTextMention } : {}),
    ...(extras.gitRisk ? { gitRisk: extras.gitRisk } : {}),
  }
  freezeEvidenceSnapshot(snapshot)
  return snapshot
}
