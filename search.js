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

  // YouTube's "Upload date" filter for search.  Verified against the live API:
  // returns uploads from the last few hours instead of multi-year-old popular
  // videos.  (The older CAI= value is accepted but changes nothing.)
  const SORT_NEWEST = "EgIIAg%3D%3D";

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
      for (const k in node) if (k !== "videoRenderer") visit(node[k]);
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
    if (sort === "newest") body.params = SORT_NEWEST;

    const res = await fetch(ENDPOINT, {
      method: "POST",
      credentials: "include",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    });
    if (!res.ok) throw new Error(`search HTTP ${res.status}`);
    return parseResults(await res.json());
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
        '<div class="ytt-libloading">' +
        (error ? "search failed: " + error : "no results for that search") +
        "</div>";
      return [];
    }

    // one card per result: tap left to play, middle-click to save
    const wrap = document.createElement("div");
    wrap.className = "ytt-searchresults";

    const head = document.createElement("div");
    head.className = "ytt-searchhead";
    head.innerHTML =
      `<span>${results.length} results</span>` +
      `<span class="ytt-searchenote">newest first</span>`;
    wrap.appendChild(head);

    const list = document.createElement("div");
    list.className = "ytt-searchlist";
    wrap.appendChild(list);

    for (const r of results) {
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

    container.innerHTML = "";
    container.appendChild(wrap);
    return results;
  }
})();
