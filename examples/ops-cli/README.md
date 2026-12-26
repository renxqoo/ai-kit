# Local deployment CLI

Try release selection, previews, health checks and rollbacks with the public ai-kit APIs. Both `staging` and `prod` are simulations. The executable only changes local demo files. It opens no network connections, launches no deployment scripts and disables MCP.

## Walk through a release

Run these commands from the repository root after `bun install`. The first line gives this shell a fresh sandbox. Each environment starts at `v1.0.0`, revision zero.

```bash
export AI_KIT_OPS_DIR="$(mktemp -d)"
bun run ops release list
bun run ops release info v1.2.0
bun run ops status
bun run ops deploy v1.1.0 --env staging --dry-run
bun run ops deploy v1.1.0 --env staging --if-revision 0 --yes
bun run ops deploy v1.2.0 --env staging --yes
```

Try the deliberately unhealthy candidate. This command returns exit code 1. The health check returns 503 and the active version stays at `v1.2.0`.

```bash
bun run ops deploy v1.3.0-rc.1 --env staging --yes
```

Inspect the failure, then roll back one healthy version. The failed attempt is revision 3. The preview prints a command that pins both the target and the revision.

```bash
bun run ops logs --env staging --tail 2
bun run ops deploy history --env staging
bun run ops rollback --env staging --dry-run
bun run ops rollback v1.1.0 --env staging --if-revision 3 --yes
bun run ops status
```

Staging now runs `v1.1.0` at revision 4 and prod still runs `v1.0.0`. To select an older release, pass any earlier version on the active deployment chain. Rolling back consumes the intervening steps. Use `deploy` to roll forward again.

## Automation

- For scripts use `bun run --silent ops status --json` or the standalone `ops status --json`. Read successful results from stdout and errors from stderr. Without `--silent`, Bun adds script messages to stderr. Use `--no-json` for tables and copyable previews.
- Use the same state directory across commands. The default is `~/.ai-kit/ops-demo`. Setting `AI_KIT_OPS_DIR` selects a different parent directory.
- Both writes require `--env` and `--yes`. Without confirmation the CLI exits with 10. A preview uses `--dry-run` and never changes state.
- Pass the revision returned by a preview as `--if-revision N` to reject a stale plan. Without this condition, the tool uses the current state when it acquires the lock.
- Add `--idempotency-key <operation-id>` to the first write and reuse it on retries. Within one environment, the same action, requested version and revision condition replay the original success or failure. A changed request with the same key or a stale plan exits with 6. Check `status` for the current state after a replay.
- Journal keys must be nonempty and have no leading or trailing spaces. The CLI normalizes incoming keys before storage. A journal containing a noncanonical key fails with `invalid_journal` before another action. Check the recorded outcomes and resolve any conflicting keys before using that journal.
- Build a standalone binary with `bun run package:cli examples/ops-cli/src/index.ts`. After installation, replace `bun run ops` with `ops`.

## Adapt to a project

[cli.ts](src/cli.ts) defines the commands. [deployments.ts](src/deployments.ts) implements the simulator. A single file-store transaction checks the revision, runs an in-process health handler, and records the outcome. The journal retains every attempt and is intended for short demos. Only successful changes affect the active version.

For a real project, replace the simulator with your deployment service. Keep environment authorization, approvals, version checks, deduplication and rollback decisions in that service. Local confirmation only records user intent. The example does not perform database rollback or undo external side effects.
