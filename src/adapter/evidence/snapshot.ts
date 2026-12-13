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
 * 把盘存状态与分析事实组装成只读的结构化证据快照（单一快照装配点，降低 collect 耦合）。
 * 证据层自身产出的观察结果在此深冻结；上游分析事实与外部输入只读转发、不冻结也不改写。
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
    // 明晰所有权：快照持有操作/候选/缺口数组的**独立副本**（浅拷贝数组容器），不再与
    // 分析结果共享同一可变数组。装配后调用方再改动源引用（push/pop/重排/reassign）都不会
    // 改变快照，判定也因此不漂移；元素对象本身仍按只读转发处理，不在此冻结或改写上游。
    operations: [...analysis.operations],
    candidates: [...analysis.candidates],
    gaps: [...analysis.gaps],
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
