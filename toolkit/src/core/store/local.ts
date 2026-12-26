/** Local filesystem & SQLite-locked store (CLI / Local MCP only). */
export { createFileStore, expandHomeDir } from "./file-store.js";
export type { FileStoreOptions } from "./file-store.js";
export { withSqliteLock } from "./sqlite-lock.js";
export type { SqliteLockOptions } from "./sqlite-lock.js";
export { createKeychainStore, type KeychainBackend } from "./keychain.js";
