import { createHash } from "node:crypto";

/** Keep existing paths for Unicode keys. UTF-8 cannot start with 0xff, and
 * JSON escapes unpaired surrogates instead of replacing them with U+FFFD. */
export function storeKeyDigest(key: string): string {
  const hash = createHash("sha256");
  if (key.isWellFormed()) hash.update(key);
  else hash.update(Uint8Array.of(0xff)).update(JSON.stringify(key));
  return hash.digest("hex");
}
