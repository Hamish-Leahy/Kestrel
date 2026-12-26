import { useState } from "react";
import { summarize, type UsageRecord, type UsageTotals } from "../shared/usage";
import { prettyDate } from "./ui";

const short = new Intl.NumberFormat("en-US", { notation: "compact", maximumFractionDigits: 2 });
export const compact = (value: number) => short.format(value);
export const exact = (value: number) => value.toLocaleString("en-US");
export const money = (value: number | null) =>
  value === null
    ? "—"
    : value > 0 && value < 0.01
      ? "<$0.01"
      : value.toLocaleString("en-US", { style: "currency", currency: "USD" });

const categories = {
  input: "New input",
  cacheRead: "Cache read",
  cacheWrite: "Cache write",
  output: "Output",
};
type Category = keyof typeof categories;
const keys = Object.keys(categories) as Category[];

function timeline(records: UsageRecord[], days: number, checkedAt: string) {
  const today = new Date(checkedAt);
  const hourly = days === 1;
  const entries = new Map<string, UsageRecord[]>();
  for (const record of records) {
    const time = new Date(record.at);
    const key = hourly ? String(time.getHours()) : time.toDateString();
    const group = entries.get(key);
    if (group) group.push(record);
    else entries.set(key, [record]);
  }
  return Array.from({ length: hourly ? 24 : days }, (_, i) => {
    const date = new Date(today);
    date.setDate(today.getDate() - days + 1 + i);
    const label = hourly ? `${String(i).padStart(2, "0")}:00` : prettyDate(date.toISOString());
    const key = hourly ? String(i) : date.toDateString();
    return { label, ...summarize(entries.get(key) ?? []) };
  });
}

function ChartDetails({ point }: { point: UsageTotals & { label: string } }) {
  return (
    <div className="usage-tooltip">
      <strong>{point.label}</strong>
      {point.turns ? (
        <>
          {keys.map((key) => (
            <span key={key}>
              <i className={key} />
              {categories[key]} <b>{exact(point[key])}</b>
            </span>
          ))}
          <span>
            Total <b>{exact(point.total)}</b>
          </span>
          <span>
            Est. cost {point.priced < point.turns && point.priced > 0 ? "(partial)" : ""}
            <b>{money(point.costUsd)}</b>
          </span>
        </>
      ) : (
        <span>No reported turns</span>
      )}
    </div>
  );
}

export function UsageChart({
  records,
  days,
  checkedAt,
}: {
  records: UsageRecord[];
  days: number;
  checkedAt: string;
}) {
  const [cost, setCost] = useState(false);
  const [active, setActive] = useState<number>();
  const points = timeline(records, days, checkedAt);
  const value = (point: UsageTotals) => (cost ? (point.costUsd ?? 0) : point.total);
  const peak = Math.max(...points.map(value));
  const unit = 10 ** Math.floor(Math.log10((peak || 4) / 4));
  const top = Math.ceil((peak || 4) / 4 / unit) * 4 * unit;
  const labels =
    days === 1
      ? [0, 6, 12, 18, 23]
      : days === 7
        ? [0, 2, 4, 6]
        : [0, Math.floor(days / 4), Math.floor(days / 2), Math.floor((days * 3) / 4), days - 1];
  const unpriced = cost && !points.some((p) => p.priced);
  return (
    <section className="usage-panel usage-chart" aria-label="Usage history">
      <div className="usage-line">
        <h2>{days === 1 ? "Hourly usage" : "Daily usage"}</h2>
        <div className="segments push">
          <button aria-pressed={!cost} onClick={() => setCost(false)}>
            Tokens
          </button>
          <button aria-pressed={cost} onClick={() => setCost(true)}>
            Cost
          </button>
        </div>
      </div>
      {unpriced ? (
        <div className="usage-placeholder">No prices available for this selection.</div>
      ) : (
        <>
          <div className="usage-plot">
            {[4, 3, 2, 1, 0].map((tick) => {
              const amount = (top * tick) / 4;
              return (
                <div key={tick} className="usage-rule" style={{ bottom: `${tick * 25}%` }}>
                  <span>{cost ? `$${compact(amount)}` : compact(amount)}</span>
                </div>
              );
            })}
            <div className="usage-bars">
              {points.map((point, index) => (
                <button
                  key={point.label}
                  className="usage-column"
                  aria-label={`${point.label}, ${exact(point.total)} tokens, ${point.costUsd === null ? "cost unavailable" : money(point.costUsd)}`}
                  tabIndex={index === points.length - 1 ? 0 : -1}
                  onMouseEnter={() => setActive(index)}
                  onMouseLeave={() => setActive(undefined)}
                  onFocus={() => setActive(index)}
                  onBlur={() => setActive(undefined)}
                  onClick={() => setActive(index)}
                  onKeyDown={(event) => {
                    if (event.key === "Escape") setActive(undefined);
                    if (event.key === "ArrowLeft" || event.key === "ArrowRight") {
                      event.preventDefault();
                      const target =
                        event.key === "ArrowLeft"
                          ? event.currentTarget.previousElementSibling
                          : event.currentTarget.nextElementSibling;
                      if (target instanceof HTMLElement) target.focus();
                    }
                  }}
                >
                  <span className="usage-stack" style={{ height: `${(value(point) / top) * 100}%` }}>
                    {cost ? (
                      <i className="cost" />
                    ) : (
                      keys.map((key) => <i className={key} key={key} style={{ flexGrow: point[key] }} />)
                    )}
                  </span>
                </button>
              ))}
              {active !== undefined && points[active] && (
                <div
                  className="usage-float"
                  style={{
                    left: `clamp(48px, ${((active + 0.5) / points.length) * 100}%, 100% - 88px)`,
                  }}
                >
                  <ChartDetails point={points[active]} />
                </div>
              )}
            </div>
            {labels.map((i) => (
              <small
                key={i}
                className="usage-tick"
                style={{ left: `${((i + 0.5) * 100) / points.length}%` }}
              >
                {points[i].label}
              </small>
            ))}
          </div>
          <div className="usage-legend">
            {cost ? (
              <span>
                <i className="cost" />
                Estimated USD · priced turns only
              </span>
            ) : (
              keys.map((key) => (
                <span key={key}>
                  <i className={key} />
                  {categories[key]}
                </span>
              ))
            )}
          </div>
        </>
      )}
    </section>
  );
}
