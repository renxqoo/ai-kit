# Service integrations

Run from the repository root with Bun. The [text adapter](src/text.ts) exposes two operations from a local library through a shared `defineService` handler. These calls work offline.

```sh
bun run services text hex "Hello"
bun run services text base64 "Hello"
bun run services mcp config
```

Import the printed configuration into an MCP client. Call `text_hex` with `{"text":"Hello"}` to get the same value `48656c6c6f`. Use the same OS user and `AI_KIT_DEMO_DIR` environment in both processes if you want them to share demo jobs and receipts.

## Business examples

This example uses local fixtures. The model adapters return simulated asset references and never contact an external provider. The single-user demo stores jobs and receipts under `~/.ai-kit/services-demo`. Use a fresh directory to repeat the walkthrough.

```sh
export AI_KIT_DEMO_DIR="$(mktemp -d)"
bun run services --help
bun run services articles publish approved --yes
bun run services images generate "a blue kite" --dry-run
bun run services images generate "a blue kite" --yes --idempotency-key request-1 --json
bun run services images generate "a blue kite" --yes --idempotency-key request-1 --json
```

Both image requests return the same asset. The second reports `meta.replayed`. Changing the prompt under the same key causes a conflict. Publishing the simulated article `draft` returns an application error even though its provider delivered a response successfully.

## Video tasks

```sh
bun run services videos start "a blue kite" --yes
bun run services videos status <id>
bun run services videos wait <id> --timeout-ms 10000
bun run services videos cancel <id> --yes
```

Replace `<id>` with the returned ID. Try cancellation on a fresh job before the 3.5 second simulation finishes. To simulate a provider failure, submit the prompt `fail`. The wait command exits with a failure and retains the ID in the error details.

## SaaS exports

```sh
bun run services reports start --format csv --yes
bun run services reports wait <id> --json
```

The export provider exposes no cancel handler. The CLI therefore has no `reports cancel` command. An ID from a different task family cannot resolve here.

Set `DEMO_READ_ONLY=1` to exercise a project-specific write restriction. Set `DEMO_AUDIT=1` to persist one audit record per runtime invocation. For automated use, run `bun run --silent services ... --json` and check the exit code. See [the SDK contracts](../../docs/operations.md) and [the provider adapter](src/jobs.ts).
