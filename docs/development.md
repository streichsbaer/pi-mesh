# Development

## Local setup

```bash
npm install
npm run build
npm link
```

Run the CLI directly from source:

```bash
npm run dev -- sessions list
```

## Safe CLI verification

Never run mutating verification commands against your normal `HOME` or Pi agent directory. Commands such as `spawn`, `attach`, `delete`, and especially `send --broadcast` can affect real sessions even when the test label or name looks harmless.

Use an isolated home for non-credentialed smoke tests:

```bash
tmp="$(mktemp -d)"
HOME="$tmp/home" \
PI_CODING_AGENT_DIR="$tmp/home/.pi/agent" \
  npm run dev -- sessions list
```

Use the real E2E suites below for credentialed mutation tests. They copy authentication into an isolated temporary agent directory and never use the developer's live pi-mesh registry.

## Checks

pi-mesh targets Pi SDK `1.7.0` and uses its `ModelRuntime` APIs. The dependency is pinned to the exact version verified by the contract and integration tests. Upgrade to new Pi versions by updating the integration and running the full checks; Pi has shipped breaking SDK changes within a patch series.

Use the full local CI command before publishing changes:

```bash
npm run ci
```

That runs TypeScript checks, test TypeScript checks, a build, and the Vitest suite.

## Real Pi smoke tests

Real Pi CLI smoke tests are opt-in because they use live auth/subscription credentials. They copy `auth.json` into an isolated temp Pi agent directory and default to the cheapest configured model, `openai-codex/gpt-5.4-mini`.

```bash
PI_MESH_REAL_E2E=1 npm run test:e2e:real
PI_MESH_REAL_E2E=1 npm run test:e2e:interactive
```

Set `PI_MESH_E2E_MODEL=<provider/model>` to override the model, `PI_MESH_E2E_SOURCE_AGENT_DIR=<dir>` to copy auth from a non-default Pi agent directory, and `PI_MESH_E2E_KEEP=1` to keep the temp folder for debugging.

## Local state

A machine has one durable pi-mesh registry. Session folder and labels are filters, not separate ownership scopes, so each underlying Pi JSONL session can be managed only once.

State is stored outside the repo:

```text
~/.pi/agent/pi-mesh/
  registry.jsonl
  locks/
  socket-dir
```

Live control sockets use short hashed paths under a private randomized runtime directory such as `/tmp/pi-mesh-<uid>-<random>/`.
