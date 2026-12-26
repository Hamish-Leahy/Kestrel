import {
  ArrowLeft,
  Bell,
  BellRing,
  Check,
  CheckCheck,
  CircleAlert,
  ClipboardCheck,
  GitMerge,
  MessageCircleQuestion,
  Settings2,
  X,
} from "lucide-react";
import { useCallback, useEffect, useRef, useState } from "react";
import type { ReviewAlert, State } from "../shared/model";
import { alertPath, canNotify, desktopEnabled, requestDesktop, showDesktop } from "./desktop";
import { api, errorText, Popup, prettyDate, timestamp } from "./ui";
import "./notifications.css";

// Existing databases store the full sentence, including the issue key and reviewer.
function describe({ key, message }: ReviewAlert, name: string) {
  const suffix = `, ${key} is ready for review`;
  if (message.endsWith(suffix)) {
    const reviewer = message.slice(0, -suffix.length);
    return {
      icon: ClipboardCheck,
      tone: "review",
      heading: "Ready for review",
      note: reviewer !== name ? `For ${reviewer}` : "",
    };
  }
  const prefix = `${key} · `;
  const text = message.startsWith(prefix) ? message.slice(prefix.length) : message;
  const merged = text.match(/^(PR #\d+ merged into main)\. Moved to Done\.$/);
  if (merged) return { icon: GitMerge, tone: "merged", heading: merged[1] };
  if (text === "T3 · Waiting for input")
    return { icon: MessageCircleQuestion, tone: "input", heading: "T3 needs your input" };
  if (text.startsWith("T3 · ")) return { icon: CircleAlert, tone: "warning", heading: text };
  return { icon: CircleAlert, tone: "warning", heading: "Needs attention", note: text };
}

function age(time: string, now: number) {
  const minutes = Math.floor((now - Date.parse(time)) / 60000);
  if (minutes < 1) return "Now";
  if (minutes < 60) return `${minutes}m`;
  if (minutes < 1440) return `${Math.floor(minutes / 60)}h`;
  if (minutes < 10080) return `${Math.floor(minutes / 1440)}d`;
  return prettyDate(time);
}

function AlertContent({
  alert,
  data,
  now,
  more = 0,
}: {
  alert: ReviewAlert;
  data: State;
  now?: number;
  more?: number;
}) {
  const { icon: Icon, tone, heading, note } = describe(alert, data.name);
  const workspace = data.spaces.find((space) => space.id === alert.workspace)?.name;
  return (
    <>
      <span className={`alert-symbol ${tone}`}>
        <Icon size={17} />
      </span>
      <span className="alert-copy">
        <span className="alert-heading">
          <strong>{heading}</strong>
          {now && (
            <time dateTime={alert.time} title={timestamp(alert.time)}>
              {age(alert.time, now)}
            </time>
          )}
        </span>
        <span className="alert-title" title={alert.title}>
          {alert.title}
        </span>
        {note && (
          <span className="alert-note" title={note}>
            {note}
          </span>
        )}
        <span className="alert-meta">
          {alert.key}
          <span className="truncate">{workspace}</span>
          {more > 0 && <b>+{more} more</b>}
        </span>
      </span>
    </>
  );
}

function AlertList({
  data,
  refresh,
  close,
  settings,
}: {
  data: State;
  refresh: () => Promise<void>;
  close: () => void;
  settings: () => void;
}) {
  const [now, setNow] = useState(Date.now);
  const [error, setError] = useState("");
  const [saving, setSaving] = useState(false);
  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), 30000);
    return () => clearInterval(timer);
  }, []);
  async function mark(change: { id: number; seen: boolean } | { ids: number[] }) {
    setSaving(true);
    setError("");
    try {
      await api(data.workspace, "read-alert", change);
      await refresh();
    } catch (e) {
      setError(`Couldn't update notifications. ${errorText(e)}`);
    } finally {
      setSaving(false);
    }
  }
  function row(alert: ReviewAlert, unread: boolean) {
    const action = unread ? "Mark as read" : "Mark as unread";
    return (
      <li key={alert.id} className={`alert-row${unread ? " unread" : ""}`}>
        <button
          className="alert-open"
          onClick={() => {
            close();
            location.hash = alertPath(alert);
          }}
        >
          <AlertContent alert={alert} data={data} now={now} />
        </button>
        <button
          className="alert-toggle"
          title={action}
          aria-label={`${action} · ${alert.key}`}
          disabled={saving}
          onClick={() => mark({ id: alert.id, seen: unread })}
        >
          <span />
          {unread && <Check size={15} />}
        </button>
      </li>
    );
  }
  return (
    <>
      <div className="alerts-header">
        <h2>Notifications</h2>
        {data.alerts.length > 0 && (
          <button
            className="alerts-read"
            disabled={saving}
            onClick={() => mark({ ids: data.alerts.map((a) => a.id) })}
          >
            <CheckCheck size={15} /> Mark all read
          </button>
        )}
        <button
          className="icon"
          aria-label="Notification settings"
          title="Notification settings"
          onClick={settings}
        >
          <Settings2 />
        </button>
      </div>
      {error && <p role="alert">{error}</p>}
      <div className="alerts-list">
        {data.alerts.length > 0 && <ul aria-label="Unread">{data.alerts.map((a) => row(a, true))}</ul>}
        {data.recentAlerts.length > 0 ? (
          <>
            <h3>Recently read</h3>
            <ul aria-label="Recently read">{data.recentAlerts.map((a) => row(a, false))}</ul>
          </>
        ) : (
          data.alerts.length === 0 && (
            <div className="alerts-empty">
              <BellRing size={22} />
              <strong>You're all caught up</strong>
              <span>Review requests, T3 updates and merges will appear here.</span>
            </div>
          )
        )}
      </div>
    </>
  );
}

function AlertSettings({ back }: { back: () => void }) {
  const [banners, setBanners] = useState(localStorage.getItem("alertBanners") !== "0");
  const [desktop, setDesktop] = useState(desktopEnabled);
  const [error, setError] = useState("");
  const [asking, setAsking] = useState(false);
  async function toggleDesktop() {
    setAsking(true);
    setError("");
    try {
      if (!desktop && !(await requestDesktop())) {
        setError("Allow notifications for Kestrel in your system or browser settings, then try again.");
        return;
      }
      localStorage.setItem("desktopAlerts", desktop ? "0" : "1");
      setDesktop(!desktop);
    } catch {
      setError("Desktop notifications are unavailable. Check notification permissions and try again.");
    } finally {
      setAsking(false);
    }
  }
  return (
    <>
      <div className="alerts-header">
        <button className="icon" aria-label="Back to notifications" onClick={back}>
          <ArrowLeft />
        </button>
        <h2>Notification settings</h2>
      </div>
      <div className="alerts-settings">
        <label>
          <span>
            In-app banners<small>Show a brief preview when new updates arrive.</small>
          </span>
          <input
            type="checkbox"
            checked={banners}
            onChange={() => {
              localStorage.setItem("alertBanners", banners ? "0" : "1");
              setBanners(!banners);
            }}
          />
        </label>
        {canNotify && (
          <label>
            <span>
              Desktop notifications
              <small>Show issue titles when Kestrel is open in the background.</small>
            </span>
            <input type="checkbox" checked={desktop} disabled={asking} onChange={toggleDesktop} />
          </label>
        )}
        {error && <p role="alert">{error}</p>}
      </div>
    </>
  );
}

function Inbox({
  data,
  refresh,
  close,
  dismiss,
}: {
  data: State;
  refresh: () => Promise<void>;
  close: () => void;
  dismiss: () => void;
}) {
  const [settings, setSettings] = useState(false);
  useEffect(dismiss, [dismiss]);
  return settings ? (
    <AlertSettings back={() => setSettings(false)} />
  ) : (
    <AlertList data={data} refresh={refresh} close={close} settings={() => setSettings(true)} />
  );
}

function Banner({
  alert,
  data,
  more,
  dismiss,
}: {
  alert: ReviewAlert;
  data: State;
  more: number;
  dismiss: () => void;
}) {
  const [hover, setHover] = useState(false);
  const [focus, setFocus] = useState(false);
  useEffect(() => {
    if (hover || focus) return;
    const timer = setTimeout(dismiss, 7000);
    return () => clearTimeout(timer);
  }, [hover, focus, dismiss]);
  return (
    <div
      className="alert-banner"
      role="status"
      onMouseEnter={() => setHover(true)}
      onMouseLeave={() => setHover(false)}
      onFocus={() => setFocus(true)}
      onBlur={() => setFocus(false)}
    >
      <button
        className="alert-open"
        onClick={() => {
          dismiss();
          location.hash = alertPath(alert);
        }}
      >
        <AlertContent alert={alert} data={data} more={more} />
      </button>
      <button className="icon" aria-label="Dismiss notification" onClick={dismiss}>
        <X />
      </button>
    </div>
  );
}

export function Notifications({
  data,
  refresh,
  busy,
}: {
  data: State;
  refresh: () => Promise<void>;
  busy: boolean;
}) {
  const cursor = useRef(data.alertCursor);
  const [batch, setBatch] = useState<number[]>([]);
  const dismiss = useCallback(() => setBatch([]), []);
  const [visible, setVisible] = useState(!document.hidden);
  useEffect(() => {
    const change = () => setVisible(!document.hidden);
    document.addEventListener("visibilitychange", change);
    return () => document.removeEventListener("visibilitychange", change);
  }, []);
  useEffect(() => {
    const incoming = data.alerts.filter((a) => a.id > cursor.current);
    cursor.current = Math.max(cursor.current, data.alertCursor);
    if (!incoming.length || document.querySelector(".alerts-popup")) return;
    const [latest] = incoming;
    const banner = () => {
      if (localStorage.getItem("alertBanners") !== "0")
        setBatch((previous) => [...incoming.map((a) => a.id), ...previous]);
    };
    if (desktopEnabled() && (document.hidden || !document.hasFocus())) {
      void showDesktop(latest, describe(latest, data.name).heading, incoming.length)
        .then((sent) => {
          if (!sent) banner();
        })
        .catch(banner);
    } else banner();
  }, [data]);
  const pending = data.alerts.filter((a) => batch.includes(a.id));
  const count = data.alerts.length;
  return (
    <>
      <Popup
        label="Notifications"
        description={`${count} unread`}
        align="right"
        className="icon notification-bell"
        popupClassName="alerts-popup"
        trigger={
          <>
            <Bell />
            {count > 0 && <span>{count > 99 ? "99+" : count}</span>}
          </>
        }
      >
        {(close) => <Inbox data={data} refresh={refresh} close={close} dismiss={dismiss} />}
      </Popup>
      {visible && !busy && pending.length > 0 && (
        <Banner
          key={pending[0].id}
          alert={pending[0]}
          data={data}
          more={pending.length - 1}
          dismiss={dismiss}
        />
      )}
    </>
  );
}
