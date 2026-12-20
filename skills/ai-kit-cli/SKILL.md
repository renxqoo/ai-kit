---
name: ai-kit-cli
description: Use any CLI built with @myriosx/toolkit/cli reliably from an AI agent. Covers OAuth 2.1 login checks, dynamic tool discovery (`tools` / `describe`), structured JSON invocation, write-operation safety (`--dry-run`, `--yes`, `--idempotency-key`), pagination, and deterministic exit-code recovery.
---

# Using an `ai-kit` CLI

Every CLI built on `@myriosx/toolkit/cli` shares one consistent machine contract, even when tools are loaded dynamically from a gateway per logged-in account.

## Standard Workflow

Always pass `--json` when invoking commands from an agent so stdout stays strictly structured JSON (`{"ok":true,"source":...,"data":...,"meta":...}`) and stderr carries structured errors (`{"ok":false,"error":...}`).

### 1. Check Authentication (when auth is enabled)

```bash
<bin> auth status --json
```

If `authenticated` is `false` or a command returns exit code `3`:

- Interactive terminal users can simply run `<bin> auth login` (defaults to OAuth 2.1 PKCE browser login).
- For headless/agent-assisted login without a local browser callback, use split-flow Device Grant (`--no-wait` / `--device-code` auto-select device flow):
  ```bash
  <bin> auth login --no-wait --json
  ```
- After the user confirms authorization in their browser, complete login:
  ```bash
  <bin> auth login --device-code <device_code> --json
  ```

### 2. Discover Available Tools Dynamically

Never guess tool names or parameter shapes — tools may vary by account and change on the server without upgrading the CLI:

```bash
# List or search tools available to the current account
<bin> tools [keywords] --json

# Get matching schemas, policies and examples in the same call
<bin> tools [keywords] --verbose --json

# Force refresh from the gateway if permissions or tools just changed
<bin> tools --refresh --json

# Inspect full JSON Schema, write policy, examples, and usage hints before calling
<bin> describe <tool.name> --json
```

### 3. Invoke Tools Safely

Tools accept either space-separated (`<bin> orders list`) or dot-separated (`<bin> orders.list`) names.

The first word `auth`, `tools`, `describe` or `mcp` selects a built-in. Use `<bin> tools.list --json` for a conflicting prefix or `<bin> --tool tools --json` for a tool named exactly `tools`. A leading `--tool` takes the full canonical name and treats subsequent words as arguments.

- **Simple queries**: pass typed flags (`--status paid --limit 20 --json`).
- **Unambiguous input**. Supply each scalar once. Repeat array flags for multiple items. Use `--flag=false` for explicit booleans and `--` before literal positional words.
- **Pagination**. For read tools with a string `nextToken`, paginated arrays and no business `--all` flag, use `--all=N` to collect 1 to 100 pages. Bare `--all` means up to 50 pages. If the result is incomplete, keep the same filters and pass the returned cursor as `--next-token`.
- **Complex or nested payloads**: pass one complete JSON object via `--input '<json>'`, `--input-file <path>`, or piped stdin (never mix business flags with JSON document input).
- **Local filtering/sorting**: pipe stdout JSON directly into `jq`.

### 4. Enforce Write Safety

When `describe <tool>` reports `policy.mode === "write"`:

1. If `policy.dryRun` is true, preview first:
   ```bash
   <bin> <tool> --input '<json>' --dry-run --json
   ```
2. If `policy.confirmation === "required"`, obtain explicit human approval before passing `--yes` (`-y`). Calling without `--yes` fails safely with **exit code 10**.
3. If `policy.idempotency` is set, generate one caller-owned `--idempotency-key <uuid>` and reuse the exact same key on retries of the same operation.
4. After a write returns 401, check whether it took effect before submitting again. Respect `retryable: false`. Signing in again does not resolve an uncertain write.

### 5. Handle Errors by Exit Code

| Exit Code | Category                           | Agent Action                                                                                                                  |
| --------: | ---------------------------------- | ----------------------------------------------------------------------------------------------------------------------------- |
|       `0` | Success                            | Read `data` from stdout; if `meta.pagination.complete === false`, decide whether to continue with `meta.pagination.nextToken` |
|       `1` | `api`                              | Read `error.subtype`, `error.hint`, `error.retryable`; if `catalogOutdated`, run `<bin> tools --refresh --json`               |
|       `2` | `validation`                       | Inspect `error.details.issues` and `<bin> describe <tool> --json`, then fix arguments                                         |
|       `3` | `authentication` / `authorization` | Prompt user to log in (`<bin> auth login`) or request missing permissions                                                     |
|       `4` | `network`                          | Retry only if `error.retryable === true` (reuse `--idempotency-key` for writes)                                               |
|       `5` | `internal`                         | Report bug/details to the user; do not loop blindly                                                                           |
|       `6` | `policy`                           | If `tool_disabled`, refresh catalog (`<bin> tools --refresh --json`) and inform the user                                      |
|      `10` | `confirmation`                     | Present the intended write parameters/dry-run preview to the user; only re-run with `--yes` after explicit approval           |
