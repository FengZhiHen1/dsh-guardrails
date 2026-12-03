# Delivery smoke checks (Issue #2 feasibility)

Isolated checks that run the **shipped delivery artifact** (the installed/extracted package
`index.js` and `src/client/settings.js`), not just the repository source. `spike/` is not
in the root `package.json` `files`, so none of this is published.

Both scripts mount the real DSH `0.2.2-rc.2` runtime **in-process** through
`test/fixtures/target-runtime/runtime-harness.mjs`. No DSH instance is started and no
profile is written. Every fixture lives in a managed `mkdtemp` directory and every tool
body is a counting no-op.

## `verify-delivery.mjs`

Runs the four observable guardrail paths against the delivery entry's `apply`/`Config`:

- allow: an ordinary 5-file delete -> body dispatched once.
- confirm + refuse: a 21-file delete -> one confirmation, zero dispatch, `data.delete.bulk`.
- deny: a history-destroying git subcommand -> `catastrophic.git-history`, zero dispatch.
- mask: a recognized provider credential in a tool result -> `[REDACTED:provider]`.

```powershell
$env:DSH_RUNTIME_PATH   = '<target DSH package.json>'
$env:GR_DELIVERY_ENTRY  = '<installed or extracted package>/index.js'
node --test spike/delivery-smoke/verify-delivery.mjs
```

The profile install uses `autoInstallPeers: false`, so the `@deepseek-ai/schemastery`
peer is provided by the host, not installed into the profile. When you import the
installed entry from a plain Node process (rather than the DSH loader, which resolves
peers from the installation), make the same host-provided `3.19.0` copy resolvable from
the installed package directory, e.g. a directory junction into
`<profile>/node_modules/@deepseek-ai/schemastery`. That reproduces the production peer
resolution; no package source is modified.

## `verify-client.mjs`

- Loads the shipped `src/client/settings.js` with a stubbed `window.__ModuleLoader__` and
  asserts the registered entry (`id: 'dsh-guardrails'`) and factory export shape
  (`inject: ['slots','locale']`, `apply`, `toDraft`, `parseDraft`, `selectGuardrailsApproval`).
- Parses `locale/en.json` and `locale/zh.json` and asserts both are valid JSON with
  matching, complete key sets and `meta.title`/`meta.description`.

```powershell
$env:GR_CLIENT_ENTRY = '<package>/src/client/settings.js'
$env:GR_LOCALE_DIR   = '<package>/locale'
node --test spike/delivery-smoke/verify-client.mjs
```

Neither script renders the Web settings page. Page-level visual acceptance stays a user
walkthrough and is recorded as pending, not passed.
