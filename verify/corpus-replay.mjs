// Replay historical credential text as data. Current execution and policy
// expectations live in the target suites, with their own evidence fixtures.
//
// Text cases are decided here: every checked case proves the `changed` verdict,
// the absence of a residual recognizable credential, a consistent `kinds` list,
// and that non-credential text is preserved. Command cases carry policy
// expectations that this text-replay script cannot evaluate; their distribution
// is reported and they are explicitly out of scope.
import { readFile, writeFile } from 'node:fs/promises'
import { resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { redactText } from '../dist/src/core/redaction.js'

const MARKER = /\[REDACTED:([a-z]+)\]/g
const ANSI = /\u001b\[[0-?]*[ -/]*[@-~]/g

function markerKindsOf(text) {
  return [...text.matchAll(MARKER)].map((match) => match[1])
}

function stripMarkers(text) {
  return text.replace(MARKER, '')
}

function stripAnsi(text) {
  return text.replace(ANSI, '')
}

function sameSet(left, right) {
  const a = new Set(left)
  const b = new Set(right)
  return a.size === b.size && [...a].every((value) => b.has(value))
}

/** The recognizers normalize the Bearer keyword casing and collapse its separator. */
function normalizeSkeleton(text) {
  return text.replace(/\bbearer\b/gi, 'Bearer').replace(/[ \t]+/g, ' ')
}

function isSubsequence(candidate, source) {
  let index = 0
  for (const character of candidate) {
    index = source.indexOf(character, index)
    if (index === -1) return false
    index += 1
  }
  return true
}

/** Exact credential spans derivable from whitespace tokens, one marker per token. */
function locateFragments(text) {
  const fragments = []
  for (const token of text.split(/\s+/)) {
    if (!token) continue
    const redacted = redactText(token)
    if (!redacted.changed) continue
    const markers = [...redacted.text.matchAll(MARKER)]
    if (markers.length !== 1) continue
    const prefix = redacted.text.slice(0, markers[0].index)
    const suffix = redacted.text.slice(markers[0].index + markers[0][0].length)
    if (!token.startsWith(prefix) || !token.endsWith(suffix)) continue
    const fragment = token.slice(prefix.length, token.length - suffix.length)
    if (fragment) fragments.push(fragment)
  }
  return fragments
}

function removeAll(text, fragments) {
  let rest = text
  for (const fragment of fragments) rest = rest.split(fragment).join('')
  return rest
}

function analyzeCase(entry) {
  const base = { id: entry.id, status: 'not-run', mismatches: [], verdict: 'none', kindsChecked: false }
  if (entry.replay === false || typeof entry.expectedChanged !== 'boolean') return base
  const outcome = redactText(entry.text)
  const mismatches = []
  const markerKinds = markerKindsOf(outcome.text)
  let kindsChecked = false
  if (Array.isArray(entry.expectedKinds)) {
    kindsChecked = true
    if (!sameSet(markerKinds, entry.expectedKinds) || !sameSet(outcome.kinds, entry.expectedKinds)) mismatches.push('kinds')
  } else if (outcome.changed) {
    // No fixture kind list: require the reported kinds to describe the markers.
    kindsChecked = true
    if (!sameSet(markerKinds, outcome.kinds)) mismatches.push('kinds')
  }
  if (outcome.changed !== entry.expectedChanged) mismatches.push('redaction')
  if (entry.expectedChanged === false) {
    if (outcome.text !== entry.text) mismatches.push('not-equal')
    return { ...base, status: 'checked', changed: outcome.changed, verdict: 'strict', kindsChecked, mismatches }
  }
  // expectedChanged === true: prove no residue, no raw fragment, preserved text.
  const uncolored = stripAnsi(entry.text)
  const fragments = locateFragments(uncolored)
  if (redactText(outcome.text).changed) mismatches.push('residue')
  if (markerKinds.length > 0) {
    if (outcome.text.length >= uncolored.length) mismatches.push('length')
  } else if (outcome.text !== uncolored) {
    // The change came from ANSI normalization alone.
    mismatches.push('not-equal')
  }
  for (const fragment of fragments) {
    if (outcome.text.includes(fragment)) {
      mismatches.push('fragment')
      break
    }
  }
  let verdict = 'basic'
  if (fragments.length > 0 && fragments.length === markerKinds.length) {
    verdict = 'strict'
    if (normalizeSkeleton(removeAll(uncolored, fragments)) !== normalizeSkeleton(stripMarkers(outcome.text))) mismatches.push('noncredential')
  } else if (!isSubsequence(normalizeSkeleton(stripMarkers(outcome.text)), normalizeSkeleton(uncolored))) {
    // Without exact spans, the masked text must at least be a subsequence of the input.
    mismatches.push('noncredential')
  }
  return { ...base, status: 'checked', changed: outcome.changed, verdict, kindsChecked, mismatches }
}

export function replayCredentialCorpus(data) {
  if (!Array.isArray(data?.textCases) || data.textCases.length > 10_000) {
    throw new TypeError('Expected a bounded array of credential text cases')
  }
  const results = data.textCases.map(analyzeCase)
  const skipped = results.filter((entry) => entry.status === 'not-run').length
  const checked = results.filter((entry) => entry.status === 'checked')
  const mismatched = results.filter((entry) => entry.mismatches.length).length
  const distribution = {}
  for (const commandCase of Array.isArray(data.commandCases) ? data.commandCases : []) {
    const kind = typeof commandCase.expectedKind === 'string' ? commandCase.expectedKind : 'unknown'
    distribution[kind] = (distribution[kind] ?? 0) + 1
  }
  return {
    total: results.length,
    checked: checked.length,
    skipped,
    mismatched,
    strict: checked.filter((entry) => entry.verdict === 'strict').length,
    basic: checked.filter((entry) => entry.verdict === 'basic').length,
    kindsChecked: checked.filter((entry) => entry.kindsChecked).length,
    commandCases: {
      total: Array.isArray(data.commandCases) ? data.commandCases.length : 0,
      inScope: 0,
      note: 'Command-level expectations are out of scope for this text-replay script; see the target policy suites.',
      distribution,
    },
    results,
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const [inputPath, outputPath] = process.argv.slice(2)
  if (!inputPath || !outputPath) throw new Error('Usage: node verify/corpus-replay.mjs <credential-cases.json> <output.json>')
  const report = replayCredentialCorpus(JSON.parse(await readFile(resolve(inputPath), 'utf8')))
  await writeFile(resolve(outputPath), JSON.stringify(report, null, 2) + '\n')
  console.log(JSON.stringify({
    total: report.total,
    checked: report.checked,
    skipped: report.skipped,
    mismatched: report.mismatched,
    strict: report.strict,
    basic: report.basic,
    kindsChecked: report.kindsChecked,
    commandCases: report.commandCases,
  }))
  process.exitCode = report.mismatched ? 1 : 0
}
