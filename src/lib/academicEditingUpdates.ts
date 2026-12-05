// Only invalidation signals, never academic values, credentials or cached records.
const eventName = "siga-academic-edit-v2";
export function notifyAcademicEditing(owner: string) {
  if (typeof window === "undefined") return;
  window.dispatchEvent(new CustomEvent(eventName, { detail: owner }));
  if (typeof BroadcastChannel !== "undefined") {
    const channel = new BroadcastChannel(eventName); channel.postMessage(owner); channel.close();
  }
}
export function watchAcademicEditing(owner: string, refresh: () => void) {
  const local = (event: Event) => { if ((event as CustomEvent).detail === owner) refresh(); };
  const focus = () => refresh();
  window.addEventListener(eventName, local); window.addEventListener("focus", focus);
  const channel = typeof BroadcastChannel !== "undefined" ? new BroadcastChannel(eventName) : null;
  if (channel) channel.onmessage = event => { if (event.data === owner) refresh(); };
  return () => { window.removeEventListener(eventName, local); window.removeEventListener("focus", focus); channel?.close(); };
}
