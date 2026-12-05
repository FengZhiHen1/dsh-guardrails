// 各分析/证据层共享的结构化执行上下文。
//
// #10：原先 `UnitContext`（analysis/index.ts）、`CommandContext`（command-types.ts）与
// `OperationContext`（evidence/types.ts）各自重复定义同一形状；这里收敛为唯一权威定义，
// 其余文件通过类型别名引用，消除重复定义。全部字段可选并保留索引签名，允许各层附加字段。

/** 执行上下文：分析输入、操作事实与证据对象共用的结构化上下文（全部字段可选）。 */
export interface ExecutionContext {
  [key: string]: unknown
  domain?: string
  cwd?: string
  platform?: string
  distribution?: string
  user?: string
}
