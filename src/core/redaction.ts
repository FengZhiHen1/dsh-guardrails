// 本地凭据识别与修正性的内联使用判定。
// 只遮罩可识别的凭据格式；不可辨识的熵值不算证据。

const redactionMarker = (kind: string): string => `[REDACTED:${kind}]`
const PLACEHOLDER = /^(?:your[-_]?|example|sample|placeholder|dummy|test[-_]?|replace|insert|redacted|x{6,}|0{6,})/i
const PROVIDER =
  /\b(?:sk-(?:(?:proj|ant-api\d+)-)?[A-Za-z0-9_-]{32,}|gh[pousr]_[A-Za-z0-9]{36,}|github_pat_[A-Za-z0-9_]{40,}|glpat-[A-Za-z0-9_-]{20,}|xox[baprs]-[A-Za-z0-9-]{24,}|AIza[A-Za-z0-9_-]{35}|npm_[A-Za-z0-9]{36,})\b/g
const BEARER = /\bBearer[ \t]+([A-Za-z0-9._~+/-]{20,}={0,2})(?![A-Za-z0-9._~+/-])/gi
const JWT = /^eyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]{16,}$/
function maskPem(text: string, kinds: Set<string>): string {
  const markers = /-----(BEGIN|END) ((?:(?:RSA|EC|DSA|OPENSSH|ENCRYPTED) )?PRIVATE KEY)-----/g
  const parts: string[] = []
  let cursor = 0
  let start: RegExpMatchArray | undefined
  // 每个标记与每个候选主体只遍历一次，即使输入格式损坏也是如此。
  for (const marker of text.matchAll(markers)) {
    if (marker[1] === 'BEGIN') {
      start = marker
      continue
    }
    if (!start || start[2] !== marker[2]) continue
    const body = text.slice((start.index ?? 0) + start[0].length, marker.index ?? 0).replace(/\s/g, '')
    if (body.length >= 32 && /^[A-Za-z0-9+/=]+$/.test(body)) {
      parts.push(text.slice(cursor, start.index ?? 0), redactionMarker('pem'))
      cursor = (marker.index ?? 0) + marker[0].length
      kinds.add('pem')
    }
    start = undefined
  }
  return parts.length ? parts.join('') + text.slice(cursor) : text
}

function placeholder(value: string): boolean {
  return PLACEHOLDER.test(value) || /(?:example|placeholder|your[_-]?(?:api[_-]?)?(?:key|token))/i.test(value)
}

function jwtCredential(value: string): boolean {
  try {
    const [header, payload] = value.split('.')
    const decodedHeader = JSON.parse(Buffer.from(header, 'base64url').toString('utf8'))
    const decodedPayload = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8'))
    return (
      decodedHeader !== null &&
      typeof decodedHeader === 'object' &&
      typeof decodedHeader.alg === 'string' &&
      decodedHeader.alg !== 'none' &&
      decodedPayload !== null &&
      typeof decodedPayload === 'object' &&
      !Array.isArray(decodedPayload)
    )
  } catch (error) {
    if (error instanceof SyntaxError) return false
    throw error
  }
}

/** 一次遮罩过程中识别出的凭据种类。 */
export interface RedactResult {
  text: string
  changed: boolean
  kinds: string[]
}

/** 遮罩识别出的凭据片段，不保留任何前缀或后缀。
 * 每个标记都注明识别出的种类，以便报告区分来源。
 * @throws {TypeError} 当输入不是文本时。
 */
export function redactText(text: string): RedactResult {
  if (typeof text !== 'string') throw new TypeError('redactText requires a string')
  // eslint-disable-next-line no-control-regex -- 剥离 ANSI 转义序列是有意为之。
  const uncolored = text.replace(/\u001b\[[0-?]*[ -/]*[@-~]/g, '')
  if (uncolored !== text) {
    const redacted = redactText(uncolored)
    if (redacted.changed) return redacted
  }
  const kinds = new Set<string>()
  const replace =
    (kind: string, accepted: (value: string) => boolean = () => true) =>
    (value: string): string => {
      if (placeholder(value) || !accepted(value)) return value
      kinds.add(kind)
      return redactionMarker(kind)
    }
  // 每个识别器只扫描有限输入一次；任何截断都不会暴露尾部。
  let output = maskPem(text, kinds)
  output = output.replace(BEARER, (whole, token) => {
    if (placeholder(token)) return whole
    kinds.add('bearer')
    return `Bearer ${redactionMarker('bearer')}`
  })
  output = output.replace(/[A-Za-z0-9_.-]+/g, (value) =>
    JWT.test(value) ? replace('jwt', jwtCredential)(value) : value,
  )
  output = output.replace(
    PROVIDER,
    replace('provider', (value) => {
      const body = value.replace(
        /^(?:sk-(?:(?:proj|ant-api\d+)-)?|gh[pousr]_|github_pat_|glpat-|xox[baprs]-|AIza|npm_)/,
        '',
      )
      return !placeholder(body)
    }),
  )
  return { text: output, changed: output !== text, kinds: [...kinds] }
}

/** 在内容块中替换识别出的凭据，同时保留其他字段。
 * 每个带有字符串 `text` 的块（text、reasoning 以及可合并扩展的种类）都会被遮罩，
 * 工具名、调用 `arguments` 和附件名同样处理。其他字段从不改写；对于无法证明干净
 * 的投影，适配层会将其扣留。
 * @throws {TypeError} 当输入不是内容块数组时。
 */
export function redactContent(content: unknown): unknown {
  if (!Array.isArray(content)) throw new TypeError('redactContent requires content blocks')
  let changed = false
  const items: unknown[] = content
  const blocks = items.map((raw) => {
    if (!raw || typeof raw !== 'object') return raw
    const block = raw as Record<string, unknown>
    let next: Record<string, unknown> = block
    if (typeof block.text === 'string') {
      const redacted = redactText(block.text)
      if (redacted.changed) {
        next = { ...next, text: redacted.text }
        changed = true
      }
    }
    if (typeof block.arguments === 'string') {
      const redacted = redactText(block.arguments)
      if (redacted.changed) {
        next = { ...next, arguments: redacted.text }
        changed = true
      }
    }
    if (typeof block.name === 'string') {
      const redacted = redactText(block.name)
      if (redacted.changed) {
        next = { ...next, name: redacted.text }
        changed = true
      }
    }
    if (typeof block.toolName === 'string') {
      const redacted = redactText(block.toolName)
      if (redacted.changed) {
        next = { ...next, toolName: redacted.text }
        changed = true
      }
    }
    const attachment = block.attachment
    if (attachment && typeof attachment === 'object') {
      const fields = attachment as Record<string, unknown>
      if (typeof fields.name === 'string') {
        const redacted = redactText(fields.name)
        if (redacted.changed) {
          next = { ...next, attachment: { ...fields, name: redacted.text } }
          changed = true
        }
      }
    }
    return next
  })
  return changed ? blocks : content
}

/** 内部谓词：某条执行命令是否内联了可识别的凭据。
 * 调用方只判断其真假；此处不产生规则 id 或理由（拒绝决策由策略层依据内联凭据事实构建）。
 */
export function inlineCredentialDecision(commands: unknown): boolean {
  if (!Array.isArray(commands)) return false
  for (const raw of commands) {
    const command = raw && typeof raw === 'object' ? (raw as Record<string, unknown>) : {}
    const name = String(command.name ?? '')
      .replace(/^.*[\\/]/, '')
      .replace(/\.exe$/i, '')
      .toLowerCase()
    if (!/^(?:curl|wget|invoke-restmethod|invoke-webrequest|irm|iwr|ssh|scp|docker|npm|pnpm|gh|git)$/.test(name))
      continue
    const args = command.args ?? []
    if (!Array.isArray(args)) continue
    if (
      name === 'git' &&
      !args.some((value) => typeof value === 'string' && /^(?:clone|fetch|push|pull|ls-remote|remote)$/.test(value))
    )
      continue
    if (
      /^(?:docker|npm|pnpm|gh)$/.test(name) &&
      !args.some(
        (value) =>
          typeof value === 'string' &&
          /^(?:login|auth|token|publish|api|--password|--password=|--auth-token)(?:.*)?$/.test(value),
      )
    )
      continue
    for (const value of args) {
      if (typeof value !== 'string' || !redactText(value).changed) continue
      return true
    }
  }
  return false
}
