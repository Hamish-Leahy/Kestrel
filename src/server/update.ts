import { randomBytes, scryptSync, timingSafeEqual } from "node:crypto";
import { copyFileSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { databaseFile, openDatabase, snapshot } from "./storage";

export function authorize(directory: string, ask: (message: string) => string) {
  const path = join(directory, ".update-password");
  if (!existsSync(path)) {
    const password = ask("Create a Kestrel update password (at least 8 characters).");
    if (password.trim().length < 8) throw new Error("Use at least 8 characters");
    if (password !== ask("Confirm your Kestrel update password."))
      throw new Error("Passwords did not match");
    const salt = randomBytes(16).toString("hex");
    const hash = scryptSync(password, salt, 32).toString("hex");
    writeFileSync(path, JSON.stringify({ salt, hash }), { mode: 0o600, flag: "wx" });
    return;
  }
  const { salt, hash } = JSON.parse(readFileSync(path, "utf8"));
  for (let attempt = 0; attempt < 3; attempt++) {
    const password = ask(
      attempt ? "Incorrect password. Try again." : "Enter your Kestrel update password.",
    );
    if (timingSafeEqual(scryptSync(password, salt, 32), Buffer.from(hash, "hex"))) return;
  }
  throw new Error("Incorrect update password");
}

function check(db: DatabaseSync) {
  if (
    db.prepare("PRAGMA integrity_check").get()?.integrity_check !== "ok" ||
    db.prepare("PRAGMA foreign_key_check").get()
  )
    throw new Error("Database integrity check failed");
  if (!db.prepare("SELECT name FROM settings WHERE id=1").get())
    throw new Error("Missing Kestrel settings");
}

export async function prepareUpdate(
  file = databaseFile,
  save: (db: DatabaseSync) => Promise<string> = snapshot,
) {
  if (!existsSync(file)) return;
  const source = new DatabaseSync(file, { readOnly: true });
  let path: string;
  try {
    check(source);
    path = await save(source);
  } finally {
    source.close();
  }
  const scratch = mkdtempSync(join(dirname(path), ".trial-"));
  try {
    const trial = join(scratch, "kestrel.sqlite");
    copyFileSync(path, trial);
    const db = openDatabase(trial);
    try {
      check(db);
    } finally {
      db.close();
    }
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
  return path;
}

// Never put an older runtime back over a committed schema migration.
export function schemaVersion(file = databaseFile) {
  const db = new DatabaseSync(file, { readOnly: true });
  try {
    return Number(db.prepare("PRAGMA user_version").get()?.user_version);
  } finally {
    db.close();
  }
}
