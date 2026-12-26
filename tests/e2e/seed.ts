import { basename } from "node:path";
import { home, openDatabase } from "../../src/server/storage";
import { Tracker } from "../../src/server/tracker";
import { createIssue, statuses } from "../../src/shared/model";
import { addTeam } from "../team";

if (!process.env.KESTREL_HOME || !basename(home).startsWith("kestrel-ui-"))
  throw new Error("Use the temporary Playwright database");
const db = openDatabase();
try {
  addTeam(db);
  const team = new Tracker(db, "team");
  for (const status of statuses.filter((value) => value !== "Canceled")) {
    const title = status === "Todo" ? "Add keyboard shortcuts to issue views" : `Sample ${status}`;
    team.create(createIssue.parse({ project: "KES", title, status }));
  }
} finally {
  db.close();
}
