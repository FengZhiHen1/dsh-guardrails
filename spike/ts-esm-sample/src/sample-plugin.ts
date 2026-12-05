// 仅用于回答 Issue #2 问题 1 的最小 TypeScript ESM 插件：
// 一个由 tsc 构建出的 ESM 入口能否在真实的 DSH 0.2.2-rc.2 运行时中加载并激活？
//
// 这个插件只做一件可观察且无害的事：注册一个只读探针工具，
// 其 execute 会递增导出的计数器并返回一段固定的资源字符串。
// 除读取自身打包的资源外，这里不触碰文件系统。
import z from '@deepseek-ai/schemastery'
import { readResource } from './resource.js'

export { readResource } from './resource.js'

export const name = 'ts-esm-sample'
export const inject = ['tools'] as const

export const Config = z
  .object({
    greeting: z.string().default('hello from TS'),
    probeToolName: z.string().default('ts_esm_sample_probe'),
  })
  .default({})

export interface SampleConfig {
  greeting?: string
  probeToolName?: string
}

interface ToolDefinition {
  name: string
  description: string
  parameters: Record<string, unknown>
  output: { schema: Record<string, unknown>; render: (args: unknown, value: unknown) => unknown[] }
  execute: (args: unknown) => Promise<string>
}

interface ApplyContext {
  tools: { register(definition: ToolDefinition): unknown }
  effect(callback: () => void | (() => void)): unknown
  logger?: (name: string) => { debug(...args: unknown[]): void }
}

// 可观察的激活/执行计数，供测试断言编译入口确实被挂载、探针工具确实被派发。
export const state = { activations: 0, executions: 0, lastOutput: '' }

export function apply(ctx: ApplyContext, config: SampleConfig = {}): void {
  state.activations += 1
  const greeting = config.greeting ?? 'hello from TS'
  const probeToolName = config.probeToolName ?? 'ts_esm_sample_probe'
  ctx.effect(() => {})
  ctx.tools.register({
    name: probeToolName,
    description: 'Read-only diagnostic tool registered by the TypeScript ESM sample plugin.',
    parameters: { type: 'object', properties: {}, additionalProperties: false },
    output: {
      schema: { type: 'string' },
      render: (_args: unknown, value: unknown) => [{ type: 'text', text: String(value) }],
    },
    execute: async () => {
      state.executions += 1
      const output = `${greeting} | resource=${readResource()}`
      state.lastOutput = output
      ctx.logger?.('ts-esm-sample').debug('probe executed')
      return output
    },
  })
}
