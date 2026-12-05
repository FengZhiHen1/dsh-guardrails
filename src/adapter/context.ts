// 各分析/证据层共享的结构化执行上下文。
//
// 唯一权威定义见 `src/core/facts.ts`（唯一公共契约）。本文件仅保持既有
// 导入路径 `../context.js` 与类型名 `ExecutionContext` 不变，转出该定义；不再重复声明
// 形状，也不含任何运行时代码。

export type { ExecutionContext } from '../core/facts.js'
