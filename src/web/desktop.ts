import type { ReviewAlert } from "../shared/model";

type NativeAlerts = {
  postMessage: (
    message:
      | { action: "request" }
      | { action: "show"; title: string; body: string; path: string; id: number },
  ) => Promise<boolean>;
};
type NativeFolders = {
  postMessage: (kind: "repository" | "discovery") => Promise<string | null>;
};
const handlers = (
  window as Window & {
    webkit?: {
      messageHandlers?: { kestrelNotifications?: NativeAlerts; kestrelFolder?: NativeFolders };
    };
  }
).webkit?.messageHandlers;
const native = handlers?.kestrelNotifications;
export const folderPicker = handlers?.kestrelFolder;

export const canNotify = !!native || "Notification" in window;
export const desktopEnabled = () => canNotify && localStorage.getItem("desktopAlerts") === "1";

export function requestDesktop() {
  if (native) return native.postMessage({ action: "request" });
  return Notification.requestPermission().then((permission) => permission === "granted");
}

export function alertPath(alert: ReviewAlert) {
  const page = alert.status === "In review" ? "reviews" : "issues";
  return `/${alert.workspace}/${page}/${alert.key}/${alert.id}`;
}

export async function showDesktop(alert: ReviewAlert, heading: string, count: number) {
  const title = `${alert.key} · ${heading}`;
  const body = count > 1 ? `${alert.title} (+${count - 1} more)` : alert.title;
  const path = alertPath(alert);
  if (native) return native.postMessage({ action: "show", title, body, path, id: alert.id });
  if (Notification.permission !== "granted") return false;
  const notification = new Notification(title, { body, tag: `kestrel-${alert.id}`, silent: true });
  notification.onclick = () => {
    window.focus();
    location.hash = path;
    notification.close();
  };
  return true;
}
