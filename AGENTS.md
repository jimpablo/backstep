## Agent skills

### Issue tracker

Issues and specs live in GitHub Issues on `jimpablo/backstep`. See `docs/agents/issue-tracker.md`.

### Triage labels

The five default labels, unchanged. See `docs/agents/triage-labels.md`.

### Domain docs

Single-context: `GLOSSARY.md` and `docs/adr/` at the repo root. See `docs/agents/domain.md`.

### Step Code extensions

Before changing extension API usage, read `docs/agents/step-code-extensions.md`. The real RPC tests are authoritative.

### RPC tests

Start with `tests/rpc-client.ts` and `tests/model-server.ts` when changing the integration test harness. Run `npm run check` after changes.
