import { FolderGit2, RefreshCw, Search } from "lucide-react";
import { useCallback, useContext, useEffect, useRef, useState } from "react";
import type { Discovery, State } from "../shared/model";
import { folderPicker } from "./desktop";
import { Dropdown } from "./dropdown";
import { api, errorText, Notice } from "./ui";

export function ChooseFolder({
  kind,
  pick,
}: {
  kind: "repository" | "discovery";
  pick: (path: string) => void;
}) {
  const [busy, setBusy] = useState(false);
  const notice = useContext(Notice);
  if (!folderPicker) return null;
  async function choose() {
    setBusy(true);
    try {
      const path = await folderPicker?.postMessage(kind);
      if (path) {
        if (/[\r\n]/.test(path)) return notice("Choose a folder without a line break in its path.");
        pick(path);
      }
    } catch {
      notice("Couldn’t open the folder picker. Try again or enter the path.");
    } finally {
      setBusy(false);
    }
  }
  return (
    <button className="control choose-folder" type="button" disabled={busy} onClick={choose}>
      <FolderGit2 />
      {kind === "repository" ? "Choose repository…" : "Add folder…"}
    </button>
  );
}

function useDiscovery(data: State) {
  const [result, setResult] = useState<Discovery>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const id = useRef(0);
  const load = useCallback(
    async (force = false) => {
      const n = ++id.current;
      setBusy(true);
      try {
        const value = await api<Discovery>(
          data.workspace,
          force ? "discovery?refresh=1" : `discovery?revision=${data.revision}`,
        );
        if (id.current === n) {
          setResult(value);
          setError("");
        }
      } catch (e) {
        if (id.current === n) setError(errorText(e));
      } finally {
        if (id.current === n) setBusy(false);
      }
    },
    [data.workspace, data.revision],
  );
  useEffect(() => {
    load();
    const refresh = () => {
      if (!document.hidden) load();
    };
    const timer = setInterval(refresh, 60000);
    document.addEventListener("visibilitychange", refresh);
    return () => {
      id.current++;
      clearInterval(timer);
      document.removeEventListener("visibilitychange", refresh);
    };
  }, [load]);
  return { result, load, busy, error };
}
export function RepositoryPicker({ data, pick }: { data: State; pick: (path: string) => void }) {
  const { result, error } = useDiscovery(data);
  if (error) return <p className="helper">{error}</p>;
  if (!result?.repositories.length) return null;
  return (
    <label>
      Discovered repositories
      <Dropdown value="" onChange={(e) => pick(e.target.value)}>
        <option disabled value="">
          Choose a local repository…
        </option>
        {result.repositories.map((r) => (
          <option key={r.path} value={r.path}>
            {r.relative}
          </option>
        ))}
      </Dropdown>
    </label>
  );
}
export function DiscoveredRepos({ data, complete }: { data: State; complete: () => Promise<void> }) {
  const { result, error, busy, load } = useDiscovery(data);
  const [query, setQuery] = useState("");
  const [selected, setSelected] = useState<string[]>([]);
  const [adding, setAdding] = useState(false);
  const notice = useContext(Notice);
  const available = result?.repositories ?? [];
  const filtered = available.filter((r) =>
    [r.relative, r.name, r.prefix, ...r.paths]
      .join(" ")
      .toLowerCase()
      .includes(query.trim().toLowerCase()),
  );
  const chosen = available.filter((r) => selected.includes(r.path)).map((r) => r.path);
  const all = filtered.length > 0 && filtered.every((r) => selected.includes(r.path));
  function toggleAll() {
    const paths = filtered.map((r) => r.path);
    setSelected(all ? selected.filter((p) => !paths.includes(p)) : [...new Set([...chosen, ...paths])]);
  }
  const workspace = data.spaces.find((w) => w.id === data.workspace)?.name;
  async function submit() {
    if (adding || !chosen.length) return;
    setAdding(true);
    try {
      await api(data.workspace, "import", { paths: chosen });
      await complete();
      notice(`Added ${chosen.length} ${chosen.length === 1 ? "project" : "projects"} to ${workspace}`);
      setSelected([]);
      setQuery("");
    } catch (e) {
      notice(errorText(e));
      load(true);
    } finally {
      setAdding(false);
    }
  }
  return (
    <section className="discovery">
      <div className="discovery-heading">
        <FolderGit2 size={19} />
        <h2>Discovered repositories</h2>
        <span className="total">{available.length}</span>
        <button
          className="control push"
          disabled={busy}
          onClick={() => load(true)}
          aria-label="Rescan folders"
        >
          <RefreshCw />
          {busy ? "Scanning…" : "Rescan"}
        </button>
      </div>
      <p className="helper" title={result?.root}>
        Kestrel checks <strong>{data.options.roots.join(", ")}</strong> every minute while this view is
        open. Add repositories to {workspace} to track Git activity and share it with MCP clients.
      </p>
      {error && <p role="alert">{error}</p>}
      {folderPicker && (
        <p className="helper">
          When macOS asks to access a folder or drive you chose, click <strong>Allow</strong>. If you
          denied access, open{" "}
          <strong>System Settings → Privacy &amp; Security → Files &amp; Folders</strong>, enable that
          location for Kestrel, then click Rescan.
        </p>
      )}
      {result && (result.limited || !!result.skipped) && (
        <p className="helper">
          {result.limited ? "Scan limit reached. " : ""}
          {result.skipped > 0 && `Skipped ${result.skipped} unreadable folders or Git checkouts.`}
        </p>
      )}
      {available.length > 0 && (
        <>
          <div className="discovery-actions">
            <label className="repo-check">
              <input
                type="checkbox"
                disabled={!filtered.length || adding}
                checked={all}
                onChange={toggleAll}
              />
              Select all
            </label>
            <label className="repo-query">
              <Search size={15} />
              <input
                placeholder="Find a repository…"
                aria-label="Find a repository"
                value={query}
                onChange={(e) => setQuery(e.target.value)}
              />
            </label>
            <button
              className={chosen.length ? "primary push" : "control push"}
              onClick={submit}
              disabled={!chosen.length || adding || chosen.length > 100}
            >
              {adding ? "Adding…" : `Add ${chosen.length || ""} to ${workspace}`}
            </button>
          </div>
          {chosen.length > 100 && <p role="alert">Add up to 100 projects at a time.</p>}
          {filtered.map((item) => (
            <label key={item.path} className="discovery-row">
              <input
                type="checkbox"
                aria-label={item.name}
                disabled={adding}
                checked={chosen.includes(item.path)}
                onChange={(e) =>
                  setSelected(
                    e.target.checked ? [...chosen, item.path] : chosen.filter((p) => p !== item.path),
                  )
                }
              />
              <div className="grow">
                <strong>{item.name}</strong>
                <small title={item.path}>{item.relative}</small>
              </div>
              {item.paths.length > 1 && (
                <span className="worktrees" title={item.paths.join("\n")}>
                  {item.paths.length} worktrees
                </span>
              )}
              <span className="prefix" title="Suggested issue prefix">
                {item.prefix}
              </span>
            </label>
          ))}
          {!filtered.length && <p className="helper">No matching folders</p>}
        </>
      )}
      {!busy && !error && result && !available.length && (
        <p className="helper">No unconnected repositories found.</p>
      )}
    </section>
  );
}
