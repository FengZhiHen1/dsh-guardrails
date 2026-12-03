// Minimal TypeScript ESM plugin used only to answer Issue #2 question 1:
// can a tsc-built ESM entry load and activate in the real DSH 0.2.2-rc.2 runtime?
//
// The plugin does one observable, harmless thing: it registers a read-only probe tool
// whose execute increments an exported counter and returns a fixed resource string.
// Nothing here touches the filesystem beyond reading its own bundled resource.
import z from '@deepseek-ai/schemastery'
import { readResource } from './resource.js'

export { readResource } from './resource.js'

export const name = 'ts-esm-sample'
export const inject = ['tools'] as const

export const Config = z.object({
  greeting: z.string().default('hello from TS'),
  probeToolName: z.string().default('ts_esm_sample_probe'),
}).default({})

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

// Observable activation/execution counters so a test can assert the compiled entry was
// really mounted and its probe tool really dispatched.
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
