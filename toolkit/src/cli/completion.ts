import type { ToolDescriptor } from "../core/tool/contract-entry.js";
import { toolCommand } from "./argv.js";
import { fieldLabel, toolFields } from "./fields.js";
import { invalidOption, toolOptions } from "./options.js";
import type { AppOptions } from "./types.js";

// Only emit literal, shell-independent words. A remote catalog can contain arbitrary field names.
export function renderCompletion(
  options: AppOptions,
  tools: readonly ToolDescriptor[],
  shell: string,
) {
  if (!/^[\w][\w.-]*$/.test(options.name))
    invalidOption("Completion requires a simple executable name");
  const tree = new Map<string, Set<string>>();
  function add(prefix: string, ...words: string[]) {
    const choices = tree.get(prefix) ?? new Set<string>();
    for (const word of words) if (/^[\w.-]+$/.test(word)) choices.add(word);
    tree.set(prefix, choices);
  }
  add(
    "",
    "tools",
    "describe",
    "completion",
    "--help",
    "--version",
    "--examples",
    "--json",
    "--no-json",
    "--tool",
    ...(options.reservedFlags ?? []).map((key) => "--" + key),
  );
  add("tools", "--verbose", "--refresh");
  add("completion", "bash", "fish", "zsh");
  if (options.authManager) {
    add("", "auth");
    add("auth", "login", "logout", "status", "register");
  }
  if (options.mcp) add("", "mcp");
  for (const tool of tools) {
    add("describe", tool.name);
    add("--tool", tool.name);
    let prefix = "";
    for (const word of toolCommand(tool.name).split(" ")) {
      add(prefix, word);
      prefix = (prefix + " " + word).trim();
    }
    const fields = toolFields(tool, options.reservedFlags);
    add(
      prefix,
      "--help",
      "--input",
      "--input-file",
      "--json",
      "--no-json",
      ...[...toolOptions(fields).keys()].map((key) => "--" + key),
    );
    for (const name of Object.keys(fields.properties)) add(prefix, fieldLabel(name, fields.flags));
    if (fields.canPage) add(prefix, "--all");
    if (tool.policy.mode === "write") {
      if (tool.policy.dryRun) add(prefix, "--dry-run");
      if (tool.policy.confirmation === "required") add(prefix, "--yes");
      if (tool.policy.idempotency) add(prefix, "--idempotency-key");
    }
  }
  const fn = "_ai_kit_" + options.name.replace(/\W/g, "_");
  const lines: string[] = [];
  // Longest prefix wins even after positionals or flags have been entered.
  const routes = [...tree].sort(([a], [b]) => b.length - a.length);
  const globals = (options.reservedFlags ?? [])
    .filter((key) => /^[a-z][a-z0-9-]*$/.test(key))
    .map((key) => "--" + key);
  if (shell === "fish") {
    lines.push(
      "function " + fn,
      "  set -l args (commandline -opc)",
      "  set -e args[1]",
      "  set -l route ''",
      "  set -l skip 0",
      "  for word in $args",
      "    if test $skip = 1",
      "      set skip 0",
      "      continue",
      "    end",
      '    switch "$word"',
    );
    if (globals.length)
      lines.push("      case " + globals.join(" "), "        set skip 1", "        continue");
    lines.push(
      "      case --json --no-json " + globals.map((key) => "'" + key + "=*'").join(" "),
      "        continue",
      "    end",
      '    set route "$route$word "',
      "  end",
      '  switch "$route"',
    );
    for (const [route, words] of routes)
      lines.push(
        "    case '" + (route ? route + " " : "") + "*'",
        "      printf '%s\\n' " + [...words].join(" "),
      );
    lines.push("  end", "end", "complete -c " + options.name + " -f -a '(" + fn + ")'");
  } else {
    if (shell !== "bash" && shell !== "zsh") invalidOption("Choose completion bash, zsh or fish");
    const bash = shell === "bash";
    lines.push(
      fn + "() {",
      "  local route='' choices='' i word",
      bash
        ? '  for ((i=1; i<COMP_CWORD; i++)); do word="${COMP_WORDS[i]}"'
        : '  for ((i=2; i<CURRENT; i++)); do word="${words[i]}"',
      '    case "$word" in',
    );
    if (globals.length) lines.push("      " + globals.join("|") + ") i=$((i+1)); continue ;;");
    lines.push(
      "      " +
        ["--json", "--no-json", ...globals.map((key) => key + "=*")].join("|") +
        ") continue ;;",
      "    esac",
      '    route="${route}${word} "',
      "  done",
      '  case "$route" in',
    );
    for (const [route, words] of routes)
      lines.push(
        "    '" + (route ? route + " " : "") + "'*) choices='" + [...words].join(" ") + "' ;;",
      );
    lines.push(
      "  esac",
      bash
        ? '  COMPREPLY=( $(compgen -W "$choices" -- "${COMP_WORDS[COMP_CWORD]}") )'
        : "  compadd -- ${=choices}",
      "}",
      (bash ? "complete -F " : "compdef ") + fn + " " + options.name,
    );
  }
  return lines.join("\n") + "\n";
}
