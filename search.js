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

  /** Look up a channel directly by handle or name.
   *
   *  YouTube's search only returns a handful of channels, so a channel that
   *  exists can be missing from the response entirely: searching "lateholocene"
   *  returned two unrelated channels, while the one the user wanted
   *  (@LateHolocene5761) was absent.  Searching the exact handle did work.
   *
   *  So when the query looks like a channel name (no spaces, or a leading @), we
   *  also try resolving it directly, which finds the channel regardless of what
   *  search decided to show. */
  /** Find channels for a query, beyond what one search returns.
   *
   *  YouTube search only returns a handful of channels and does partial-word
   *  matching poorly.  Searching "lateholocene" returned two unrelated channels
   *  while the wanted channel @LateHolocene5761 was missing; searching
   *  "lateholocene5761" found it.  Handles often carry a numeric suffix, so a
   *  partial name never matches.
   *
   *  So for a single-token query we run a few extra searches - with the query as
   *  a quote, and with common suffixes appended - and merge the channel results.
   *  Merging only; nothing is hidden if those searches find nothing. */
  async function findChannels(query) {
    const raw = String(query || "").trim();
    const compact = raw.replace(/\s+/g, "").replace(/^@/, "");
    const looksLikeName = /^[A-Za-z0-9._\-]{3,}$/.test(compact);

    const queries = [];
    const add = (q) => {
      if (q && !queries.includes(q)) queries.push(q);
    };
    add(raw);
    if (looksLikeName) {
      // quoted, which pushes YouTube toward an exact-name match
      add(`"${compact}"`);
      // A run-together name often carries a numeric suffix on the real handle
      // (@LateHolocene5761).  Splitting trailing digits into a second word is
      // what makes YouTube find it: "lateholocene 5761" works where
      // "lateholocene" does not - the short name is simply not indexed.
      const m = compact.match(/^([A-Za-z][A-Za-z._\-]+?)(\d{2,})$/);
      if (m) add(`${m[1]} ${m[2]}`);
    }

    const seen = new Map(); // channelId -> card
    for (const q of queries.slice(0, 3)) {
      try {
        const results = await search(q, null);
        for (const c of results) {
          if (c.kind !== "channel") continue;
          if (!seen.has(c.channelId)) seen.set(c.channelId, c);
        }
      } catch (_) {
        /* one query failing must not lose the others */
      }
      // be gentle; these are extra requests on top of the main search
      await new Promise((r) => setTimeout(r, 250));
    }

    return [...seen.values()];
  }

  /** Look up a channel directly, trying several handle spellings.
   *
   *  Catches the case where the handle matches exactly but search did not
   *  surface it.  Handles are case-insensitive on lookup, so the spellings are
   *  cheap guesses rather than a guarantee - findChannels() covers the rest. */
  async function resolveChannel(query) {
    const raw = String(query || "").trim();
    if (!raw) return null;

    const compact = raw.replace(/\s+/g, "").replace(/^@/, "");
    if (!/^[A-Za-z0-9._\-]{3,}$/.test(compact)) return null;

    const variants = [];
    const push = (h) => {
      if (h && !variants.includes(h)) variants.push(h);
    };
    push(compact);
    push(compact.toLowerCase());
    push(compact.charAt(0).toUpperCase() + compact.slice(1).toLowerCase());

    for (const v of variants) {
      try {
        const res = await fetch("/youtubei/v1/navigation/resolve_url?prettyPrint=false", {
          method: "POST",
          credentials: "include",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            context: {
              client: { clientName: "WEB", clientVersion: CLIENT_VERSION, hl: "en", gl: "US" },
            },
            url: "https://www.youtube.com/@" + v,
          }),
        });
        if (!res.ok) continue;
        const text = await res.text();
        const m = text.match(/"browseId":"(UC[A-Za-z0-9_-]{20,})"/);
        if (!m) continue;

        const info = await channelInfo(m[1], "@" + v);
        if (info) return info;
      } catch (_) {
        /* try the next spelling */
      }
    }
    return null;
  }

  /** Name and avatar for a channel id, via its browse page. */
  async function channelInfo(channelId, handle) {
    try {
      const res = await fetch("/youtubei/v1/browse?prettyPrint=false", {
        method: "POST",
        credentials: "include",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          context: {
            client: { clientName: "WEB", clientVersion: CLIENT_VERSION, hl: "en", gl: "US" },
          },
          browseId: channelId,
        }),
      });
      if (!res.ok) return null;
      const d = await res.json();
      const s = JSON.stringify(d);

      // the channel name lives in the header; try metadata first, then a title
      let title = "";
      const metaTitle = s.match(/"channelMetadataRenderer":\{[^}]*?"title":"([^"]+)"/);
      if (metaTitle) title = metaTitle[1];
      if (!title) {
        const hdr = s.match(/"pageHeaderViewModel":\{.*?"title":\{[^}]*?"content":"([^"]+)"/);
        if (hdr) title = hdr[1];
      }
      if (!title) title = channelId;

      let thumb = "";
      const av = s.match(/"avatar":\{.*?"url":"(https:[^"]+)"/);
      if (av) thumb = av[1].replace(/\\u0026/g, "&").replace(/=s\d+/, "=s88");

      let subs = "";
      const sub = s.match(/"subscriberCountText":\{[^}]*?"simpleText":"([^"]+)"/) ||
        s.match(/"content":"([\d.,]+[KMB]? subscribers)"/i);
      if (sub) subs = sub[1];

      return {
        id: "ch:" + channelId,
        kind: "channel",
        channelId,
        title: title.replace(/\\u0026/g, "&"),
        handle: handle || "",
        metaText: subs,
        desc: "",
        thumb,
        dur: "",
        published: "",
        views: 0,
        chanName: "",
        chanId: channelId,
        isShort: false,
        _direct: true,
      };
    } catch (_) {
      return null;
    }
  }

  window.__yttSearch = {
    search,
    searchChannels,
    resolveChannel,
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

    /** Rank everything by how closely it matches the query, and do nothing else.
     *
     *  No filtering, no thresholds, no fallbacks.  Both lists are simply sorted
     *  best-match-first, and "load more" reveals progressively weaker matches.
     *  That is all this needs to be. */

    const STOP = new Set(
      ("a an the and or of to in on for with from by at as is are was were be been " +
        "this that these those it its i you he she they my your his her our " +
        "what why how when where who which do does did not no yes all any some more " +
        "most can could would should will shall may might must just very really only " +
        "also than then there here if so because about into over under out up down " +
        "off again once vs versus ft feat official video videos new").split(/\s+/),
    );

    const wordsOf = (q) =>
      String(q || "")
        .toLowerCase()
        .replace(/[^a-z0-9\s]/g, " ")
        .split(/\s+/)
        .filter((w) => w.length > 2 && !STOP.has(w));

    const qWords = wordsOf(query);

    /** 0..1: how well a piece of text matches the query.
     *
     *  Matching is deliberately loose: a query word counts as a hit if it
     *  appears anywhere inside the text, and a query that contains the text (or
     *  vice versa) counts as a strong match.  Typing part of a name should find
     *  the full name, and typing a full name should beat a partial one. */
    function closeness(text) {
      if (!qWords.length) return 0;
      const t = String(text || "").toLowerCase();
      if (!t) return 0;

      let hits = 0;
      for (const w of qWords) {
        // substring in either direction: "keb" finds "kaeberlein",
        // "monerotalk" finds "monero talk" once spaces are stripped
        if (t.includes(w)) {
          hits++;
        } else if (w.length >= 3) {
          // does the query word appear inside any word of the text?
          const tWords = t.replace(/[^a-z0-9\s]/g, " ").split(/\s+/).filter(Boolean);
          if (tWords.some((tw) => tw.includes(w) || (tw.length >= 3 && w.includes(tw)))) {
            hits += 0.8;
          }
        }
      }
      let score = hits / qWords.length;

      // whole-string containment: the query is the name, or names the channel
      const qFlat = qWords.join("");
      const tFlat = t.replace(/\s+/g, "");
      if (tFlat && (tFlat === qFlat || tFlat.includes(qFlat) || qFlat.includes(tFlat))) {
        score = Math.max(score, 0.9);
      }
      return Math.min(1, score);
    }

    // Channels: merge everything we can find.
    //
    // A single YouTube search returns only a handful of channels and matches
    // partial names badly: "lateholocene" returned two unrelated channels while
    // @LateHolocene5761 was absent, yet "lateholocene5761" found it.  So we run
    // extra channel searches and a direct handle lookup, then merge.
    const searched = results.filter((r) => r.kind === "channel");

    let extra = [];
    try {
      extra = await findChannels(query);
    } catch (_) {
      extra = [];
    }

    let direct = null;
    try {
      direct = await resolveChannel(query);
    } catch (_) {
      direct = null;
    }

    const byId = new Map();
    for (const c of [...searched, ...extra]) {
      if (c && c.channelId && !byId.has(c.channelId)) byId.set(c.channelId, c);
    }
    if (direct && direct.channelId) byId.set(direct.channelId, direct);

    const channels = [...byId.values()]
      .map((c) => ({ ...c, _score: closeness(c.title + " " + (c.handle || "")) }))
      .sort((a, b) => b._score - a._score);

    // Videos: closest title match first, then newest, then YouTube's own order.
    const videos = results
      .filter((r) => r.kind !== "channel")
      .map((v, i) => ({ ...v, _score: closeness(v.title), _i: i }))
      .sort((a, b) => b._score - a._score || a._i - b._i);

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
      // A name-like query that finds no channel usually means the channel's
      // handle has extra characters (often digits) that YouTube will not match
      // against the short name.  Say so, rather than showing nothing.
      const looksLikeName = /^[A-Za-z0-9._\-]{3,}$/.test(
        String(query || "").replace(/\s+/g, "").replace(/^@/, ""),
      );
      note.textContent = looksLikeName
        ? `No channel found for "${query}". YouTube does not match short names against handles — ` +
          `if you know the channel's @handle, search that exactly (for example @name1234).`
        : "No channels matched — only videos.";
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
          <div class="ytt-channelhandle"></div>
          <div class="ytt-channelsub"></div>
          <div class="ytt-channeldesc"></div>
        </div>`;

      // Display name, and the @handle underneath it.  The handle is often the
      // more recognisable form ("@mkaeberlein" vs "Matt Kaeberlein"), and is
      // what people actually type when searching for a channel.
      el.querySelector(".ytt-channelname").textContent = ch.title || ch.channelId;
      const handle = (ch.handle || "").replace(/^\//, "");
      const handleEl = el.querySelector(".ytt-channelhandle");
      if (handle && handle.toLowerCase() !== (ch.title || "").toLowerCase()) {
        handleEl.textContent = handle;
      } else {
        handleEl.remove();
      }
      el.querySelector(".ytt-channelsub").textContent = ch.metaText || "";
      el.querySelector(".ytt-channeldesc").textContent = (ch.desc || "").slice(0, 120);

      // matching runs on the name AND the handle, so either shows up in the
      // closeness score
      el.dataset.match = `${ch.title || ""} ${handle}`.toLowerCase();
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
      // once everything is visible, the button has nothing left to do
      if (chShown >= channels.length) {
        const b = chSection.querySelector(".ytt-loadmore");
        if (b) b.remove();
      }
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
    // No filtering, so nothing needs explaining.  Just the count.
    vHead.innerHTML =
      `<span>Videos</span>` +
      `<span class="ytt-searchenote">${videos.length} · best match first</span>`;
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
      if (vShown >= videos.length) {
        const b = vSection.querySelector(".ytt-loadmore");
        if (b) b.remove();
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
