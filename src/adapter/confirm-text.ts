// confirm-text — human, single-paragraph confirmation copy for the shared card.
//
// Input contract: a structured `Scope` object (the same object a `Decision`
// carries) plus its rule ids. This module renders the user-facing sentence and
// NEVER parses display text back into structure — the scope is consumed directly.
// Internal field names (`non-exempt entries`, `entries`, `directories`, `roots`,
// `unobserved`, flags…) never leak into the card; they are mapped to plain
// language (en + zh).
//
// Field mapping mirrors `core/decision.js` `scopeText` (the agent-block renderer)
// so both audiences derive from the same structure: `files` → targets, `unknown`
// → unenumerable remainder, `count` → the R-07 "at least N" phrase (via the shared
// `scopeCountText`), `notes` → translated notes.
//
// Safety: every string taken from the scope is passed through the shared
// credential redactor before it is displayed, exactly as the old path inherited
// from `renderDecision`'s redacted Scope line. Long lists are truncated for
// display only; the count still comes from the real structured count, so the
// truncation never changes what the machine authorized. Purely presentational —
// it never changes a decision.

import { redactText } from '../core/redaction.js'
import { scopeCountText, type Scope } from '../core/decision.js'

/** One display segment derived from a structured Scope. */
interface Segment {
  key: string
  label: string
  value: string
  items?: string[]
}
/** Shrinking list caps for one render pass. */
interface Limits {
  targets: number
  dirs: number
}

// eslint-disable-next-line @typescript-eslint/no-unused-vars
const LIST_KEYS = new Set([
  'entries',
  'files',
  'links',
  'directories',
  'roots',
  'known scope',
  'unknown',
  'unobserved',
  'protected files',
  'identities',
  'failed checks',
  'non-exempt entries',
  'notes',
])

const ZH_KEY: Record<string, string> = {
  'non-exempt entries': '非豁免条目',
  entries: '目标',
  files: '文件',
  links: '链接',
  directories: '目录',
  roots: '根目录',
  'known scope': '已知范围',
  unknown: '未观察',
  unobserved: '未观察',
  notes: '说明',
  identities: '身份',
  'protected files': '受保护文件',
  'failed checks': '失败检查',
}

const EN_KEY: Record<string, string> = {
  'non-exempt entries': 'non-exempt entries',
  entries: 'targets',
  files: 'files',
  links: 'links',
  directories: 'directories',
  roots: 'roots',
  'known scope': 'known scope',
  unknown: 'unobserved',
  unobserved: 'unobserved',
  notes: 'notes',
  identities: 'identities',
  'protected files': 'protected files',
  'failed checks': 'failed checks',
}

const ACTION_ZH: Record<string, string> = {
  'read-content': '读取内容',
  'copy-content': '复制内容',
  'write-content': '写入内容',
  'truncate-content': '清空内容',
  delete: '删除',
  'move-source': '移动',
  metadata: '查看元数据',
  'git-clean': 'Git 清理',
  'git-restore': 'Git 恢复',
  'git-worktree-remove': '移除工作树',
}

const ACTION_EN: Record<string, string> = {
  'read-content': 'read',
  'copy-content': 'copy',
  'write-content': 'write',
  'truncate-content': 'truncate',
  delete: 'delete',
  'move-source': 'move',
  metadata: 'inspect metadata',
  'git-clean': 'git clean',
  'git-restore': 'git restore',
  'git-worktree-remove': 'remove worktree',
}

/** Known scope notes translated for the card; unknown notes keep their raw text
 * but are labelled as original wording so a user can still tell what they are. */
const ZH_NOTE: Record<string, string> = {
  'unresolved dynamic operand; credential name referenced in text': '动态操作数无法解析；文本中出现凭据名',
  'recursion unproven for an otherwise known target': '已知目标未能证明递归范围',
  'a preceding write in the same call can change this target set before it executes':
    '同一次调用中前置写入可能改变目标集',
  'stdin stream': '标准输入流',
  'merge state / uncommitted changes': '合并状态 / 未提交改动',
}

/** Redact one scope-derived string before display (shared credential redactor). */
function redactValue(value: unknown): string {
  const text = typeof value === 'string' ? value : String(value ?? '')
  if (text === '') return ''
  try {
    const out = redactText(text)
    if (typeof out === 'string') return out
    return typeof out?.text === 'string' ? out.text : text
  } catch {
    return text
  }
}

/** Redact every element of a scope list; non-strings are stringified then redacted. */
function redactList(value: unknown): string[] {
  if (!Array.isArray(value)) return []
  return value.map((entry) => redactValue(typeof entry === 'string' ? entry : String(entry ?? '')))
}

/**
 * Build the internal keyed view of a structured Scope. This replaces the old
 * parse-back of the rendered technical scope string: the fields are read directly
 * from the domain object, so no separator/drive-letter/truncation ambiguity can
 * drop or misclassify a target.
 * @returns {{key:string,label:string,value:string}[]}
 */
function scopeSegmentsFromStructure(scope: unknown): Segment[] {
  const segments: Segment[] = []
  if (!scope || typeof scope !== 'object' || Array.isArray(scope)) return segments
  const s = scope as Record<string, unknown>
  const pushList = (key: string, label: string, values: unknown): void => {
    if (Array.isArray(values) && values.length > 0) {
      const items = redactList(values)
      // `items` keeps the exact structured members (a path may itself contain
      // `; `), so no separator can split or drop a target. `value` is the display
      // join used by the non-delete summaries.
      segments.push({ key, label, value: items.join('; '), items })
    }
  }
  if (Array.isArray(s.identities) && s.identities.length > 0) {
    const value = s.identities
      .map((hit) => {
        const path = redactValue(hit?.path || '(unresolved)')
        return `${redactValue(hit?.ruleId)} at ${path} (${redactValue(hit?.action || 'operation')})`
      })
      .join('; ')
    segments.push({ key: 'identities', label: 'identities', value })
  }
  if (Array.isArray(s.protected) && s.protected.length > 0) {
    const value = s.protected.map((hit) => `${redactValue(hit?.path)} (${redactValue(hit?.action)})`).join('; ')
    segments.push({ key: 'protected files', label: 'protected files', value })
  }
  const countText = scopeCountText(scope as Scope | null | undefined)
  if (countText !== undefined) {
    segments.push({ key: 'non-exempt entries', label: 'non-exempt entries', value: countText })
  }
  pushList('entries', 'entries', s.files)
  pushList('links', 'links', s.links)
  pushList('directories', 'directories', s.directories)
  pushList('roots', 'roots', s.roots)
  pushList('known scope', 'known scope', s.knownScope)
  pushList('unobserved', 'unobserved', s.unknown)
  pushList('notes', 'notes', s.notes)
  if (Array.isArray(s.issues) && s.issues.length > 0) {
    const value = s.issues.map((issue) => redactValue(issue?.kind || issue?.reason || 'unspecified stage')).join('; ')
    segments.push({ key: 'failed checks', label: 'failed checks', value })
  }
  if (s.exemptCount !== undefined) {
    segments.push({
      key: 'rebuildable-exempt entries observed',
      label: 'rebuildable-exempt entries observed',
      value: String(s.exemptCount),
    })
  }
  return segments
}

const splitList = (value: unknown): string[] =>
  String(value ?? '')
    .split('; ')
    .map((entry) => entry.trim())
    .filter((entry) => entry && entry !== '…' && entry !== '...')

/** Structured list members for one segment. Prefers the exact array captured from the
 * domain object; falls back to splitting a joined string only for any legacy shape. */
function segmentItems(segment: Segment): string[] {
  return Array.isArray(segment.items) ? segment.items : splitList(segment.value)
}

function unique(items: string[]): string[] {
  const out: string[] = []
  for (const item of items) if (item && !out.includes(item)) out.push(item)
  return out
}

/** The numeric total from a count value (`21` or `at least 21`), else undefined. */
function numericCount(countRaw: unknown): number | undefined {
  const text = String(countRaw ?? '').trim()
  if (!text) return undefined
  const atLeast = /at least\s+(\d+)/i.exec(text)
  if (atLeast) return Number(atLeast[1])
  const leading = /^\d+/.exec(text)
  return leading ? Number(leading[0]) : undefined
}

/** Render a list. `totalOverride` (a real count) wins over the shown length so a
 * truncated `renderList` (`a; b; …`) still reports the true total, never the ellipsis. */
function formatZhList(items: string[], max: number, totalOverride?: number): string {
  const list = unique(items)
  const total = Number.isFinite(totalOverride) && (totalOverride as number) > list.length ? totalOverride : list.length
  if (total === 0) return ''
  if (total === list.length && list.length <= max) return list.join('、')
  const shown = list.slice(0, max)
  return `${shown.join('、')}${shown.length > 0 ? ' ' : ''}等共 ${total} 项`
}

function formatEnList(items: string[], max: number, totalOverride?: number): string {
  const list = unique(items)
  const total = Number.isFinite(totalOverride) && (totalOverride as number) > list.length ? totalOverride : list.length
  if (total === 0) return ''
  if (total === list.length && list.length <= max) return list.join(', ')
  const shown = list.slice(0, max)
  return `${shown.join(', ')}${shown.length > 0 ? ', ' : ''}and ${total} total`
}

function countEn(value: unknown): string {
  const text = String(value ?? '').trim()
  const atLeast = /at least\s+(\d+)/i.exec(text)
  if (atLeast) return `at least ${atLeast[1]}`
  const leading = /^\d+/.exec(text)
  return leading ? leading[0] : text || 'some'
}

/** English singular/plural for the entry noun based on the leading count. */
function entryWordEn(value: unknown): string {
  const text = String(value ?? '').trim()
  const atLeast = /at least\s+(\d+)/i.exec(text)
  const leading = /^\d+/.exec(text)
  const number = atLeast ? atLeast[1] : leading ? leading[0] : undefined
  return number === '1' ? 'entry' : 'entries'
}

/** Entry-count phrase for the dedicated move/worktree cards (empty when absent). */
function countPhraseZh(countRaw: unknown): string {
  const text = String(countRaw ?? '').trim()
  if (!text) return ''
  const atLeast = /at least\s+(\d+)/i.exec(text)
  if (atLeast) return `至少 ${atLeast[1]} 个条目`
  const leading = /^\d+/.exec(text)
  return leading ? `${leading[0]} 个条目` : ''
}

function countPhraseEn(countRaw: unknown): string {
  const text = String(countRaw ?? '').trim()
  if (!text) return ''
  const atLeast = /at least\s+(\d+)/i.exec(text)
  if (atLeast) return `at least ${atLeast[1]} entries`
  const leading = /^\d+/.exec(text)
  return leading ? `${leading[0]} ${entryWordEn(text)}` : ''
}

/** Chinese delete head without stray spaces: 若干 / 至少 N / N. */
function deleteHeadZh(countRaw: unknown): string {
  const text = String(countRaw ?? '').trim()
  if (!text) return '将删除若干条目'
  const atLeast = /at least\s+(\d+)/i.exec(text)
  if (atLeast) return `将删除至少 ${atLeast[1]} 个条目`
  const leading = /^\d+/.exec(text)
  return leading ? `将删除 ${leading[0]} 个条目` : '将删除若干条目'
}

/** Extract the `.git` path from an unobserved "would also be destroyed" note. */
function gitDestroyPath(value: unknown): string {
  if (typeof value !== 'string' || !/\.git|git metadata/i.test(value)) return ''
  const cleaned = value.replace(/\s*would also be destroyed.*$/i, '').trim()
  const at = /\bat\s+(.+)$/i.exec(cleaned)
  if (at) return at[1].trim()
  const parenthesized = /\(([^)]*)\)/.exec(value)
  return parenthesized ? parenthesized[1] : ''
}

/** Drop the English boilerplate but keep meaning for a non-git unobserved note. */
function unobservedZh(value: unknown): string {
  return String(value)
    .replace(/\s*would also be destroyed\s*/i, ' ')
    .replace(/\bgit metadata\b/gi, 'Git 元数据')
    .replace(/^(.+?)\s+at\s+(.+)$/i, '$1（$2）')
    .trim()
}

function translateActionsZh(value: unknown): string {
  return String(value).replace(/\s*\(([a-z][a-z-]*)\)/g, (match, action) =>
    ACTION_ZH[action] ? `（${ACTION_ZH[action]}）` : match,
  )
}

function translateActionsEn(value: unknown): string {
  return String(value).replace(/\s*\(([a-z][a-z-]*)\)/g, (match, action) =>
    ACTION_EN[action] ? ` (${ACTION_EN[action]})` : match,
  )
}

/** One note translated for Chinese display (known map first). */
function noteZhValue(note: string): string | undefined {
  return ZH_NOTE[note] ?? ZH_NOTE[note.trim()] ?? undefined
}

/** Split a notes value into known notes using greedy longest matching, so a
 * compound known note (`a; b`) is never broken into two unknown fragments. */
function splitNotes(value: unknown): string[] {
  const whole = String(value ?? '').trim()
  if (!whole) return []
  const parts = whole
    .split('; ')
    .map((note) => note.trim())
    .filter(Boolean)
  const notes = []
  let index = 0
  while (index < parts.length) {
    let matched = false
    for (let end = parts.length; end > index; end -= 1) {
      const candidate = parts.slice(index, end).join('; ')
      if (noteZhValue(candidate)) {
        notes.push(candidate)
        index = end
        matched = true
        break
      }
    }
    if (!matched) {
      notes.push(parts[index])
      index += 1
    }
  }
  return notes
}

function renderNotesZh(notes: string[]): string {
  const mapped = []
  const unknown = []
  for (const note of notes) {
    const known = noteZhValue(note)
    if (known) mapped.push(known)
    else if (note) unknown.push(note)
  }
  const parts = []
  if (mapped.length > 0) parts.push(`说明：${mapped.join('；')}`)
  for (const note of unknown) parts.push(`说明（原文）：${note}`)
  return parts.join('；')
}

function renderNotesEn(notes: string[]): string {
  const list = unique(notes)
  return list.length > 0 ? `Note: ${list.join('; ')}` : ''
}

function humanScopeZh(segments: Segment[]): string {
  const parts = []
  for (const segment of segments) {
    if (!segment.key) {
      if (segment.value) parts.push(segment.value)
      continue
    }
    if (segment.key === 'notes') {
      const notes = renderNotesZh(splitNotes(segment.value))
      if (notes) parts.push(notes)
      continue
    }
    const label = ZH_KEY[segment.key] ?? segment.label ?? segment.key
    const value = translateActionsZh(segment.value)
    if (value) parts.push(`${label}：${value}`)
  }
  return parts.join('；')
}

function humanScopeEn(segments: Segment[]): string {
  const parts = []
  for (const segment of segments) {
    if (!segment.key) {
      if (segment.value) parts.push(segment.value)
      continue
    }
    if (segment.key === 'notes') {
      const notes = renderNotesEn(splitNotes(segment.value))
      if (notes) parts.push(notes)
      continue
    }
    const label = EN_KEY[segment.key] ?? segment.label ?? segment.key
    const value = translateActionsEn(
      String(segment.value)
        .replace(/\s*would also be destroyed\s*/i, ' ')
        .trim(),
    )
    if (value) parts.push(`${label}: ${value}`)
  }
  return parts.join('; ')
}

/** Shared extraction for delete-family scopes. Unknown flags/keys stay out of the
 * card (they remain in the audit reason); `notes` are carried for the card. */
function deleteClauses(segments: Segment[]): {
  countRaw: string
  gitPath: string
  includesGitMetadata: boolean
  targets: string[]
  dirs: string[]
  unenumerable: string[]
  notes: string[]
} {
  let countRaw = ''
  let gitPath = ''
  const targets = []
  const dirs = []
  const rawFlags = []
  const unenumerable = []
  const notes = []
  for (const segment of segments) {
    if (!segment.key) {
      if (segment.value) rawFlags.push(segment.value)
      continue
    }
    switch (segment.key) {
      case 'non-exempt entries':
        countRaw = segment.value
        break
      case 'entries':
      case 'files':
      case 'links':
      case 'known scope':
        targets.push(...segmentItems(segment))
        break
      case 'directories':
      case 'roots':
        // roots and directories that repeat each other are de-duplicated in display.
        dirs.push(...segmentItems(segment))
        break
      case 'unobserved':
      case 'unknown':
        for (const item of segmentItems(segment)) {
          // The git flag is folded into "also destroys Git metadata", never listed here.
          if (item === 'git-metadata-inside-tree') {
            rawFlags.push(item)
            continue
          }
          const path = gitDestroyPath(item)
          if (path) {
            if (!gitPath) gitPath = path
          } else {
            unenumerable.push(unobservedZh(item))
          }
        }
        break
      case 'notes':
        notes.push(...(Array.isArray(segment.items) ? segment.items : splitNotes(segment.value)))
        break
      default:
        // Unknown keyed segment: keep only its value; the card marks token-like
        // values as "original wording" rather than leaking the internal key label.
        unenumerable.push(segment.value)
    }
  }
  // Known flag: `git-metadata-inside-tree` is redundant when the .git destruction
  // note already covers it; otherwise it becomes a human "includes Git metadata".
  let includesGitMetadata = false
  for (const flag of rawFlags) {
    if (flag === 'git-metadata-inside-tree') {
      if (gitPath) continue
      includesGitMetadata = true
    }
  }
  return { countRaw, gitPath, includesGitMetadata, targets, dirs, unenumerable, notes }
}

/** One non-enumerable part for Chinese: token-like values get an "原文" marker. */
function unenumerableEntryZh(item: unknown): string {
  const text = String(item ?? '').trim()
  if (!text) return ''
  return /[\s*]/.test(text) ? text : `原文：${text}`
}

function renderDeleteZh(segments: Segment[], ruleIds: string[], limits: Limits): string {
  const { countRaw, gitPath, includesGitMetadata, targets, dirs, unenumerable, notes } = deleteClauses(segments)
  const head = `${deleteHeadZh(countRaw)}（规则 ${ruleIds.join(',')}）`
  const clauses = []
  const shownTargets = formatZhList(targets, limits.targets, numericCount(countRaw))
  if (shownTargets) clauses.push(`目标：${shownTargets}`)
  const shownDirs = formatZhList(dirs, limits.dirs)
  if (shownDirs) clauses.push(`涉及目录：${shownDirs}`)
  if (gitPath) clauses.push(`另将销毁：.git 元数据（${gitPath}）`)
  if (includesGitMetadata) clauses.push('范围内含 Git 元数据')
  const unenumerableText = formatZhList(unenumerable.map(unenumerableEntryZh), 2)
  if (unenumerableText) clauses.push(`另含无法枚举的部分：${unenumerableText}`)
  const noteText = renderNotesZh(notes)
  if (noteText) clauses.push(noteText)
  const tail = clauses.length > 0 ? `${head}。${clauses.join('；')}` : head
  return `需要你确认（仅本次）：${tail}。批准只对本次调用有效。`
}

function renderDeleteEn(segments: Segment[], ruleIds: string[], limits: Limits): string {
  const { countRaw, gitPath, includesGitMetadata, targets, dirs, unenumerable, notes } = deleteClauses(segments)
  const head = `it will delete ${countEn(countRaw)} ${entryWordEn(countRaw)} (rule ${ruleIds.join(',')})`
  const clauses = []
  const shownTargets = formatEnList(targets, limits.targets, numericCount(countRaw))
  if (shownTargets) clauses.push(`Targets: ${shownTargets}`)
  const shownDirs = formatEnList(dirs, limits.dirs)
  if (shownDirs) clauses.push(`directories: ${shownDirs}`)
  if (gitPath) clauses.push(`also destroys: Git metadata (${gitPath})`)
  if (includesGitMetadata) clauses.push('also includes Git metadata')
  const unenumerableText = formatEnList(unenumerable.map(String), 2)
  if (unenumerableText) clauses.push(`Not enumerable: ${unenumerableText}`)
  const noteText = renderNotesEn(notes)
  if (noteText) clauses.push(noteText)
  const tail = clauses.length > 0 ? `${head}. ${clauses.join('; ')}` : head
  return `Confirmation needed (this call only): ${tail}. The approval applies to this call only.`
}

function worktreeNoteZh(notes: string[]): string {
  const mapped = notes.map((note) => noteZhValue(note) ?? `原文：${note}`)
  return mapped.join('；')
}

function worktreeNoteEn(notes: string[]): string {
  return notes.join('; ')
}

function renderWorktreeZh(segments: Segment[], ruleIds: string[], limits: Limits): string {
  const { countRaw, targets, dirs, notes } = deleteClauses(segments)
  const noteText = worktreeNoteZh(notes)
  const countText = countPhraseZh(countRaw)
  const extras = []
  const shownTargets = formatZhList(targets, limits.targets)
  if (shownTargets) extras.push(`目标：${shownTargets}`)
  const shownDirs = formatZhList(dirs, limits.dirs)
  if (shownDirs) extras.push(`涉及目录：${shownDirs}`)
  const listText = extras.length > 0 ? `${extras.join('；')}；` : ''
  return `需要你确认（仅本次）：将移除 Git 工作树${noteText ? `（${noteText}）` : ''}${countText ? `，涉及 ${countText}` : ''}。${listText}批准只对本次调用有效。`
}

function renderWorktreeEn(segments: Segment[], ruleIds: string[], limits: Limits): string {
  const { countRaw, targets, dirs, notes } = deleteClauses(segments)
  const noteText = worktreeNoteEn(notes)
  const countText = countPhraseEn(countRaw)
  const extras = []
  const shownTargets = formatEnList(targets, limits.targets)
  if (shownTargets) extras.push(`Targets: ${shownTargets}`)
  const shownDirs = formatEnList(dirs, limits.dirs)
  if (shownDirs) extras.push(`directories: ${shownDirs}`)
  const listText = extras.length > 0 ? `${extras.join('; ')}. ` : ''
  return `Confirmation needed (this call only): it will remove a Git worktree${noteText ? ` (${noteText})` : ''}${countText ? `, affecting ${countText}` : ''}. ${listText}The approval applies to this call only.`
}

function renderMoveZh(segments: Segment[], ruleIds: string[], limits: Limits): string {
  const { countRaw, targets, dirs, notes } = deleteClauses(segments)
  const countText = countPhraseZh(countRaw)
  const noteText = renderNotesZh(notes)
  const extras = []
  const shownTargets = formatZhList(targets, limits.targets)
  if (shownTargets) extras.push(`目标：${shownTargets}`)
  const shownDirs = formatZhList(dirs, limits.dirs)
  if (shownDirs) extras.push(`涉及目录：${shownDirs}`)
  const listText = extras.length > 0 ? `${extras.join('；')}。` : ''
  return `需要你确认（仅本次）：将移动这些来源（原位置不再保留）${countText ? `，涉及 ${countText}` : ''}。${listText}${noteText ? `${noteText}。` : ''}批准只对本次调用有效。`
}

function renderMoveEn(segments: Segment[], ruleIds: string[], limits: Limits): string {
  const { countRaw, targets, dirs, notes } = deleteClauses(segments)
  const countText = countPhraseEn(countRaw)
  const noteText = renderNotesEn(notes)
  const extras = []
  const shownTargets = formatEnList(targets, limits.targets)
  if (shownTargets) extras.push(`Targets: ${shownTargets}`)
  const shownDirs = formatEnList(dirs, limits.dirs)
  if (shownDirs) extras.push(`directories: ${shownDirs}`)
  const listText = extras.length > 0 ? `${extras.join('; ')}. ` : ''
  return `Confirmation needed (this call only): it will move these sources (the original locations will not remain)${countText ? `, affecting ${countText}` : ''}. ${listText}${noteText ? `${noteText}. ` : ''}The approval applies to this call only.`
}

const LIMIT_START: Limits = { targets: 6, dirs: 3 }
const MAX_LENGTH = 600

/** Build with shrinking list caps until it fits, then hard-cap as a last resort. */
function renderLimited(
  render: (segments: Segment[], ruleIds: string[], limits: Limits) => string,
  segments: Segment[],
  ruleIds: string[],
): string {
  let limits = { ...LIMIT_START }
  let out = render(segments, ruleIds, limits)
  while (out.length > MAX_LENGTH && (limits.targets > 1 || limits.dirs > 1)) {
    limits = {
      targets: Math.max(1, limits.targets - 1),
      dirs: Math.max(1, limits.dirs - 1),
    }
    out = render(segments, ruleIds, limits)
  }
  return out.length > MAX_LENGTH ? `${out.slice(0, MAX_LENGTH)}…` : out
}

const DELETE_PREFIXES = ['data.delete.', 'data.git.', 'data.move.']

/**
 * Human single-paragraph confirmation copy for one structured verdict scope.
 * Display only: consumes the `Scope` object directly (never parses text).
 * @param {object|null|undefined} scope structured Scope from a Decision
 * @param {string[]} ruleIds
 * @returns {{ en: string, zh: string }} never throws, never empty.
 */
export function confirmSummary(scope: unknown, ruleIds: unknown): { en: string; zh: string } {
  const ids = Array.isArray(ruleIds) ? ruleIds.map(String).filter(Boolean) : []
  const segments = scopeSegmentsFromStructure(scope)
  if (segments.length === 0) {
    // Unknown/empty scope: keep a safe one-paragraph fallback, never undefined.
    return {
      zh: `需要你确认（仅本次）：该操作（规则 ${ids.join(',')}）。批准只对本次调用有效。`,
      en: `Confirmation needed (this call only): this operation (rule ${ids.join(',')}). The approval applies to this call only.`,
    }
  }
  const isDelete = ids.some((id) => DELETE_PREFIXES.some((prefix) => id.startsWith(prefix)))
  if (isDelete) {
    if (ids.includes('data.git.worktree')) {
      return {
        zh: renderLimited(renderWorktreeZh, segments, ids),
        en: renderLimited(renderWorktreeEn, segments, ids),
      }
    }
    if (ids.includes('data.move.source')) {
      return {
        zh: renderLimited(renderMoveZh, segments, ids),
        en: renderLimited(renderMoveEn, segments, ids),
      }
    }
    return {
      zh: renderLimited(renderDeleteZh, segments, ids),
      en: renderLimited(renderDeleteEn, segments, ids),
    }
  }
  const zhScope = humanScopeZh(segments)
  const enScope = humanScopeEn(segments)
  return {
    zh: `需要你确认（仅本次）：${zhScope || '该操作'}（规则 ${ids.join(',')}）。批准只对本次调用有效。`,
    en: `Confirmation needed (this call only): ${enScope || 'this operation'} (rule ${ids.join(',')}). The approval applies to this call only.`,
  }
}
