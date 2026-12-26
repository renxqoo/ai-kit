#!/usr/bin/env node
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { basename, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";

const examples = {
  http: `import { createCli, defineHttpService } from "@myriosx/toolkit/cli";
import { z } from "zod";

const tools = defineHttpService({
  name: "users",
  baseUrl: process.env.API_BASE ?? "http://127.0.0.1:8787",
  operations: {
    get: {
      method: "GET",
      path: "/users/{id}",
      description: "Find a user by ID",
      input: z.strictObject({ id: z.string().min(1) }),
      positionalArgs: ["id"],
    },
  },
});`,
  openapi: `import { createCli, fromOpenAPI } from "@myriosx/toolkit/cli";

const tools = fromOpenAPI({
  name: "users",
  spec: new URL("./openapi.json", import.meta.url),
  baseUrl: process.env.API_BASE ?? "http://127.0.0.1:8787",
  include: ["getUser"],
  overrides: { getUser: { name: "get", positionalArgs: ["id"] } },
});`,
  sdk: `import { Buffer } from "node:buffer";
import { createCli, defineTool } from "@myriosx/toolkit/cli";
import { z } from "zod";

const hex = defineTool({
  name: "text.hex",
  description: "Encode UTF-8 text as hexadecimal",
  input: z.strictObject({ text: z.string() }),
  positionalArgs: ["text"],
  run: (_, { text }) => ({ data: { value: Buffer.from(text).toString("hex") } }),
});
const tools = [hex];`,
};

const spec = {
  openapi: "3.1.0",
  info: { title: "Users", version: "1.0.0" },
  paths: {
    "/users/{id}": {
      get: {
        operationId: "getUser",
        summary: "Find a user by ID",
        parameters: [
          { name: "id", in: "path", required: true, schema: { type: "string", minLength: 1 } },
        ],
        responses: { "200": { description: "A user record" } },
      },
    },
  },
};

const mock = `import { createServer } from "node:http";

createServer((request, response) => {
  const match = request.url.match(/^\\/users\\/([^/?]+)$/);
  if (!match || request.method !== "GET") return response.writeHead(404).end();
  response.setHeader("Content-Type", "application/json");
  response.end(JSON.stringify({ id: decodeURIComponent(match[1]), name: "Ada" }));
}).listen(8787, "127.0.0.1", () => console.log("Listening on http://127.0.0.1:8787"));
`;

const usage = "create-ai-kit <new-directory> [--template http|openapi|sdk] [--cli-only]";

function create(args: string[]) {
  if (args.length === 1 && ["--help", "-h"].includes(args[0]!)) return console.log(usage);
  const { values, positionals, tokens } = parseArgs({
    args,
    allowPositionals: true,
    tokens: true,
    options: { template: { type: "string" }, "cli-only": { type: "boolean" } },
  });
  const [target] = positionals;
  const template = values.template ?? "http";
  const cliOnly = values["cli-only"];
  if (
    !target ||
    target.startsWith("-") ||
    positionals.length !== 1 ||
    tokens.length !== 1 + Object.keys(values).length ||
    !Object.hasOwn(examples, template)
  )
    throw Error(usage);
  const dir = resolve(target);
  const name = basename(dir);
  const pkg = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8"));
  // Source checkouts use the local workspace, so no registry release is needed.
  const dependency = pkg.private
    ? "file:" + fileURLToPath(new URL("../", import.meta.url))
    : "^" + pkg.version;
  const files: Record<string, string> = {
    "package.json":
      JSON.stringify(
        {
          name: name.toLowerCase().replace(/[^a-z0-9-]/g, "-"),
          private: true,
          type: "module",
          scripts: { cli: "bun cli.mjs", ...(template === "sdk" ? {} : { mock: "bun mock.mjs" }) },
          dependencies: {
            [pkg.name]: dependency,
            ...(cliOnly ? {} : pkg.peerDependencies),
            ...(template === "openapi" ? {} : { zod: "^4.0.0" }),
          },
        },
        null,
        2,
      ) + "\n",
    ".gitignore": "node_modules/\n.env\n",
    "cli.mjs":
      (cliOnly ? "" : 'import { stdioMcp } from "@myriosx/toolkit/mcp/cli";\n') +
      examples[template as keyof typeof examples] +
      `\n\nawait createCli({ name: ${JSON.stringify(name)}, tools${cliOnly ? "" : ", mcp: stdioMcp()"} }).run();\n`,
  };
  if (template !== "sdk") files["mock.mjs"] = mock;
  if (template === "openapi") files["openapi.json"] = JSON.stringify(spec, null, 2) + "\n";
  const steps = [
    "bun install",
    ...(template === "sdk"
      ? []
      : ["# Start the local API in a separate terminal or set API_BASE", "bun run mock"]),
    template === "sdk" ? 'bun cli.mjs text hex "Hello" --json' : "bun cli.mjs users get 42 --json",
    ...(cliOnly ? [] : ["bun cli.mjs mcp config"]),
  ].join("\n");
  files["README.md"] = "# " + name + "\n\n```sh\n" + steps + "\n```\n";
  mkdirSync(dir);
  for (const [file, source] of Object.entries(files))
    writeFileSync(join(dir, file), source, { flag: "wx" });
  console.log("Created " + dir + "\n\n" + steps);
}

try {
  create(process.argv.slice(2));
} catch (error) {
  console.error(error instanceof Error ? error.message : String(error));
  process.exitCode = 1;
}
