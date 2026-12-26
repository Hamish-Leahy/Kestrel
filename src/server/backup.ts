import { existsSync } from "node:fs";
import { resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { pathToFileURL } from "node:url";
import { databaseFile, snapshot } from "./storage";

export async function backupDatabase(path = databaseFile) {
  if (!existsSync(path)) {
    throw new Error(`No Kestrel database at ${path}. Start Kestrel or run setup first.`);
  }
  const db = new DatabaseSync(path, { readOnly: true });
  try {
    return await snapshot(db);
  } finally {
    db.close();
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  process.umask(0o077);
  console.log(await backupDatabase());
}
