import {
  Activity,
  ArrowUpRight,
  ChartNoAxesColumn,
  CircleDollarSign,
  Database,
  Download,
  Gauge,
  Info,
  RefreshCw,
  Zap,
} from "lucide-react";
import { useCallback, useEffect, useRef, useState } from "react";
import type { State } from "../shared/model";
import {
  breakdown,
  summarize,
  type UsageLimit,
  type UsageRecord,
  type UsageReport,
  type UsageTotals,
} from "../shared/usage";
import { Dropdown } from "./dropdown";
import { api, errorText, ProjectIcon, timestamp } from "./ui";
import { compact, exact, money, UsageChart } from "./usage-chart";
import "./tokens.css";

const providers: Record<string, string> = {
  codex: "Codex",
  claudeAgent: "Claude",
  claude: "Claude",
  antigravity: "Antigravity",
  cursor: "Cursor",
};
function providerName(id: string) {
  const [base, number] = id.split("_");
  if (!Object.hasOwn(providers, base)) return id;
  return number && /^\d+$/.test(number)
    ? `${providers[base]} ${number}`
    : Object.hasOwn(providers, id)
      ? providers[id]
      : id;
}

export function UsagePeriod({ days, setDays }: { days: number; setDays: (days: number) => void }) {
  return (
    <div className="segments usage-period">
      {[1, 7, 30, 90].map((value) => (
        <button key={value} aria-pressed={days === value} onClick={() => setDays(value)}>
          {value === 1 ? (
            "Today"
          ) : (
            <>
              {value}
              <span> days</span>
            </>
          )}
        </button>
      ))}
    </div>
  );
}

function useReport(workspace: string, days: number) {
  const [result, setResult] = useState<{ report: UsageReport; days: number }>();
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const latest = useRef(0);
  const refresh = useCallback(async () => {
    const request = ++latest.current;
    setBusy(true);
    try {
      const report = await api<UsageReport>(workspace, `usage?days=${days}`);
      if (request !== latest.current) return;
      if (report.status === "unavailable")
        throw new Error("Can’t read local T3 usage. Check T3 Code and refresh.");
      setError("");
      setResult({ report, days });
    } catch (error) {
      if (request === latest.current) setError(errorText(error));
    } finally {
      if (request === latest.current) setBusy(false);
    }
  }, [workspace, days]);
  useEffect(() => {
    void refresh();
    const check = () => {
      if (!document.hidden) void refresh();
    };
    const interval = window.setInterval(check, 60000);
    window.addEventListener("focus", check);
    return () => {
      latest.current++;
      clearInterval(interval);
      window.removeEventListener("focus", check);
    };
  }, [refresh]);
  return { report: result?.days === days ? result.report : undefined, error, refresh, busy };
}

function Metrics({ totals: t }: { totals: UsageTotals }) {
  const prompt = t.input + t.cacheRead + t.cacheWrite;
  return (
    <div className="usage-metrics">
      <div>
        <h3>
          <ChartNoAxesColumn />
          Total tokens
        </h3>
        <strong title={exact(t.total)}>{compact(t.total)}</strong>
        <small>
          {exact(t.turns)} {t.turns === 1 ? "turn" : "turns"}
          {t.partial > 0 && ` · ${t.partial} partial`}
        </small>
      </div>
      <div>
        <h3>
          <CircleDollarSign />
          Estimated cost
        </h3>
        <strong>{money(t.costUsd)}</strong>
        <small>
          {t.priced === t.turns
            ? "USD · All turns priced"
            : !t.priced
              ? "No matching prices"
              : `${t.priced} of ${t.turns} turns priced`}
        </small>
      </div>
      <div>
        <h3>
          <Database />
          Cache hit rate
        </h3>
        <strong>{prompt ? `${((t.cacheRead / prompt) * 100).toFixed(1)}%` : "—"}</strong>
        <small title={exact(t.cacheRead)}>{compact(t.cacheRead)} cached input</small>
      </div>
      <div>
        <h3>
          <Zap />
          Output tokens
        </h3>
        <strong title={exact(t.output)}>{compact(t.output)}</strong>
        <small title={exact(t.reasoning)}>{compact(t.reasoning)} reasoning</small>
      </div>
    </div>
  );
}

function windowName(minutes: number) {
  if (minutes === 10080) return "Weekly";
  if (minutes === 1440) return "Daily";
  if (minutes % 60 === 0) return `${minutes / 60}-hour`;
  return `${minutes}-minute`;
}
function Limits({
  limits,
  data,
  open,
}: {
  limits: UsageLimit[];
  data: State;
  open: (key: string) => void;
}) {
  const blocked = data.issues.filter(
    (i) =>
      !i.archived &&
      !["Canceled", "Done"].includes(i.status) &&
      (i.sessionStatus === "Rate limited" || i.sessionStatus === "Out of credits"),
  );
  const groups = new Map<string, UsageLimit[]>();
  for (const item of limits) {
    const name = providerName(item.provider) + (item.pool === "codex" ? "" : ` · ${item.pool}`);
    const group = groups.get(name);
    if (group) group.push(item);
    else groups.set(name, [item]);
  }
  return (
    <section className="usage-panel usage-limits">
      <div className="usage-line">
        <h2>Usage limits</h2>
        <Gauge className="push muted" size={18} />
      </div>
      <small>Account-wide · All projects</small>
      <div className="usage-windows">
        {[...groups].map(([name, items]) => (
          <div key={name} className="usage-account">
            <h3>{name}</h3>
            {items.map((limit) => (
              <div key={limit.minutes} className="usage-window">
                <div className="usage-line">
                  <span>{windowName(limit.minutes)}</span>
                  <b className="push">{limit.usedPercent}% used</b>
                </div>
                <progress
                  aria-label={`${name} ${windowName(limit.minutes)} usage`}
                  max={100}
                  value={limit.usedPercent}
                  className={limit.usedPercent >= 90 ? "near-limit" : ""}
                />
                <small>Resets {timestamp(limit.resetsAt)}</small>
              </div>
            ))}
            <small>Reported {timestamp(items[0].observedAt)}</small>
          </div>
        ))}
        {!limits.length && (
          <p className="usage-hint">
            No current limit reported. Windows appear when a local Codex session shares a percentage and
            reset time.
          </p>
        )}
        {blocked.map((i) => (
          <button key={i.key} className="usage-link" onClick={() => open(i.key)}>
            {i.key} · {i.sessionStatus}
            <ArrowUpRight size={14} />
          </button>
        ))}
      </div>
    </section>
  );
}

const dimensions = {
  Projects: (r: UsageRecord) => r.project,
  Providers: (r: UsageRecord) => r.provider,
  Models: (r: UsageRecord) => r.model,
  Issues: (r: UsageRecord) => r.issue ?? "Unlinked",
};
type Dimension = keyof typeof dimensions;

function exportCsv(records: UsageRecord[]) {
  const header = [
    "Time (UTC)",
    "Project",
    "Issue",
    "Provider",
    "Model",
    "New input",
    "Cache read",
    "Cache write",
    "Output",
    "Reasoning (in output)",
    "Total tokens",
    "Estimated USD",
    "Partial",
  ];
  const rows = records.map((r) => [
    r.at,
    r.project,
    r.issue ?? "",
    r.provider,
    r.model,
    r.input,
    r.cacheRead,
    r.cacheWrite,
    r.output,
    r.reasoning,
    r.input + r.cacheRead + r.cacheWrite + r.output,
    r.costUsd ?? "",
    r.partial,
  ]);
  const csv = [header, ...rows]
    .map((row) =>
      row
        .map((value) => {
          const text = String(value);
          const safe = /^\s*[=+@-]/.test(text) ? `'${text}` : text;
          return `"${safe.replaceAll('"', '""')}"`;
        })
        .join(","),
    )
    .join("\r\n");
  const link = document.createElement("a");
  link.href = URL.createObjectURL(new Blob([csv], { type: "text/csv;charset=utf-8" }));
  link.download = "kestrel-usage.csv";
  link.click();
  setTimeout(() => URL.revokeObjectURL(link.href), 1000);
}

function Breakdown({
  records,
  data,
  open,
}: {
  records: UsageRecord[];
  data: State;
  open: (key: string) => void;
}) {
  const [dimension, setDimension] = useState<Dimension>("Projects");
  const [sort, setSort] = useState<"total" | "costUsd">("total");
  const rows = breakdown(records, dimensions[dimension]);
  const peak = rows[0]?.total;
  if (sort === "costUsd") rows.sort((a, b) => (b.costUsd ?? -1) - (a.costUsd ?? -1));
  function label(key: string) {
    if (dimension === "Projects") {
      const project = data.projects.find((p) => p.key === key);
      if (project)
        return (
          <>
            <ProjectIcon icon={project.icon} logo={project.logo} />
            {project.name}
          </>
        );
    }
    if (dimension === "Providers") return providerName(key);
    if (dimension === "Issues" && key !== "Unlinked")
      return (
        <button
          className="usage-link"
          title={data.issues.find((i) => i.key === key)?.title}
          onClick={() => open(key)}
        >
          {key}
          <ArrowUpRight size={13} />
        </button>
      );
    return key;
  }
  return (
    <section className="usage-panel usage-breakdown">
      <div className="usage-line">
        <h2>Breakdown</h2>
        <div className="segments">
          {(Object.keys(dimensions) as Dimension[]).map((name) => (
            <button key={name} aria-pressed={dimension === name} onClick={() => setDimension(name)}>
              {name}
            </button>
          ))}
        </div>
        <button className="control push" onClick={() => exportCsv(records)}>
          <Download />
          Export CSV
        </button>
      </div>
      <div className="usage-table">
        <table>
          <thead>
            <tr>
              <th>{dimension.slice(0, -1)}</th>
              <th>Turns</th>
              <th>New input</th>
              <th>Cache read</th>
              <th>Cache write</th>
              <th>Output</th>
              <th aria-sort={sort === "total" ? "descending" : "none"}>
                <button onClick={() => setSort("total")}>Tokens{sort === "total" && " ↓"}</button>
              </th>
              <th aria-sort={sort === "costUsd" ? "descending" : "none"}>
                <button onClick={() => setSort("costUsd")}>Est. cost{sort === "costUsd" && " ↓"}</button>
              </th>
            </tr>
          </thead>
          <tbody>
            {rows.map((row) => (
              <tr key={row.key}>
                <th scope="row">
                  <span>{label(row.key)}</span>
                </th>
                <td>{exact(row.turns)}</td>
                {[row.input, row.cacheRead, row.cacheWrite, row.output].map((n, i) => (
                  <td key={["input", "read", "write", "output"][i]} title={exact(n)}>
                    {compact(n)}
                  </td>
                ))}
                <td title={exact(row.total)}>
                  <div className="usage-amount">
                    <span>
                      <i style={{ width: `${peak ? (row.total / peak) * 100 : 0}%` }} />
                    </span>
                    {compact(row.total)}
                  </div>
                </td>
                <td title={`${row.priced} of ${row.turns} turns priced`}>
                  {money(row.costUsd)}
                  {row.priced > 0 && row.priced < row.turns && "*"}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      {records.some((r) => r.costUsd === null) && (
        <p className="usage-hint">
          A dash means no price was reported or matched. * Partial estimates include priced turns only.
        </p>
      )}
    </section>
  );
}

function Filter({
  name,
  values,
  value,
  change,
}: {
  name: string;
  values: string[][];
  value: string;
  change: (value: string) => void;
}) {
  return (
    <Dropdown aria-label={`Filter by ${name}`} value={value} onChange={(e) => change(e.target.value)}>
      <option value="">All {name}s</option>
      {values.map(([id, label]) => (
        <option key={id} value={id}>
          {label}
        </option>
      ))}
    </Dropdown>
  );
}

export function Tokens({
  days,
  data,
  open,
  manage,
}: {
  days: number;
  data: State;
  open: (key: string) => void;
  manage: () => void;
}) {
  const { report, error, refresh, busy } = useReport(data.workspace, days);
  const [project, setProject] = useState("");
  const [provider, setProvider] = useState("");
  const [model, setModel] = useState("");
  const all = report?.records ?? [];
  const providerIds = [
    ...new Set([
      ...all.map((r) => r.provider),
      ...(report?.limits.map((l) => l.provider) ?? []),
      ...(provider ? [provider] : []),
    ]),
  ].sort();
  const models = [...new Set([...all.map((r) => r.model), ...(model ? [model] : [])])].sort();
  const records = all.filter(
    (r) =>
      (!project || project === r.project) &&
      (!provider || provider === r.provider) &&
      (!model || model === r.model),
  );
  const connected = data.projects.some((p) => p.path) || data.issues.some((i) => i.sessionStatus);
  const filtered = project || provider || model;
  const missing = report?.status === "missing";
  // An active filter explains an empty view itself; setup prompts only apply to the unfiltered view.
  const showConnect = !filtered && !connected;
  const showMissing = !filtered && connected && missing;
  return (
    <div className="usage">
      <div className="usage-line usage-filters">
        <Filter
          name="project"
          value={project}
          change={setProject}
          values={data.projects.map((p) => [p.key, p.name])}
        />
        <Filter
          name="provider"
          value={provider}
          change={setProvider}
          values={providerIds.map((id) => [id, providerName(id)])}
        />
        <Filter name="model" value={model} change={setModel} values={models.map((id) => [id, id])} />
        <div className="push usage-line">
          {report && (
            <small>
              Checked{" "}
              {new Date(report.checkedAt).toLocaleTimeString("en-US", {
                hour: "numeric",
                minute: "2-digit",
              })}
            </small>
          )}
          {filtered && (
            <button
              className="control"
              onClick={() => {
                setProject("");
                setProvider("");
                setModel("");
              }}
            >
              Clear filters
            </button>
          )}
          <button
            aria-label="Refresh usage"
            title="Refresh usage"
            disabled={busy}
            className="control"
            onClick={refresh}
          >
            <RefreshCw />
          </button>
        </div>
      </div>
      {error && (
        <p className="usage-error" role="alert">
          {error} {report && "Showing the last successful report."}
        </p>
      )}
      {!report && !error && (
        <div className="empty" role="status">
          Reading local usage…
        </div>
      )}
      {report && (
        <>
          {!!records.length && <Metrics totals={summarize(records)} />}
          <div className="usage-dashboard">
            {records.length ? (
              <UsageChart days={days} records={records} checkedAt={report.checkedAt} />
            ) : (
              <section className="usage-panel usage-empty">
                <Activity size={28} />
                <h2>
                  {showConnect
                    ? "Connect a project to track usage"
                    : showMissing
                      ? "T3 history unavailable"
                      : "No usage in this selection"}
                </h2>
                <p className="usage-hint">
                  {showConnect
                    ? "Connect a local repository that you use with T3 Code. Usage will appear here automatically."
                    : showMissing
                      ? "Open T3 Code on this Mac and refresh after a provider reports usage."
                      : "Try a longer period or another project. Turns appear when T3 reports token counts."}
                </p>
                {showConnect && (
                  <button className="control" onClick={manage}>
                    Manage projects
                  </button>
                )}
              </section>
            )}
            <Limits
              data={data}
              limits={report.limits.filter((l) => !provider || provider === l.provider)}
              open={open}
            />
          </div>
          {!!records.length && <Breakdown data={data} records={records} open={open} />}
          <details className="usage-notes">
            <summary>
              <Info size={14} />
              How usage is calculated
            </summary>
            <p>
              Includes reported T3 turns from connected repositories and linked issues, grouped by local
              date. Cache reads and writes count once. Reasoning is included in output. Partial turns may
              be incomplete.
            </p>
            <p>
              USD estimates use provider costs or T3’s cached base rates
              {report.ratesAt ? ` from ${timestamp(report.ratesAt)}` : ""}. Actual charges depend on
              subscription, service tier and request size. Limits use the most recent unexpired Codex
              reports found for this workspace.
            </p>
          </details>
          {report.skipped > 0 && (
            <small>{report.skipped} turns with unavailable or invalid usage excluded.</small>
          )}
        </>
      )}
    </div>
  );
}
