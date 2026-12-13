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

  /** Channel-only search.
   *
   *  A separate function because "find me the channel called X" is a different
   *  question from "find videos about X".  Returns only channel results, most
   *  likely match first. */
  async function searchChannels(query) {
    const results = await search(query, null);
    const norm = (s) =>
      String(s || "")
        .toLowerCase()
        .replace(/^@/, "")
        .replace(/[^a-z0-9]+/g, "")
        .replace(/(official|channel|tv|hq|hd|music|vevo)$/g, "");
    const wanted = norm(query);
    const score = (ch) => {
      const n = norm(ch.title);
      if (!n) return 0;
      if (n === wanted) return 3;
      if (wanted.includes(n) || n.includes(wanted)) return 2;
      return 1;
    };
    return results
      .filter((r) => r.kind === "channel")
      .sort((a, b) => score(b) - score(a));
  }

  window.__yttSearch = {
    search,
    searchChannels,
    parseResults,
    currentQuery,
    SORT_NEWEST,
    ageInDays,
    render,
  };

  /** Render the search page: channels row and videos row, both always shown,
   *  each with its own "load more". */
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
    /** Keep only videos whose title contains the search words.
     *
     *  YouTube treats a query that matches a channel name as a channel lookup
     *  and floods results with that channel's recent uploads, whose titles are
     *  topically related but do not repeat the query.  "longevity science news"
     *  returned 13 of 18 results from one channel, mostly titled things like
     *  "Arthritis Cure BREAKTHROUGH".
     *
     *  A title must contain at least ONE substantial query word.  That is
     *  deliberately lenient: requiring all of them would remove good results
     *  that phrase things differently, whereas requiring one removes the
     *  off-topic flood.  Very short/stop words are ignored. */
    const STOP = new Set(
      ("a an the and or of to in on for with from by at as is are was were be been " +
        "this that these those it its i you he she they my your his her our " +
        "what why how when where who which do does did not no yes all any some more " +
        "most can could would should will shall may might must just very really only " +
        "also than then there here if so because about into over under out up down " +
        "off again once vs versus ft feat official video videos new news").split(/\s+/),
    );

    function queryWords(q) {
      return String(q || "")
        .toLowerCase()
        .replace(/[^a-z0-9\s]/g, " ")
        .split(/\s+/)
        .filter((w) => w.length > 2 && !STOP.has(w));
    }

    const words = queryWords(query);
    const titleMatches = (title) => {
      if (!words.length) return true; // nothing to match on: keep everything
      const t = String(title || "").toLowerCase();
      return words.some((w) => t.includes(w));
    };

    const allVideos = results.filter((r) => r.kind !== "channel");
    let videos = allVideos.filter((r) => titleMatches(r.title));

    // If that was too aggressive and left almost nothing, fall back to the
    // unfiltered set rather than showing an empty videos row.
    const filteredOut = allVideos.length - videos.length;
    if (videos.length < 3 && filteredOut > 0) {
      videos = allVideos;
    }

    const wrap = document.createElement("div");
    wrap.className = "ytt-searchresults";

    // ---------------- channels ----------------
    const chSection = document.createElement("section");
    chSection.className = "ytt-searchsection";

    const chHead = document.createElement("div");
    chHead.className = "ytt-searchhead";
    chHead.innerHTML =
      `<span>Channels</span>` +
      `<span class="ytt-searchenote" data-count="${channels.length}">${channels.length}</span>`;
    chSection.appendChild(chHead);

    const chGrid = document.createElement("div");
    chGrid.className = "ytt-channelgrid";
    chSection.appendChild(chGrid);

    if (!channels.length) {
      const note = document.createElement("div");
      note.className = "ytt-searchnote";
      note.textContent = "No channels matched — only videos.";
      note.style.display = "none"; // hide an empty row rather than shout about it
      chSection.appendChild(note);
    }

    const channelCard = (ch, i) => {
      const el = document.createElement("a");
      el.className = "ytt-channelcard";
      el.href = `/channel/${ch.channelId}`;
      el.style.setProperty("--idx", String(i));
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
      return el;
    };

    const CH_PAGE = 8;
    let chShown = 0;
    const addChannels = (n) => {
      for (let i = 0; i < n && chShown < channels.length; i++, chShown++) {
        chGrid.appendChild(channelCard(channels[chShown], chShown));
      }
      const note = chSection.querySelector(".ytt-searchnote");
      if (note) note.style.display = chShown ? "none" : "block";
    };
    addChannels(CH_PAGE);

    const chMore = document.createElement("button");
    chMore.className = "ytt-loadmore";
    chMore.textContent = "load more channels";
    chMore.onclick = () => addChannels(CH_PAGE);
    if (channels.length > CH_PAGE) chSection.appendChild(chMore);

    wrap.appendChild(chSection);

    // ---------------- videos ----------------
    const vSection = document.createElement("section");
    vSection.className = "ytt-searchsection";

    const vHead = document.createElement("div");
    vHead.className = "ytt-searchhead";
    // Say plainly when results were filtered, so missing items do not look like
    // a fault.  Also flag when the filter was too strict and everything is shown.
    const noteText =
      filteredOut > 0 && videos === allVideos
        ? `${videos.length} · newest first · showing all (few title matches)`
        : filteredOut > 0
          ? `${videos.length} · newest first · ${filteredOut} hidden, no match in title`
          : `${videos.length} · newest first`;
    vHead.innerHTML =
      `<span>Videos</span>` + `<span class="ytt-searchenote">${noteText}</span>`;
    vSection.appendChild(vHead);

    const vGrid = document.createElement("div");
    vGrid.className = "ytt-searchlist";
    vSection.appendChild(vGrid);

    const videoCard = (r) => {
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
      return el;
    };

    const V_PAGE = 12;
    let vShown = 0;
    const addVideos = (n) => {
      for (let i = 0; i < n && vShown < videos.length; i++, vShown++) {
        vGrid.appendChild(videoCard(videos[vShown]));
      }
    };
    addVideos(V_PAGE);

    const vMore = document.createElement("button");
    vMore.className = "ytt-loadmore";
    vMore.textContent = "load more videos";
    vMore.onclick = () => addVideos(V_PAGE);
    if (videos.length > V_PAGE) vSection.appendChild(vMore);

    wrap.appendChild(vSection);

    container.innerHTML = "";
    container.appendChild(wrap);
    return videos;
  }
})();
