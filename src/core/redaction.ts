// Local credential recognition and corrective inline-use decisions.
// Only recognizable credential formats are masked; opaque entropy is not evidence.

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
  // Each marker and each candidate body is visited once, even for malformed input.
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

/** The credential kinds recognized in one redaction pass. */
export interface RedactResult {
  text: string
  changed: boolean
  kinds: string[]
}

/** Mask recognized credential spans, retaining no prefix or suffix.
 * Each marker names the recognized kind so reports can distinguish the source.
 * @throws {TypeError} If input is not text.
 */
export function redactText(text: string): RedactResult {
  if (typeof text !== 'string') throw new TypeError('redactText requires a string')
  // eslint-disable-next-line no-control-regex -- stripping ANSI escape sequences is intentional.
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
  // Each recognizer scans the finite input once; no truncation can expose a tail.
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

/** Replace recognized credentials in content blocks while preserving other fields.
 * Every block with a string `text` (text, reasoning, merge-extensible kinds) is
 * masked, as are tool names, call `arguments`, and attachment names. Other fields
 * are never rewritten; the adapter withholds a projection it cannot prove clean.
 * @throws {TypeError} If input is not an array of content blocks.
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

/** Internal predicate: whether an execution command inlines a recognizable credential.
 * Callers only test its truthiness; no rule id or reason is emitted here (the deny
 * decision is built by the policy layer from the inline-credential fact).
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
