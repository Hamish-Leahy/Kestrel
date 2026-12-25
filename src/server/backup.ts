import { openDatabase, snapshot } from "./storage";

process.umask(0o077);
const db = openDatabase();
try {
  console.log(await snapshot(db));
} finally {
  db.close();
}
