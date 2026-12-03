// Minimal Node core typings for the isolated sample only.
//
// The published package declares no @types/node and this sample must not change the
// published dependency set, so the two Node APIs the sample uses are declared here.
// A production TypeScript plugin would add @types/node as a devDependency instead.
interface URL {
  readonly href: string
}
declare const URL: { new (input: string, base?: string | URL): URL }

declare module 'node:fs' {
  export function readFileSync(path: string | URL, encoding: 'utf8'): string
}

declare module 'node:url' {
  export function fileURLToPath(url: string | URL): string
}
