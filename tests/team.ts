import type { Database } from "../src/server/storage";

// Keep cross-workspace scenarios independent of what a new user sees.
export function addTeam(db: Database) {
  db.exec(`
    INSERT INTO workspaces VALUES ('team','Team',NULL);
    INSERT INTO projects(key,workspace,name,icon) VALUES
      ('KES','team','Kestrel','kestrel'),
      ('WEB','team','Website','globe'),
      ('INF','team','Infrastructure','layers');
  `);
}

// Return a database to its shape before the version 12 search index.
export const dropSearch = `
  ${["issue", "plan"]
    .flatMap((ref) => ["insert", "update", "delete"].map((event) => `${ref}_search_${event}`))
    .map((name) => `DROP TRIGGER ${name};`)
    .join(" ")}
  DROP TABLE search_index; DROP TABLE search_docs;`;

// Return a database to its shape before the version 14 backup status table.
export const dropBackupStatus = "DROP TABLE backup_status;";

// Return a database to its shape before the version 13 factory and cron tables.
export const dropFactory = `${dropBackupStatus} DROP TABLE cron_runs; DROP TABLE cron_jobs; DROP TABLE factory_runs; DROP TABLE factories;`;
