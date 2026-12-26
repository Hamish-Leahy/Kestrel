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
