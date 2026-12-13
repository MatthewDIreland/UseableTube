/* YT Triage — visibility tracking
 *
 * Tracks which videos the user actually SAW (on screen for a few seconds) versus
 * merely had rendered.  Used to build a "since you last looked" window.
 *
 * Why IntersectionObserver and not scroll math: the root is its own scroller, and
 * cards are removed/added constantly.  IntersectionObserver handles both without
 * measuring anything by hand.
 *
 * What counts as "seen":
 *   - card is >=60% visible for >=3 continuous seconds
 *   - the page is focused (not a background tab)
 *
 * What is recorded: video id + timestamp, plus the moment of the last visit.
 * This is local-only and never sent anywhere.
 */

(() => {
  "use strict";

  const SEEN_KEY = "ytt_seen_v1";
  const LAST_LOOK_KEY = "ytt_last_look";
  const VISIBLE_MS = 3000;
  const RATIO = 0.6;

  /** id -> timer handle */
  const timers = new Map();
  /** ids seen in this session, to avoid re-timing */
  const done = new Set();

  let observer = null;

  function recordSeen(id) {
    chrome.storage.local.get([SEEN_KEY], (res) => {
      const seen = res[SEEN_KEY] || {};
      seen[id] = Date.now();
      // keep the map from growing without bound
      const keys = Object.keys(seen);
      if (keys.length > 20000) {
        const sorted = keys.sort((a, b) => seen[a] - seen[b]);
        for (const k of sorted.slice(0, keys.length - 20000)) delete seen[k];
      }
      chrome.storage.local.set({ [SEEN_KEY]: seen });
    });
  }

  function start() {
    if (observer) return;

    observer = new IntersectionObserver(
      (entries) => {
        for (const entry of entries) {
          const el = entry.target;
          const id = el.dataset.id;
          if (!id) continue;

          if (entry.isIntersecting && entry.intersectionRatio >= RATIO) {
            if (done.has(id)) continue;
            if (timers.has(id)) continue;
            if (document.visibilityState !== "visible") continue;

            const t = setTimeout(() => {
              timers.delete(id);
              if (!document.body.contains(el)) return; // was removed before timer fired
              done.add(id);
              recordSeen(id);
            }, VISIBLE_MS);
            timers.set(id, t);
          } else {
            const t = timers.get(id);
            if (t) {
              clearTimeout(t);
              timers.delete(id);
            }
          }
        }
      },
      { threshold: [0, RATIO, 1.0] },
    );
  }

  function observe(el) {
    if (!observer) start();
    observer.observe(el);
  }

  function unobserve(el) {
    if (!observer) return;
    const id = el.dataset.id;
    if (id) {
      const t = timers.get(id);
      if (t) {
        clearTimeout(t);
        timers.delete(id);
      }
    }
    observer.unobserve(el);
  }

  /** Called when the user leaves the page / closes the tab, to mark "last looked". */
  function markLastLook() {
    chrome.storage.local.set({ [LAST_LOOK_KEY]: Date.now() });
  }

  /** The most recent moment the user was actually looking at this feed. */
  async function getLastLook() {
    const x = await new Promise((r) => chrome.storage.local.get([LAST_LOOK_KEY], r));
    return x[LAST_LOOK_KEY] || 0;
  }

  async function getSeenMap() {
    const x = await new Promise((r) => chrome.storage.local.get([SEEN_KEY], r));
    return x[SEEN_KEY] || {};
  }

  /** Videos shown since a timestamp, newest first. */
  async function seenSince(ts) {
    const seen = await getSeenMap();
    return Object.entries(seen)
      .filter(([, t]) => t > ts)
      .sort((a, b) => b[1] - a[1])
      .map(([id]) => id);
  }

  /** Record "last look" whenever the feed goes out of view. */
  function installLastLook() {
    const save = () => {
      if (document.visibilityState === "hidden") markLastLook();
    };
    document.addEventListener("visibilitychange", save);
    window.addEventListener("pagehide", markLastLook);
    window.addEventListener("beforeunload", markLastLook);
  }

  window.__yttSeen = {
    observe,
    unobserve,
    start,
    markLastLook,
    getLastLook,
    getSeenMap,
    seenSince,
    installLastLook,
    SEEN_KEY,
    LAST_LOOK_KEY,
  };
})();
