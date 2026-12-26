# Call an API from the CLI

Install `@myriosx/toolkit` locally and use `npx ai-kit`. In this repository use `bun run ai-kit`. Both run the same command. The SDK, project CLI, and generated resource tools use one Runtime for validation, policies, HTTP, cancellation, and output. MCP is optional.

## Import a local OpenAPI document

Run the following commands in the directory containing your OpenAPI 3.0 or 3.1 file. This example assumes `GET /users` and `GET /users/{id}` with operation IDs `listUsers` and `getUser`.

```sh
npx ai-kit init
npx ai-kit add ./openapi.yaml --include listUsers,getUser
npx ai-kit tools
npx ai-kit users list --fields id,name --format table
npx ai-kit users get 42 --json
```

`init` creates `ai-kit.config.json` and refuses to overwrite an existing file. Supply `init --base-url https://api.example.com/v1` if the document lacks a concrete server URL. You can also select a service with `add --name people` or pin its URL with `add --base-url`.

Omit `--include` to import all supported operations with an `operationId`. Review the document first. The config saves relative file paths, explicit IDs and command names. Keep the spec and its references alongside the project. New IDs require an explicit import. Changes to methods, paths or schemas under existing IDs take effect when the CLI loads the document. Use `--include` to skip unsupported operations. Imports validate the combined catalog before replacing the configuration.

The last static path segment provides the group. Collection GETs become `list` and item GETs become `get`. POST, PATCH or PUT, and DELETE become `create`, `update` and `delete`. Path fields become positional arguments in path order. Edit `openapi[].overrides` for custom names and content types. Run `describe users.get` to inspect the compiled schema. A request containing both path and body fields may use a JSON `--body` flag.

## Run the project as an MCP server

After `init` and `add`, the same configuration can serve MCP over stdio without an entry script. Install the protocol SDK alongside the toolkit in the project where you run `ai-kit`. Pure CLI projects can skip it.

```sh
npm install @modelcontextprotocol/sdk@^1.32.2
npx ai-kit mcp test
npx ai-kit mcp
```

`mcp test` starts a child process, checks tool discovery, then closes it. `mcp` waits for an MCP client on stdin and reserves stdout for protocol messages. A desktop client starts that process itself. You can use `bun run ai-kit mcp test` in a checkout with workspace dependencies installed.

The server exposes the configured `openapi`, `services` and `resources` operations. Local project commands such as `init`, `add` and `doctor` stay out of the server. The Runtime applies the same schemas, authentication and write policies as the CLI. In direct mode `users.get` becomes `users_get`. Preview a write with `_dryRun: true` and pass `_confirm: true` only after user approval.

To generate a desktop configuration or manage one, install the two optional configuration parsers as well.

```sh
npm install jsonc-parser@^3.3.1 smol-toml@^1.9.1
npx ai-kit mcp config --client codex
npx ai-kit mcp install --client codex
npx ai-kit mcp test --client codex
```

`config` prints a snippet. `install` edits the client settings. To select a different project, use `npx ai-kit --config users.yaml --env dev mcp config --client codex`. The generated launch arguments include the absolute project file and the selected named environment. For a top-level target they include `--no-env` before the command so the desktop process cannot switch endpoints through `AI_KIT_ENV`. For environment-only authentication, provide the same variable in the client process. For a saved session, use the same OS account and state directory. See [project login](#project-login). Credentials stay out of the generated settings. Restart the server after changing the project or spec.

By default the server name is `ai-kit`. Up to 25 operations appear directly. Larger catalogs expose `search_tools`, `describe_tool` and `invoke_tool`. To register multiple projects with the same client, give each a different name using the optional top-level `mcp` object.

```json
{
  "mcp": {
    "name": "company-api",
    "mode": "adaptive",
    "adaptiveThreshold": 25
  }
}
```

Use `mode: "direct"` or `mode: "meta"` to force one catalog style. See [desktop client management](mcp.md#configure-a-desktop-client) for status, removal and supported clients.

## Configure resources and environments

Use `--config` for a different JSON or YAML file. Save this example as `users.yaml` to call the [local API](../examples/users-cli/README.md) with `bun run users:mock` running.

```yaml
defaultEnv: dev
environments:
  dev:
    baseUrl: http://127.0.0.1:8788
    healthPath: /users
  staging:
    baseUrl: https://staging.example.com/v1
    tokenEnv: STAGING_API_TOKEN
resources:
  - name: users
    path: /users
    sensitiveFields: [/email]
    pagination: { cursor: cursor, items: items, nextToken: nextCursor }
    schema:
      type: object
      required: [id, name, email]
      properties:
        id: { type: string, pattern: "^[1-9][0-9]*$" }
        name: { type: string, minLength: 1 }
        email: { type: string, format: email }
services:
  - name: directory
    operations:
      lookup:
        method: GET
        path: /users/{id}
        positionalArgs: [id]
        inputSchema:
          type: object
          properties: { id: { type: string } }
          required: [id]
          additionalProperties: false
```

```sh
bun run ai-kit --config users.yaml --env dev doctor
bun run ai-kit --config users.yaml doctor --check
bun run ai-kit --config users.yaml users get 42
bun run ai-kit --config users.yaml directory lookup 42
bun run ai-kit --config users.yaml users create --name Ada --email ada@example.com --dry-run
```

The project CLI reserves `--config` and `--env`. Pass these before the command. If your API declares either field, supply the business value in `--input`. SDK-built CLIs retain their own business flags.

`--env` takes precedence over `AI_KIT_ENV` and `defaultEnv`. Each environment defines its own target and authentication settings. An unknown environment fails before invocation. For a single target put `baseUrl`, `tokenEnv` and `healthPath` at the top level. Use environment variables for tokens. A shared token requires an explicit base URL. Conflicting per-service URLs are rejected when selecting an environment or sharing credentials.

### Authentication, headers and timeouts

The CLI, `doctor --check` and the project MCP server use the same selected target. Put the connection fields at the top level or inside a named environment. This example reads the key from the process environment.

```yaml
baseUrl: https://api.example.com
tokenEnv: COMPANY_API_KEY
authType: apiKey
apiKeyHeader: X-Company-Key
headers:
  X-Tenant: north
timeoutMs: 8000
```

| `authType`         | How the API receives credentials                                      |
| ------------------ | --------------------------------------------------------------------- |
| `bearer` (default) | `Authorization: Bearer <token>`                                       |
| `apiKey`           | Header named by `apiKeyHeader`, default `x-api-key`                   |
| `query`            | Query parameter named by `apiKeyQuery`, default `key`                 |
| `basic`            | HTTP Basic with `usernameEnv` and `passwordEnv` or a saved login      |
| `cookie`           | One named cookie from `cookieName`, default `session`                 |
| `custom`           | Headers from `authHeaders`, for example `{ X-Auth: "Token {token}" }` |
| `oauth`            | Bearer access token from the `oauth` manager                          |

Keep secrets out of the project file. Use `query` only for an API that requires a key in the URL. Shared headers and credentials require an explicit target `baseUrl`. An operation timeout overrides the service, resource or OpenAPI timeout, which in turn overrides the target default.

`doctor` validates the selected catalog and checks that configured credentials are present. `doctor --check` also issues a GET to `healthPath` (default `/health` relative to each service base URL). It uses the target timeout or five seconds if omitted. Select a read-only endpoint suitable for that check.

For OpenAPI operations with header parameters, run `npx ai-kit add ./openapi.yaml --allow-header-params` or set `allowHeaderParams: true` on the corresponding `openapi` entry. See [HTTP integration options](operations.md#http-response-and-stream-options) for response formats and streaming.

## Project login

A project CLI can log in directly to an API. Save the following example as `company.yaml` and replace the URL and field names with those used by your service. Put the same fields inside a named environment to isolate staging and production.

```yaml
baseUrl: https://api.example.com/v1
login:
  path: /login
  body:
    email: "{username}"
    password: "{password}"
  tokenPath: data.accessToken
  refreshTokenPath: data.refreshToken
  expiresInPath: data.expiresIn
  subjectPath: data.user.id
refresh:
  path: /refresh
  body:
    refreshToken: "{refreshToken}"
logout:
  path: /logout
services:
  - name: profile
    operations:
      get: { method: GET, path: /me }
```

Set `COMPANY_PASSWORD` through your secret manager before running these commands. The credential is read from standard input. A successful login selects the account.

```sh
printf '%s' "$COMPANY_PASSWORD" | npx ai-kit --config company.yaml auth login --account work --username alex@example.com --password-stdin
npx ai-kit --config company.yaml auth status
npx ai-kit --config company.yaml profile get
npx ai-kit --config company.yaml auth list
npx ai-kit --config company.yaml auth switch work
npx ai-kit --config company.yaml --account work profile get
npx ai-kit --config company.yaml auth logout --account work
```

- `auth status` checks local state without refreshing. `auth list` shows saved accounts. `--account` before a business command pins that invocation. After the command, a business field named `--account` still belongs to the API.
- An existing local stdio server follows login, account changes and logout on the next call. Use `--account work mcp config` to pin the generated launcher. Login management stays in the CLI. Remote HTTP MCP uses its own per-request authorization.
- Both processes need the same project path, environment, target, OS account and state directory. Use `AI_KIT_STATE_DIR` to override `~/.ai-kit` in both processes. The default `authStorage: file` writes unencrypted JSON under `projects/data` with mode `0600` on POSIX systems. Basic credentials are reversible. Use `authStorage: keychain` with Bun and an available system keychain to keep the values there. Unavailable keychains fail closed. The SDK also accepts an injected backend through `createKeychainStore`.
- For a static token set `tokenEnv`, or set `authType: bearer` and pipe a value to `auth login --token-stdin`. For `apiKey` and `query` configure `tokenEnv` or a login endpoint. The default account uses a saved credential first, then an environment credential when configured. Named accounts use their own sessions. Logout clears the saved session. Remove the environment variable separately to stop using it.
- Basic and password login use `AI_KIT_USERNAME` and `AI_KIT_PASSWORD` by default. Override the variable names with `usernameEnv` and `passwordEnv`. A custom login saves the returned session. The password is used only for the exchange.

### Login and refresh fields

Paths are relative to the target base URL. `login`, `refresh` and `logout` accept `method` (POST by default, PUT or DELETE), `headers`, `body` and `encoding` (JSON by default or `form` for scalar fields). The login body defaults to `username` and `password`. Use `{username}` and `{password}` in login templates, and `{token}` and `{refreshToken}` for renewal or logout. Remote logout runs after local removal.

Response fields accept dotted paths or JSON pointers. Defaults are `access_token` or `token`, `refresh_token`, `expires_in` in seconds and `sub`. Use `expiresAtPath` for ISO dates or Unix timestamps in seconds or milliseconds. Renewal inherits the login field paths and can override them. For a cookie session configure `authType: cookie` and `cookieName: sid`. Only that cookie is selected from `Set-Cookie`. The client observes `Max-Age` or `Expires`.

The first protected invocation within `refreshSkewMs` of expiry (default 30000) attempts renewal. Set the value to `0` to wait until expiry. The Runtime shares refresh work across callers and rechecks persisted state under a cross-process lock. A qualifying 401 permits one retry on reads. Ordinary writes are never replayed. Listing tools and previewing a write do not trigger renewal.

### OAuth and OpenAPI security

Use `oauth` in place of `login`, `refresh` and `logout`. The default flow opens a browser for authorization code with PKCE. The terminal also prints the URL. Supply `issuer` for discovery or set `endpoints.tokenEndpoint` and the other supported endpoints directly. `resource` defaults to the configured API base URL.

```yaml
baseUrl: https://api.example.com
oauth:
  issuer: https://login.example.com
  clientId: company-cli
  scopes: [profile.read]
  flow: authorization_code
```

Use `auth login --flow device` on a headless host. For split device login run `auth login --flow device --no-wait`, then `auth login --device-code <code>` with the same account. Treat the returned device code as sensitive. For service accounts configure `flow: client_credentials` and `clientSecretEnv`. Supply that environment variable to each process that may renew the session. Providers supporting dynamic registration can use `auth register`. Pipe an initial access token to `auth register --token-stdin` if the provider requires one.

For imported operations, the project reads `components.securitySchemes` and applies operation-level `security` before the document default. Set an explicit project `baseUrl` for authenticated operations. The project recognizes HTTP Basic, Bearer, header/query/cookie API keys, OAuth 2 and OpenID Connect. Configure trusted OAuth endpoints or the issuer yourself. For inferred token schemes, `tokenEnv` selects the variable and defaults to `AI_KIT_TOKEN`. A change in inferred credential destinations requires a fresh saved login. An empty `security: []` disables credential injection for that operation.

The project selects one supported alternative. Requirements that combine multiple schemes in one alternative need a custom SDK binding. For providers with dynamic headers or query values, pass `auth: { type: "custom", resolve: async (ctx) => ({ headers, query }) }` to `defineHttpService` or `fromOpenAPI`. The callback runs during execution and can read the current `ctx.auth` from the Runtime.

## Define CRUD in TypeScript

```ts
import { createCli, defineResource } from "@myriosx/toolkit/cli";
import { z } from "zod";

const users = defineResource({
  name: "users",
  path: "/users",
  baseUrl: "https://api.example.com",
  schema: z.object({ id: z.string(), name: z.string().min(1), email: z.email() }),
  sensitiveFields: ["/email"],
});
await createCli({ name: "company", resources: [users] }).run();
```

`defineResource` returns ordinary tools. Pass the same array to `createRuntime({ tools: users })` or combine resources and other tools in `createCli`. Omit `baseUrl` to read `API_BASE_URL`. The default identifier is `id`. Change it with `idField`. List accepts optional `q` and `limit`. Set `pagination` for cursor support. Get, update and delete accept the identifier positionally. Create excludes the identifier and read-only fields. PATCH requires a change and preserves omitted fields. Put cross-field checks on individual operation inputs. Use `operations: { delete: false, update: { method: "PUT", input: replacement } }` to disable deletion and supply a full replacement schema including the ID.

## Use a registered command

```sh
company users create --examples
company users create --interactive --dry-run
company users list --fields id,name --format csv
company users list --fields id --format json | company users get --input -
company users create --input-file users.json --concurrency 4 --dry-run
company users create --input-file users.json --concurrency 4 --yes --json
company users get 42 --verbose
company completion zsh > company.zsh
```

- `--examples` uses declared examples or generates sample values from the schema. Review placeholders and redacted fields before using them. `--interactive` prompts for missing required fields on a terminal. Confirm writes separately with `--yes`.
- `--json` keeps the standard result envelope including pagination. `--format json` emits just the data, suitable for piping. `--format table`, `csv` and `yaml` also export data alone. `--fields` selects top-level keys. CSV and table exports accept up to 128 columns and 500,000 cells. For a batch of lists these formats flatten one level, while JSON preserves the groups. When a business flag already has the same name, use the spelling in `--help`, such as `--cli-format`.
- Input accepts one JSON object or a nonempty array of up to 1,000 objects, up to 1 MiB by default. Set `AI_KIT_CLI_MAX_INPUT_BYTES` to a byte count from 1024 to 67108864 to change that limit. The Runtime and remote MCP server apply their own limits. Use `--input`, `--input-file` or stdin without business arguments. `--batch` requires an array. Use `--fields id --format json` to pipe a list of objects into a tool accepting only an ID.
- Batch workers default to 8 and accept `--concurrency` from 1 to 64. Use 1 when execution order matters. Successful results follow input order. The combined batch result budget is 16 MiB. This counts the compact JSON row statuses, including brackets, separators and skipped rows. On overflow the CLI can omit payloads to preserve the status of each row. Batches reject shared idempotency keys and `--all`. For operations requiring distinct keys, invoke each separately.
- Each write commits independently. Failed rows yield a nonzero exit and `--json` writes `error.details.results` to stderr in input order. Inspect completed, failed and skipped rows before retrying. Cancellation and output overflow stop new work. In-flight writes can already have taken effect.
- If the writes succeeded and the CLI then fails to render or write the result synchronously, it reports `output_failed` with exit code 5. Read `error.details.completed` in JSON mode and verify the saved records before submitting any further writes.
- `--verbose` emits timings and HTTP method, origin and status to stderr. Request bodies, query parameters, paths and headers are excluded from traces.
- `completion bash`, `completion zsh` and `completion fish` print scripts for the current catalog. Source the generated file in that shell after enabling completion. Regenerate after adding commands.
