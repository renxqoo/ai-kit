import { lstatSync, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { applyEdits, modify, parseTree, getNodeValue, type Node as JsonNode } from "jsonc-parser";
import { parse as parseToml, stringify as stringifyToml } from "smol-toml";
import { ValidationError } from "../core/errors/index.js";
import { isPlainRecord } from "../core/tool/json.js";

export const clients = ["claude-desktop", "cursor", "codex", "vscode"] as const;
export type Target = (typeof clients)[number];
type Launch = { command: string; args: string[] };

export function configPath(target: Target) {
  const home = homedir();
  switch (target) {
    case "cursor":
      return join(home, ".cursor", "mcp.json");
    case "vscode":
      return resolve(".vscode", "mcp.json");
    case "codex":
      return resolve(process.env.CODEX_HOME || join(home, ".codex"), "config.toml");
    case "claude-desktop": {
      const folder =
        process.platform === "darwin"
          ? join(home, "Library", "Application Support")
          : process.platform === "win32"
            ? process.env.APPDATA || join(home, "AppData", "Roaming")
            : process.env.XDG_CONFIG_HOME || join(home, ".config");
      return join(folder, "Claude", "claude_desktop_config.json");
    }
  }
}

function fail(message: string): never {
  throw new ValidationError({ subtype: "mcp_config", message });
}

function read(path: string) {
  const stat = lstatSync(path, { throwIfNoEntry: false });
  if (!stat) return;
  if (!stat.isFile() || stat.size > 4 * 1024 * 1024)
    fail("Expected a regular MCP configuration file up to 4 MiB");
  return readFileSync(path, "utf8");
}

function checkKeys(node: JsonNode) {
  const keys = new Set<string>();
  for (const child of node.children ?? []) {
    if (child.type === "property") {
      const key = child.children![0]!.value;
      if (keys.has(key)) fail("Duplicate MCP configuration key");
      keys.add(key);
    }
    checkKeys(child);
  }
}

function parse(text: string, target: Target): Record<string, unknown> {
  try {
    if (target === "codex") return parseToml(text);
    const errors: { error: number; offset: number; length: number }[] = [];
    const tree = parseTree(text, errors, { allowTrailingComma: true });
    if (tree?.type === "object" && !errors.length) {
      checkKeys(tree);
      return getNodeValue(tree);
    }
  } catch {
    /* Never include configuration text in diagnostics. */
  }
  return fail("Invalid MCP configuration. Check the syntax and duplicate keys.");
}

export function clientSettings(target: Target, name: string, launch: Launch) {
  const key = target === "codex" ? "mcp_servers" : target === "vscode" ? "servers" : "mcpServers";
  const entry = target === "vscode" ? { type: "stdio", ...launch } : launch;
  const data = { [key]: { [name]: entry } };
  const snippet = target === "codex" ? stringifyToml(data) : JSON.stringify(data, null, 2) + "\n";
  function inspect(text: string) {
    const doc = parse(text, target);
    const section = Object.hasOwn(doc, key) ? doc[key] : {};
    if (!isPlainRecord(section)) fail("Expected a server map in the MCP configuration");
    const status = !Object.hasOwn(section, name)
      ? "absent"
      : isPlainRecord(section[name]) && isDeepStrictEqual({ ...section[name] }, entry)
        ? "installed"
        : "conflict";
    return { doc, section, status };
  }
  function manage(action: "install" | "uninstall" | "status", path: string) {
    const original = read(path);
    const text = original ?? (target === "codex" ? "" : "{}\n");
    const { doc, section, status } = inspect(text);
    const report = { client: target, path, status, changed: false };
    const installing = action === "install";
    if (action === "status" || status === (installing ? "installed" : "absent")) return report;
    if (status === "conflict")
      fail("An entry with this name has different settings. Edit it manually.");
    let next: string;
    if (target === "codex") {
      // TOML can contain arbitrary comments and unrelated nested tables.
      // Only remove the exact block this command appends.
      const block = "# ai-kit managed server\n" + snippet.trimEnd() + "\n# end ai-kit server\n";
      if (!installing && !text.includes(block)) fail("Cannot remove a manually edited Codex entry");
      next = installing
        ? text + (text && !text.endsWith("\n") ? "\n" : "") + block
        : text.replace(block, "");
    } else {
      next = applyEdits(
        text,
        modify(text, [key, name], installing ? entry : undefined, {
          formattingOptions: {
            insertSpaces: true,
            tabSize: 2,
            eol: text.includes("\r\n") ? "\r\n" : "\n",
          },
        }),
      );
    }
    const after = inspect(next);
    const unchanged = (servers: Record<string, unknown>) =>
      Object.fromEntries(Object.entries(servers).filter(([id]) => id !== name));
    if (
      after.status !== (installing ? "installed" : "absent") ||
      !isDeepStrictEqual(unchanged(after.section), unchanged(section)) ||
      !isDeepStrictEqual({ ...doc, [key]: null }, { ...after.doc, [key]: null })
    )
      fail("Cannot safely edit this MCP configuration");
    mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
    // Exclusive sibling doubles as a lock for concurrent ai-kit editors.
    const temp = path + ".ai-kit.tmp";
    writeFileSync(temp, next, { flag: "wx", mode: 0o600 });
    try {
      if (read(path) !== original) fail("Configuration changed while editing");
      renameSync(temp, path);
    } catch (error) {
      unlinkSync(temp);
      throw error;
    }
    return { ...report, status: after.status, changed: true };
  }
  return { snippet, data, manage };
}
