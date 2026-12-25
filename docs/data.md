[Kestrel](../README.md)

# Data and recovery

The service listens on IPv4 loopback only and validates the host, origin and a local JSON request header. It is designed for a trusted, single-user Mac. Local processes with access to your account can access the data. SQLite and snapshots are ordinary files. Keep them private.

| Location under your home directory | Contents |
| --- | --- |
| `Library/Application Support/Kestrel/kestrel.sqlite` | Workspaces, issues, activity, review state and settings |
| `Library/Application Support/Kestrel/backups/` | Consistent SQLite snapshots |
| `Library/Application Support/Kestrel/runtime/` | Installed web assets, HTTP and MCP bundles |
| `Library/Application Support/Kestrel/{server,error}.log` | Local service logs |
| `Library/LaunchAgents/local.kestrel.tracker.plist` | Login service definition |

Create a snapshot in **Settings → Data** or run `npm run backup` after building. Keep a copy on a separate volume. For recovery, stop the launch agent, dev server and connected MCP processes first. Preserve the current database together with its `-wal` and `-shm` files in a separate folder. Verify the selected snapshot with `sqlite3 "$snapshot" 'PRAGMA integrity_check; PRAGMA foreign_key_check;'`. Expect only `ok`. Restore a copy of the snapshot as `kestrel.sqlite` without old sidecars. Check for queued AI work and pending PRs before restarting. Reinstalling the Mac app restarts the service.
