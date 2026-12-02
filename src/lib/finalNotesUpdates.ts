// Signals contain no grades. Polling detects other devices without direct table
// permissions or depending on an unverified Realtime publication.
export function notifyFinalNotesChanged(userId: string) {
  window.dispatchEvent(new CustomEvent("notasUpdated", { detail: { userId } }));
  if (typeof BroadcastChannel !== "undefined") {
    const channel = new BroadcastChannel(`siga-notes:${userId}`);
    channel.postMessage("changed");
    channel.close();
  }
}

export function watchFinalNotes(userId: string, refresh: () => void) {
  const tick = () => { if (document.visibilityState !== "hidden") refresh(); };
  const local = (event: Event) => {
    if ((event as CustomEvent).detail?.userId === userId) tick();
  };
  const channel = typeof BroadcastChannel === "undefined" ? null : new BroadcastChannel(`siga-notes:${userId}`);
  if (channel) channel.onmessage = tick;
  window.addEventListener("notasUpdated", local);
  window.addEventListener("focus", tick);
  window.addEventListener("online", tick);
  document.addEventListener("visibilitychange", tick);
  const timer = window.setInterval(tick, 15000);
  return () => {
    window.clearInterval(timer);
    window.removeEventListener("notasUpdated", local);
    window.removeEventListener("focus", tick);
    window.removeEventListener("online", tick);
    document.removeEventListener("visibilitychange", tick);
    channel?.close();
  };
}
