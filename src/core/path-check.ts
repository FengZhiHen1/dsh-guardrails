// path-check — lexical path helpers shared by the decision layer.
// Filesystem identities are observed separately by the target adapter.

import path from 'node:path'

/** Normalize Windows separators while retaining POSIX filename semantics. */
export const slash = (value: string): string => String(value).replace(/\\/g, '/')
/** Recognize drive, UNC and POSIX absolute paths. */
export const isAbsolutePath = (value: string): boolean => path.win32.isAbsolute(value) || path.posix.isAbsolute(value)
/** Split a display path into nonempty lexical segments. */
export const segmentsOf = (value: string): string[] =>
  slash(value)
    .split('/')
    .filter((segment) => segment && segment !== '.')
