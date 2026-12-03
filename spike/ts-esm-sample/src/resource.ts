// Reads a resource file that the build step copies into the compiled output directory
// (assets/banner.txt -> dist/resources/banner.txt). This proves the compiled plugin can
// resolve a bundled resource through import.meta.url after the build, the same path
// mechanism a real bundle uses for non-code assets.
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'

export const RESOURCE_FILE = fileURLToPath(new URL('./resources/banner.txt', import.meta.url))

export function readResource(): string {
  return readFileSync(RESOURCE_FILE, 'utf8').trim()
}
