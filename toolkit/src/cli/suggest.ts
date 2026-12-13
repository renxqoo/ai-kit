/** Suggest one unambiguous spelling. Limit work on long, unrelated input. */
export function closest(input: string, choices: Iterable<string>): string | undefined {
  if (input.length < 2 || input.length > 100) return;
  let best = input.length < 4 ? 1 : 2;
  let match: string | undefined;
  let matches = 0;
  for (const choice of choices) {
    if (Math.abs(input.length - choice.length) > best) continue;
    const row = Array.from({ length: input.length + 1 }, (_, i) => i);
    for (let i = 1; i <= choice.length; i++) {
      let diagonal = row[0]!;
      row[0] = i;
      for (let j = 1; j <= input.length; j++) {
        const above = row[j]!;
        row[j] = Math.min(
          above + 1,
          row[j - 1]! + 1,
          diagonal + Number(input[j - 1] !== choice[i - 1]),
        );
        diagonal = above;
      }
    }
    const distance = row[input.length]!;
    if (distance > best) continue;
    matches = distance < best ? 1 : matches + 1;
    match = choice;
    best = distance;
  }
  return matches === 1 ? match : undefined;
}

/** Only compare the command path. Unmatched trailing arguments may be private. */
export function suggestCommand(tokens: readonly string[], names: string[]): string | undefined {
  if (tokens[0] === "--tool" || tokens[0]?.includes(".")) {
    return closest(tokens[tokens[0] === "--tool" ? 1 : 0] ?? "", names);
  }
  let prefix = "";
  for (const token of tokens) {
    if (token.startsWith("-")) break;
    const choices = new Set(
      names
        .filter((name) => name.startsWith(prefix))
        .map((name) => name.slice(prefix.length).split(".", 1)[0]!),
    );
    if (!choices.has(token)) {
      const suggested = closest(token, choices);
      return suggested ? prefix + suggested : undefined;
    }
    prefix += token + ".";
  }
  return;
}
