# TS ESM build sample (Issue #2 feasibility spike)

This directory is an **isolated feasibility sample**, not part of the shipped plugin.
The root `package.json` `files` array does not include `spike/`, so `pnpm pack` never
ships any of it. It answers one question: can a minimal TypeScript `tsc` build produce
an ESM entry that the real DSH `0.2.2-rc.2` runtime loads and activates as a plugin?

## Layout

- `src/sample-plugin.ts` — minimal plugin exporting `name`, `inject`, `Config`
  (`@deepseek-ai/schemastery`) and `apply(ctx, config)`. `apply` registers one read-only
  probe tool and increments exported counters; nothing else is mutated.
- `src/resource.ts` — reads a bundled resource through `import.meta.url`.
- `src/node-shims.d.ts` — the two Node core APIs the sample uses, declared locally so the
  sample adds no `@types/node` dev dependency and does not change the published package.
- `assets/banner.txt` — the resource copied into `dist/resources/` by the build.
- `build.mjs` — runs `tsc` and performs the resource copy.
- `verify.mjs` — `node:test` that imports the compiled entry and mounts it in the real
  runtime via `test/fixtures/target-runtime/runtime-harness.mjs`.

## Commands

```powershell
# from the plugin root
node spike/ts-esm-sample/build.mjs
node --test spike/ts-esm-sample/verify.mjs
```

`verify.mjs` part 2 needs `DSH_RUNTIME_PATH` set to the installed DSH package.json
(see `test/fixtures/target-runtime/README.md`); without it that part skips with a reason.

## tsconfig highlights

`target ES2023`, `module NodeNext`, `moduleResolution NodeNext`, `strict`, `declaration`,
`sourceMap`, `outDir dist`, `rootDir src`. NodeNext enforces explicit `.js` extensions on
relative ESM imports; that is why the source imports `./resource.js`.
