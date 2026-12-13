/* YousableTube — dislike counts (Return YouTube Dislike API)
 *
 * YouTube removed public dislike counts in November 2021 and dropped the field
 * from its Data API.  The Return YouTube Dislike project keeps a public API that
 * combines archived pre-2021 data with estimates from its own users' votes:
 *
 *     GET https://returnyoutubedislikeapi.com/votes?videoId=<id>
 *     -> { id, likes, dislikes, rating, viewCount, ... }
 *
 * These numbers are ESTIMATES for anything uploaded after 2021 — they are scaled
 * from a sample of RYD users.  Older videos are backed by real archived data.
 * We show them as estimates, not as fact.
 *
 * Privacy: like the RYD extension, this sends only the video ID to their server.
 * Nothing about you is included.
 */

(() => {
  "use strict";

  const API = "https://returnyoutubedislikeapi.com/votes?videoId=";
  const CACHE_KEY = "ytt_dislikes_v1";
  const CACHE_TTL = 6 * 60 * 60 * 1000; // 6h

  // ---- cache ----------------------------------------------------------------

  async function readCache() {
    const x = await new Promise((r) => chrome.storage.local.get({ [CACHE_KEY]: {} }, r));
    return x[CACHE_KEY] || {};
  }

  async function writeCache(c) {
    await new Promise((r) => chrome.storage.local.set({ [CACHE_KEY]: c }, r));
  }

  async function fetchVotes(videoId) {
    const cache = await readCache();
    const hit = cache[videoId];
    if (hit && Date.now() - hit.ts < CACHE_TTL) return hit.data;

    try {
      const res = await fetch(API + encodeURIComponent(videoId), { credentials: "omit" });
      if (!res.ok) return null;
      const d = await res.json();
      // keep the cache from growing without bound
      cache[videoId] = { ts: Date.now(), data: d };
      const keys = Object.keys(cache);
      if (keys.length > 3000) {
        const sorted = keys.sort((a, b) => cache[a].ts - cache[b].ts);
        for (const k of sorted.slice(0, keys.length - 3000)) delete cache[k];
      }
      await writeCache(cache);
      return d;
    } catch (_) {
      return null;
    }
  }

  // ---- formatting -----------------------------------------------------------

  function fmt(n) {
    n = Number(n) || 0;
    if (n >= 1e9) return (n / 1e9).toFixed(1) + "B";
    if (n >= 1e6) return (n / 1e6).toFixed(1) + "M";
    if (n >= 1e3) return (n / 1e3).toFixed(1) + "K";
    return String(n);
  }

  // ---- injection ------------------------------------------------------------

  /** Put the count next to the dislike button on a watch page.
   *
   *  YouTube's like/dislike live in a segmented button.  We add a small label
   *  beside the dislike icon and mark it so we never add it twice. */
  async function decorate(videoId) {
    if (!videoId) return;

    const data = await fetchVotes(videoId);
    if (!data || data.deleted) return;

    const dislikes = Number(data.dislikes) || 0;
    const likes = Number(data.likes) || 0;
    const rating = Number(data.rating) || 0;

    // find the dislike button; YouTube's selectors change, so try several
    const dislikeBtn =
      document.querySelector("dislike-button-view-model button") ||
      document.querySelector("ytd-menu-renderer #segmented-dislike-button button") ||
      document.querySelector('button[aria-label*="dislike" i]') ||
      document.querySelector("#top-level-buttons-computed dislike-button-view-model");

    if (!dislikeBtn) return;

    let label = dislikeBtn.querySelector(".ytt-dislike-count");
    if (!label) {
      label = document.createElement("span");
      label.className = "ytt-dislike-count";
      // make it unmistakably an addition, not part of YouTube's UI
      label.style.cssText =
        "margin-left:6px;font-size:12px;color:#aaa;font-weight:500;" +
        "font-variant-numeric:tabular-nums;pointer-events:none;white-space:nowrap;";
      dislikeBtn.appendChild(label);
    }

    label.textContent = fmt(dislikes);
    // The number is an estimate for anything post-2021; say so on hover.
    label.title =
      `Dislikes: ~${dislikes.toLocaleString()} (estimated)\n` +
      `Likes: ${likes.toLocaleString()}\n` +
      `Ratio: ${(rating * 5).toFixed(2)} / 5\n` +
      `Source: Return YouTube Dislike. Estimates for videos after 2021.`;
  }

  /** The video id from a watch URL. */
  function currentVideoId() {
    try {
      const u = new URL(location.href);
      if (u.pathname !== "/watch") return "";
      return u.searchParams.get("v") || "";
    } catch (_) {
      return "";
    }
  }

  function start() {
    const run = () => {
      if (location.pathname !== "/watch") return;
      decorate(currentVideoId());
    };
    run();
    // YouTube re-renders the action bar when switching videos; retry a few times
    let tries = 0;
    const t = setInterval(() => {
      run();
      if (++tries > 12) clearInterval(t);
    }, 800);
    document.addEventListener("yt-navigate-finish", () => {
      tries = 0;
      run();
    });
  }

  window.__yttDislikes = { fetchVotes, decorate, start, currentVideoId };
})();
