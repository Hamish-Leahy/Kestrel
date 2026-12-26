import {
  Box,
  Check,
  CodeXml,
  Copy,
  Globe,
  Hexagon,
  Layers,
  Minus,
  Sparkles,
  SquareTerminal,
  UserRound,
  X,
  Zap,
} from "lucide-react";
import { createContext, type ReactNode, useContext, useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import type { Assignee, Priority, Project, Status, Workspace } from "../shared/model";

// Keep the one-launch capability out of URLs, referrers, and persistent storage.
if (location.hash.startsWith("#desktop=")) {
  sessionStorage.setItem("kestrel.desktop", location.hash.slice("#desktop=".length));
  history.replaceState(null, "", location.pathname);
}
export const desktopSession = sessionStorage.getItem("kestrel.desktop");

export async function api<T>(space: Workspace, path: string, input?: unknown): Promise<T> {
  const headers = new Headers();
  if (desktopSession) headers.set("x-kestrel-session", desktopSession);
  if (input !== undefined) {
    headers.set("content-type", "application/json");
    headers.set("x-kestrel", "local");
  }
  const res = await fetch(
    `/api/${path}${path.includes("?") ? "&" : "?"}workspace=${space}`,
    input === undefined
      ? { headers }
      : {
          method: "POST",
          headers,
          body: JSON.stringify(input),
        },
  );
  const value = await res.json();
  if (!res.ok) throw new Error(value.error || "Operation failed");
  return value;
}
export const errorText = (error: unknown) => (error instanceof Error ? error.message : "Try again");
export type NoticeUndo = {
  action: "archive" | "restore";
  issues: { key: string; version: number }[];
};
export type NoticeOptions = { undo?: NoticeUndo };
export const Notice = createContext<(message: string, options?: NoticeOptions) => void>(() => {});
export const Name = createContext("Me");
export const prettyDate = (date: string) =>
  new Date(date.length === 10 ? `${date}T12:00:00` : date).toLocaleDateString("en-US", {
    month: "short",
    day: "numeric",
  });
export const timestamp = (date: string) =>
  new Date(date).toLocaleString("en-AU", {
    month: "short",
    day: "numeric",
    hour: "numeric",
    minute: "2-digit",
  });
export function initials(name: string) {
  return name
    .trim()
    .split(/\s+/)
    .slice(0, 2)
    .map((n) => n.charAt(0))
    .join("")
    .toUpperCase();
}
export function Avatar({ who }: { who: Assignee }) {
  const name = useContext(Name);
  return (
    <span className={`avatar ${who.toLowerCase()}`} title={who === "Me" ? name : who}>
      {who === "AI" ? (
        <Sparkles size={14} fill="currentColor" />
      ) : who === "Me" ? (
        initials(name)
      ) : (
        <UserRound size={13} />
      )}
    </span>
  );
}
export function AgentStatus({ state, title }: { state: string; title?: string | null }) {
  const attention = [
    "Waiting for input",
    "Launch failed",
    "Stopped",
    "Failed",
    "Rate limited",
    "Out of credits",
    "Needs attention",
    "Blocked",
  ].includes(state);
  const tone = attention ? "attention" : ["completed", "Merged"].includes(state) ? "complete" : "active";
  return (
    <span className="agent-status" data-tone={tone} title={title || undefined}>
      {state.charAt(0).toUpperCase() + state.slice(1)}
    </span>
  );
}
const projectIcons = {
  box: Box,
  globe: Globe,
  layers: Layers,
  code: CodeXml,
  zap: Zap,
  terminal: SquareTerminal,
  hexagon: Hexagon,
};
export function ProjectIcon({ icon, logo }: { icon: Project["icon"]; logo?: string | null }) {
  if (logo)
    return (
      <span className="project-icon own-logo">
        <img alt="" src={logo} />
      </span>
    );
  const Icon = icon === "kestrel" ? null : projectIcons[icon];
  return (
    <span className={`project-icon ${icon}`}>
      {Icon ? <Icon size={13} strokeWidth={2.3} /> : <img src="/kestrel.svg" alt="" />}
    </span>
  );
}
export function StatusIcon({ value }: { value: Status }) {
  return (
    <svg
      className="status-icon"
      role="img"
      aria-label={value}
      width="17"
      height="17"
      viewBox="0 0 18 18"
      fill="none"
    >
      <circle
        cx="9"
        cy="9"
        r="7"
        stroke={
          {
            "In progress": "#e9a310",
            "In review": "#9062e4",
            Todo: "#8b939e",
            Backlog: "#9ba1aa",
            Done: "#32a57a",
            Canceled: "#9ba1aa",
          }[value]
        }
        strokeWidth="1.9"
        strokeDasharray={value === "Backlog" ? "3 2" : undefined}
        fill={value === "Done" ? "#32a57a" : "none"}
      />
      {value === "In progress" && <path d="M9 4.25a4.75 4.75 0 0 1 0 9.5Z" fill="#f0ac1a" />}
      {value === "In review" && <path d="M9 4.25A4.75 4.75 0 1 1 4.25 9H9Z" fill="#9062e4" />}
      {value === "Done" && (
        <path
          d="m5.5 9 2.3 2.3L12.7 6.7"
          stroke="white"
          strokeWidth="1.8"
          strokeLinecap="round"
          strokeLinejoin="round"
        />
      )}
      {value === "Canceled" && <path d="M6 6l6 6m0-6-6 6" stroke="#9ba1aa" strokeWidth="1.7" />}
    </svg>
  );
}
export function PriorityIcon({ value }: { value: Priority }) {
  const n = ["None", "Low", "Medium", "High"].indexOf(value);
  return (
    <span className="priority" title={`${value} priority`}>
      {value === "Urgent" ? (
        <b>!</b>
      ) : value === "None" ? (
        <Minus size={15} />
      ) : (
        <svg width="16" height="16" viewBox="0 0 16 16" aria-label={value} role="img">
          {[0, 1, 2].map((i) => (
            <rect
              key={i}
              x={1 + i * 5}
              y={10 - i * 4}
              width="3.2"
              height={4 + i * 4}
              rx=".8"
              fill={i < n ? "#646973" : "#d9dce1"}
            />
          ))}
        </svg>
      )}
    </span>
  );
}
export const standardLabels = ["Feature", "Bug", "Design", "Infrastructure", "Docs", "Improvement"];
export function Label({ text }: { text: string }) {
  return (
    <span className={`label label-${standardLabels.indexOf(text)}`}>
      <i />
      {text}
    </span>
  );
}
export function CopyButton({
  text,
  label = "Copy",
  showLabel = false,
}: {
  text: string;
  label?: string;
  showLabel?: boolean;
}) {
  const notice = useContext(Notice);
  const [copied, setCopied] = useState(false);
  useEffect(() => {
    if (!copied) return;
    const timer = window.setTimeout(() => setCopied(false), 1600);
    return () => window.clearTimeout(timer);
  }, [copied]);
  return (
    <button
      type="button"
      className={showLabel ? "control" : "icon"}
      title={label}
      aria-label={label}
      onClick={async () => {
        try {
          await navigator.clipboard.writeText(text);
          setCopied(true);
          notice("Copied to clipboard");
        } catch {
          notice("Clipboard unavailable");
        }
      }}
    >
      {copied ? <Check /> : <Copy />}
      {showLabel && (copied ? "Copied" : label)}
    </button>
  );
}

export function Popup({
  label,
  description,
  trigger,
  children,
  className = "control",
  popupClassName = "",
  align = "left",
}: {
  label: string;
  description?: string;
  trigger: ReactNode;
  children: (close: () => void) => ReactNode;
  className?: string;
  popupClassName?: string;
  align?: "left" | "right";
}) {
  const [open, setOpen] = useState(false);
  const anchor = useRef<HTMLButtonElement>(null);
  const box = useRef<HTMLFieldSetElement>(null);
  useEffect(() => {
    if (!open) return;
    function close() {
      setOpen(false);
    }
    function outside(e: Event) {
      if ((e.target as Element)?.closest?.(".option-menu")) return;
      if (!box.current?.contains(e.target as Node) && !anchor.current?.contains(e.target as Node))
        close();
    }
    function keyboard(e: KeyboardEvent) {
      if (document.querySelector(".option-menu")) return;
      if (e.key === "Escape") {
        e.preventDefault();
        e.stopPropagation();
        close();
        anchor.current?.focus();
      }
    }
    const button = anchor.current;
    const menu = box.current;
    if (!button || !menu) return;
    const rect = button.getBoundingClientRect();
    const x = align === "left" ? rect.left : rect.right - menu.offsetWidth;
    menu.style.left = `${Math.max(8, Math.min(x, innerWidth - menu.offsetWidth - 8))}px`;
    if (innerHeight - rect.bottom < menu.offsetHeight + 10 && rect.top > innerHeight - rect.bottom)
      menu.style.bottom = `${innerHeight - rect.top + 5}px`;
    else menu.style.top = `${rect.bottom + 5}px`;
    menu.style.visibility = "visible";
    menu.querySelector("button")?.focus({ preventScroll: true });
    window.addEventListener("pointerdown", outside, true);
    window.addEventListener("keydown", keyboard, true);
    window.addEventListener("resize", close);
    return () => {
      window.removeEventListener("pointerdown", outside, true);
      window.removeEventListener("keydown", keyboard, true);
      window.removeEventListener("resize", close);
    };
  }, [open, align]);
  return (
    <>
      <button
        aria-label={label}
        aria-description={description}
        title={label}
        ref={anchor}
        aria-expanded={open}
        className={className}
        onClick={(e) => {
          e.stopPropagation();
          setOpen(!open);
        }}
      >
        {trigger}
      </button>
      {open &&
        createPortal(
          <fieldset ref={box} className={`popup ${popupClassName}`} aria-label={label}>
            {children(() => setOpen(false))}
          </fieldset>,
          anchor.current?.closest("dialog") ?? document.body,
        )}
    </>
  );
}
export function Choice({
  active,
  children,
  onClick,
}: {
  active: boolean;
  children: ReactNode;
  onClick: () => void;
}) {
  return (
    <button aria-pressed={active} onClick={onClick}>
      {children}
      {active && <Check className="push" size={15} />}
    </button>
  );
}
export function Modal({
  title,
  label,
  actions,
  close,
  children,
  kind = "",
  footer,
}: {
  title: ReactNode;
  label?: string;
  actions?: ReactNode;
  close: () => void;
  children: ReactNode;
  kind?: string;
  footer?: ReactNode;
}) {
  const ref = useRef<HTMLDialogElement>(null);
  useEffect(() => {
    const dialog = ref.current;
    dialog?.showModal();
    dialog?.querySelector<HTMLElement>("[data-focus]")?.focus();
    return () => dialog?.close();
  }, []);
  return (
    <dialog
      ref={ref}
      aria-label={label}
      className={kind}
      onCancel={(e) => {
        e.preventDefault();
        close();
      }}
      onPointerDown={(e) => {
        if (e.target === ref.current) close();
      }}
    >
      <div className="modal-inner">
        <header>
          <h2>{title}</h2>
          {actions}
          <button aria-label="Close" className="icon" onClick={close}>
            <X />
          </button>
        </header>
        <div className="modal-body">{children}</div>
        {footer && <footer>{footer}</footer>}
      </div>
    </dialog>
  );
}
export function Empty({ title, children }: { title: string; children?: ReactNode }) {
  return (
    <div className="empty">
      <h3>{title}</h3>
      {children}
    </div>
  );
}
