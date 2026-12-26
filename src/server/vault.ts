import { existsSync, linkSync, mkdirSync, mkdtempSync, rmSync, statSync } from "node:fs";
import { dirname, join } from "node:path";
import type { SQLOutputValue } from "node:sqlite";
import Cipher from "better-sqlite3-multiple-ciphers";
import { databasePassword } from "../shared/model";
import { type Database, initialize } from "./storage";
import { Problem } from "./tracker";

// Keep the native module beside the built backend. Source tests use the npm prebuild.
function connect(file: string, password: string, create: boolean, examples = false) {
  const binding = join(import.meta.dirname, "sqlite.node");
  const cipher = new Cipher(file, {
    fileMustExist: !create,
    ...(existsSync(binding) ? { nativeBinding: binding } : {}),
  });
  const key = Buffer.from(password, "utf8");
  try {
    cipher.pragma("cipher='sqlcipher'");
    cipher.pragma("legacy=4");
    if (cipher.key(key) !== 0) throw new Error("Could not set database key");
    cipher.pragma("temp_store=MEMORY");
    if (!create) {
      try {
        cipher.prepare("SELECT name FROM settings WHERE id=1").get();
      } catch {
        throw new Problem(
          "Incorrect password or unreadable database. Check the password and try again.",
          401,
        );
      }
    }
    const db: Database = {
      exec: (sql) => cipher.exec(sql),
      prepare: (sql) => cipher.prepare<unknown[], Record<string, SQLOutputValue>>(sql),
      close: () => cipher.close(),
    };
    initialize(db, true, examples);
    return db;
  } catch (error) {
    cipher.close();
    throw error;
  } finally {
    key.fill(0);
  }
}

export function openVault(file: string, password: string, create: boolean, examples = false) {
  databasePassword.parse(password);
  if (!create) {
    if (!existsSync(file) || !statSync(file).size)
      throw new Problem("No readable database found. Check your backup.", 409);
    return connect(file, password, false);
  }
  if (existsSync(file)) throw new Problem("A database already exists. Reload to unlock it.", 409);
  mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
  // Publish an initialized file only after closing its WAL. Never replace an existing store.
  const dir = mkdtempSync(join(dirname(file), ".setup-"));
  const staged = join(dir, "kestrel.sqlite");
  try {
    connect(staged, password, true, examples).close();
    linkSync(staged, file);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
  return connect(file, password, false);
}
