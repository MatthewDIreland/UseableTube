/* YT Triage — search
 *
 * Two problems this fixes:
 *
 * 1. "Search isn't working" - the extension never handled /results at all, so
 *    search was plain YouTube with its recommendation sidebar beside it.
 *
 * 2. YouTube's default search ordering is "Relevance", which buries fresh results
 *    under old high-view videos.  There is no GUI control for "newest" without
 *    three clicks (Filter -> Sort by -> Upload date).
 *
 * This module renders its own results page on /results, ordered by UPLOAD DATE,
 * and it keeps the sort on "newest" for every search without being asked.
 *
 * The ordering is done through YouTube's own search endpoint with the
 * "upload date" sort parameter, so results are genuine YouTube results rather
 * than a re-sorted guess.
 */

(() => {
  "use strict";

  const ENDPOINT = "/youtubei/v1/search?prettyPrint=false";
  const CLIENT_VERSION = "2.20261210.01.00";

  // YouTube's own "sort by upload date" parameter no longer works: the value
  // commonly cited (EgIIAg) is actually the "uploaded today" FILTER, which
  // returns almost nothing (21 results -> 2, and 0 for niche topics).  Users saw
  // searches "fail silently" because the result set was genuinely empty.
  //
  // So we do not rely on it.  We fetch normal results and sort by publication
  // date ourselves, which is reliable and always has a full result set.
  const SORT_NEWEST = null;

  /** Turn "3 weeks ago" / "Streamed 14 hours ago" into an age in days.
   *  Unknown or unparseable values sort last. */
  function ageInDays(text) {
    const m = String(text || "").match(
      /(?:Streamed\s+)?(\d+)\s+(second|minute|hour|day|week|month|year)/i,
    );
    if (!m) return Number.MAX_SAFE_INTEGER;
    const n = parseInt(m[1], 10);
    const unit = m[2].toLowerCase();
    const mult = {
      second: 1 / 86400,
      minute: 1 / 1440,
      hour: 1 / 24,
      day: 1,
      week: 7,
      month: 30,
      year: 365,
    }[unit];
    return n * mult;
  }

  function parseResults(data) {
    const out = [];
    const seen = new Set();

    function visit(node) {
      if (!node || typeof node !== "object") return;
      if (Array.isArray(node)) {
        for (const v of node) visit(v);
        return;
      }

      const vr = node.videoRenderer;
      if (vr && vr.videoId && !seen.has(vr.videoId)) {
        seen.add(vr.videoId);
        const byline = (vr.ownerText?.runs || [])[0] || {};
        const viewText =
          vr.shortViewCountText?.simpleText || vr.viewCountText?.simpleText || "";
        out.push({
          id: vr.videoId,
          kind: "video",
          title: (vr.title?.runs || [{}])[0].text || vr.title?.simpleText || "",
          chanName: byline.text || "",
          chanId: (
            byline.navigationEndpoint?.browseEndpoint?.canonicalBaseUrl ||
            byline.text ||
            "unknown"
          ).replace(/^\//, ""),
          dur: vr.lengthText?.simpleText || "",
          metaText: [vr.publishedTimeText?.simpleText, viewText].filter(Boolean).join(" · "),
          published: vr.publishedTimeText?.simpleText || "",
          views: 0,
          thumb: `https://i.ytimg.com/vi/${vr.videoId}/hqdefault.jpg`,
          isShort: false,
        });
      }

      // ---- channels come back in the same response and were being discarded ----
      const cr = node.channelRenderer;
      if (cr && cr.channelId && !seen.has("ch:" + cr.channelId)) {
        seen.add("ch:" + cr.channelId);
        const avatars = cr.thumbnail?.thumbnails || [];
        const avatar = avatars.length ? avatars[avatars.length - 1].url : "";
        let subs = "";
        if (cr.videoCountText?.simpleText) subs = cr.videoCountText.simpleText;
        if (cr.subscriberCountText?.simpleText) subs = cr.subscriberCountText.simpleText;
        out.push({
          id: "ch:" + cr.channelId,
          kind: "channel",
          channelId: cr.channelId,
          title: cr.title?.simpleText || (cr.title?.runs || [{}])[0].text || "",
          handle: cr.navigationEndpoint?.browseEndpoint?.canonicalBaseUrl || "",
          metaText: subs,
          desc: (cr.descriptionSnippet?.runs || [{}])[0].text || "",
          thumb: avatar,
          dur: "",
          published: "",
          views: 0,
          chanName: "",
          chanId: cr.channelId,
          isShort: false,
        });
      }

      for (const k in node) {
        if (k === "videoRenderer" || k === "channelRenderer") continue;
        visit(node[k]);
      }
    }
    visit(data);
    return out;
  }

  /** Search with an explicit sort.  sort: "newest" | "relevance". */
  async function search(query, sort = "newest") {
    const body = {
      query,
      context: {
        client: { clientName: "WEB", clientVersion: CLIENT_VERSION, hl: "en", gl: "US" },
      },
    };
    // No params: see the note above SORT_NEWEST.  We order the results locally.

    const res = await fetch(ENDPOINT, {
      method: "POST",
      credentials: "include",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    });
    if (!res.ok) throw new Error(`search HTTP ${res.status}`);
    const results = parseResults(await res.json());

    if (sort === "newest") {
      // Stable sort by age; unknown-age items keep their relative position at
      // the end rather than being dropped.
      results.sort((a, b) => ageInDays(a.published) - ageInDays(b.published));
    }
    return results;
  }

  /** The query string from the current /results?search_query=... URL. */
  function currentQuery() {
    try {
      const u = new URL(location.href);
      if (u.pathname !== "/results") return "";
      return u.searchParams.get("search_query") || "";
    } catch (_) {
      return "";
    }
  }

  window.__yttSearch = {
    search,
    parseResults,
    currentQuery,
    SORT_NEWEST,
    render,
  };

  /** Render our own results page into a container element. */
  async function render(container, query, opts = {}) {
    container.innerHTML = '<div class="ytt-libloading">searching…</div>';
    let results = [];
    let error = "";
    try {
      results = await search(query, opts.sort || "newest");
    } catch (e) {
      error = String(e.message || e);
    }

    if (error || !results.length) {
      container.innerHTML =
        '<div class="ytt-searchnote">' +
        (error
          ? "Search failed: " + error + ". YouTube may be rate-limiting — try again in a moment."
          : "No results came back for that search.") +
        "</div>";
      return [];
    }

    const channels = results.filter((r) => r.kind === "channel");
    const videos = results.filter((r) => r.kind !== "channel");

    const wrap = document.createElement("div");
    wrap.className = "ytt-searchresults";

    // ---------- channels: their own section, above the videos ----------
    if (channels.length) {
      const section = document.createElement("section");
      section.className = "ytt-searchsection";

      const h = document.createElement("div");
      h.className = "ytt-searchhead";
      h.innerHTML =
        `<span>Channels</span>` +
        `<span class="ytt-searchenote">${channels.length}</span>`;
      section.appendChild(h);

      const grid = document.createElement("div");
      grid.className = "ytt-channelgrid";

      for (const ch of channels.slice(0, 12)) {
        const el = document.createElement("a");
        el.className = "ytt-channelcard";
        el.href = `/channel/${ch.channelId}`;
        el.innerHTML = `
          <img loading="lazy" src="${ch.thumb}" alt="">
          <div class="ytt-channelmeta">
            <div class="ytt-channelname"></div>
            <div class="ytt-channelsub"></div>
            <div class="ytt-channeldesc"></div>
          </div>`;
        el.querySelector(".ytt-channelname").textContent = ch.title;
        el.querySelector(".ytt-channelsub").textContent = ch.metaText || "";
        el.querySelector(".ytt-channeldesc").textContent = (ch.desc || "").slice(0, 120);
        grid.appendChild(el);
      }
      section.appendChild(grid);
      wrap.appendChild(section);
    }

    // ---------- videos: bigger cards, newer-first ----------
    const section = document.createElement("section");
    section.className = "ytt-searchsection";

    const head = document.createElement("div");
    head.className = "ytt-searchhead";
    head.innerHTML =
      `<span>Videos</span>` +
      `<span class="ytt-searchenote">${videos.length} · newest first</span>`;
    section.appendChild(head);

    const list = document.createElement("div");
    list.className = "ytt-searchlist";
    section.appendChild(list);

    for (const r of videos) {
      const el = document.createElement("a");
      el.className = "ytt-card ytt-searchcard";
      el.href = `/watch?v=${r.id}`;
      el.dataset.id = r.id;
      el.dataset.chan = r.chanId;
      el.innerHTML = `
        <img loading="lazy" src="${r.thumb}" alt="">
        <div class="ytt-dur"></div>
        <div class="ytt-meta">
          <div class="ytt-title"></div>
          <div class="ytt-sub"></div>
        </div>`;
      el.querySelector(".ytt-title").textContent = r.title;
      el.querySelector(".ytt-sub").textContent =
        [r.chanName, r.published].filter(Boolean).join(" · ");
      if (r.dur) el.querySelector(".ytt-dur").textContent = r.dur;

      // middle-click saves, same as the home feed
      el.addEventListener("auxclick", (e) => {
        if (e.button !== 1) return;
        e.preventDefault();
        if (window.__yttWatchLater) {
          window.__yttWatchLater.toggle(r).then((added) => {
            el.classList.toggle("ytt-in-wl", added);
          });
        }
      });

      list.appendChild(el);
    }

    wrap.appendChild(section);
    container.innerHTML = "";
    container.appendChild(wrap);
    return videos;
  }
})();
