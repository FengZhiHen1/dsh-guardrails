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

/** 取证层移交观察结果的所有权。分析事实由上游持有，必须复制后才能连同快照一起冻结。 */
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
    operations: structuredClone(analysis.operations),
    candidates: structuredClone(analysis.candidates),
    gaps: structuredClone(analysis.gaps),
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
  return deepFreeze(snapshot)
}
