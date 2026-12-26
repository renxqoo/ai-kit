# User CRUD over HTTP

The [CLI](src/index.ts) calls an HTTP API directly through `defineResource`. The [schemas](src/schema.ts) define the CLI arguments and the [local server](src/mock.ts) accepts the same user fields. The CLI has no MCP dependencies.

## Try the local API

From the repository root, run `bun install` and start the server in one terminal.

```sh
bun run users:mock
```

Open a second terminal at the repository root. Leave `USERS_API_BASE` unset for this walkthrough. The server listens on `http://127.0.0.1:8788` and starts with user `42`. Data stays in memory until shutdown.

```sh
bun run users list --json
bun run users list --fields id,name --format csv
bun run users create --examples
bun run users get 42 --json
bun run users create --name "Grace Hopper" --email grace@example.com --dry-run
bun run users create --name "Grace Hopper" --email grace@example.com --yes --json
```

Use the ID from the create response. The first created user on a fresh server has ID `43`.

```sh
bun run users list --q Grace --json
bun run users list --limit 1 --all --json
bun run users update 43 --name Grace --dry-run
bun run users update 43 --name Grace --yes --json
bun run users get 43 --json
bun run users delete 43 --dry-run
bun run users delete 43 --yes --json
```

The three write commands require confirmation. `--dry-run` previews the HTTP method, path and body locally and masks the email. `--yes` sends a real write to the configured service. The service can return email addresses in normal results.

## Connect your service

Set `USERS_API_BASE` to the API base URL, including any path prefix. For example, `USERS_API_BASE=https://api.example.com/v1 bun run users get 42` calls `GET /v1/users/42`. When you explicitly set the base URL, the CLI also accepts `USERS_API_TOKEN` from the environment for Bearer authentication. The local demo server does not authenticate requests.

| Command     | HTTP request       | Contract used by this example                                                   |
| ----------- | ------------------ | ------------------------------------------------------------------------------- |
| `list`      | `GET /users`       | Optional `q`, `limit` and `cursor`. The server returns `{ items, nextCursor }`. |
| `get 42`    | `GET /users/42`    | Returns a user with `id`, `name` and `email`.                                   |
| `create`    | `POST /users`      | Sends `name` and `email` as JSON. The server assigns the ID.                    |
| `update 42` | `PATCH /users/42`  | Sends only supplied fields. At least one of `name` or `email` is required.      |
| `delete 42` | `DELETE /users/42` | Sends no body. HTTP 204 produces `data: null`.                                  |

IDs in this example are positive integer strings. For a different API, edit the paths and pagination mapping in `src/index.ts` and the input rules in `src/schema.ts`. Use `bun run users update --help` to inspect the available flags.
