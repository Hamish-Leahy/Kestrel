import { CircleCheck, CircleDot, CircleHelp, RefreshCw, Search, X } from "lucide-react";
import type { ReactNode } from "react";
import type { Repository } from "../shared/model";

export function GitToolbar({
  children,
  refresh,
  busy,
}: {
  children: ReactNode;
  refresh: () => void;
  busy: boolean;
}) {
  return (
    <div className="git-toolbar">
      {children}
      <button className="control" aria-label="Refresh" title="Refresh" onClick={refresh} disabled={busy}>
        <RefreshCw className={busy ? "git-spinning" : undefined} />
        <span>Refresh</span>
      </button>
    </div>
  );
}

export function GitSearch({
  label,
  value,
  change,
}: {
  label: string;
  value: string;
  change: (text: string) => void;
}) {
  return (
    <div className="git-query">
      <Search size={16} />
      <input
        aria-label={label}
        placeholder={`${label}…`}
        value={value}
        onChange={(e) => change(e.target.value)}
        onKeyDown={(e) => {
          if (e.key === "Escape") change("");
        }}
      />
      {value && (
        <button className="icon" aria-label="Clear search" onClick={() => change("")}>
          <X />
        </button>
      )}
    </div>
  );
}

export function RepoStatus({ repo }: { repo: Repository }) {
  const Icon = repo.error ? CircleHelp : repo.dirty ? CircleDot : CircleCheck;
  return (
    <span className="git-status" data-tone={repo.error ? "neutral" : repo.dirty ? "warning" : "clean"}>
      <Icon size={13} />
      {repo.error ? "Unavailable" : repo.dirty ? `${repo.dirty} changed` : "Clean"}
    </span>
  );
}
