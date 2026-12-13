/* YT Triage — daily snapshot
 *
 * One fetch per day, cached, served instantly on every later load.
 *
 * Behaviour the owner asked for, exactly:
 *   - If they do not open YouTube for three days, NOTHING is fetched.
 *   - On opening, one fetch happens, at most once per 24h.
 *   - Seen videos are dropped, EXCEPT those still top-ranked in their row in
 *     the new window (they can come back, but only by earning it again).
 *   - "Load more" adds a further page without re-fetching the base snapshot.
 *
 * Shape:
 *   snapshot = {
 *     ts: <ms>,
 *     since: <ms>,          // start of the absence window used for ranking
 *     rows: [ {id, label, cards: [...]} ]
 *   }
 */

(() => {
  "use strict";

  const SNAP_KEY = "ytt_snapshot_v1";
  const DAY_MS = 24 * 3600 * 1000;
  const SEARCH_ENDPOINT = "/youtubei/v1/search?prettyPrint=false";
  const CLIENT_VERSION = "2.20261210.01.00";

  // ------------------------------------------------------------ rows

  /** Row definitions: label + the search topics that feed it.
   *  Deliberately broad categories, not a personalisation model. */
  const ROWS = [
    {
      id: "world",
      label: "World news",
      topics: ["world news", "geopolitics explained", "election results analysis"],
    },
    {
      id: "sci",
      label: "Sci & tech",
      topics: ["new science research", "engineering explained", "technology breakthrough"],
    },
    {
      id: "nature",
      label: "Nature & history",
      topics: ["wildlife documentary", "ancient history discovery", "archaeology find"],
    },
    {
      id: "art",
      label: "Art & music",
      topics: ["art documentary", "music performance", "how it was made craft"],
    },
  ];

  // ------------------------------------------------------------ helpers

  function parseViewCount(s) {
    if (!s) return 0;
    const m = String(s).match(/([\d.,]+)\s*([KMB])?/i);
    if (!m) return 0;
    let n = parseFloat(m[1].replace(/,/g, ""));
    if (!isFinite(n)) return 0;
    const suf = (m[2] || "").toUpperCase();
    if (suf === "K") n *= 1e3;
    else if (suf === "M") n *= 1e6;
    else if (suf === "B") n *= 1e9;
    return Math.round(n);
  }

  const STOP = new Set(
    ("the a an and or but of to in on for with from by at as is are was were be been " +
      "this that these those it its i you he she they we my your his her their our " +
      "what why how when where who which do does did not no yes all any some more most " +
      "can could would should will shall may might must just very really only also than " +
      "then there here if so because about into over under out up down off again once " +
      "vs versus ft feat official video new full part ep episode vol live hd 4k news")
      .split(/\s+/),
  );

  function stemWord(t) {
    if (t.length > 4 && t.endsWith("ies")) return t.slice(0, -3) + "y";
    if (t.length > 4 && t.endsWith("ses")) return t.slice(0, -2);
    if (t.length > 3 && t.endsWith("s") && !t.endsWith("ss")) return t.slice(0, -1);
    return t;
  }

  function contentWords(title) {
    return (title || "")
      .toLowerCase()
      .replace(/['’]/g, "")
      .replace(/[^a-z0-9\s]/g, " ")
      .split(/\s+/)
      .filter((t) => t.length > 2 && !STOP.has(t) && !/^\d+$/.test(t))
      .map(stemWord);
  }

  // ------------------------------------------------------------ search

  function parseSearch(data) {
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
          metaText: viewText,
          views: parseViewCount(viewText),
          published: vr.publishedTimeText?.simpleText || "",
          thumb: `https://i.ytimg.com/vi/${vr.videoId}/hqdefault.jpg`,
          isShort: false,
        });
      }
      for (const k in node) if (k !== "videoRenderer") visit(node[k]);
    }
    visit(data);
    return out;
  }

  async function search(query) {
    const res = await fetch(SEARCH_ENDPOINT, {
      method: "POST",
      credentials: "include",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        query,
        context: {
          client: { clientName: "WEB", clientVersion: CLIENT_VERSION, hl: "en", gl: "US" },
        },
      }),
    });
    if (!res.ok) throw new Error(`search HTTP ${res.status}`);
    return parseSearch(await res.json());
  }

  /** YouTube Data API: most popular chart for the region. 1 quota unit. */
  /** Regions blended for the "popular" column.
   *
   *  YouTube's mostPopular chart is ALWAYS per-country; omitting regionCode just
   *  returns the US chart.  There is no true "worldwide" popularity ranking.
   *  Rather than pretend, we take a few large, diverse markets and interleave
   *  them, so the column shows what is big across several places at once.
   *
   *  Cost: one quota unit per region per build (~6/day).  Free quota is 10,000.
   */
  const POPULAR_REGIONS = ["US", "GB", "IN", "BR", "DE", "JP"];

  async function apiPopular(apiKey, regions = POPULAR_REGIONS, perRegion = 8) {
    if (!apiKey) return [];
    const all = [];
    const seen = new Set();

    for (const regionCode of regions) {
      try {
        const url =
          "https://www.googleapis.com/youtube/v3/videos?" +
          new URLSearchParams({
            part: "snippet,statistics",
            chart: "mostPopular",
            regionCode,
            maxResults: String(perRegion),
            key: apiKey,
          });
        const r = await fetch(url, { credentials: "omit" });
        if (!r.ok) continue;
        const d = await r.json();
        for (const it of d.items || []) {
          if (!it.id || seen.has(it.id)) continue;
          seen.add(it.id);
          all.push({
            id: it.id,
            title: it.snippet?.title || "",
            chanName: it.snippet?.channelTitle || "",
            chanId: it.snippet?.channelId || "unknown",
            dur: "",
            metaText: regionCode,
            views: parseInt(it.statistics?.viewCount || "0", 10) || 0,
            published: it.snippet?.publishedAt || "",
            thumb:
              it.snippet?.thumbnails?.high?.url ||
              `https://i.ytimg.com/vi/${it.id}/hqdefault.jpg`,
            isShort: false,
            region: regionCode,
          });
        }
      } catch (_) {
        /* one region failing must not empty the column */
      }
      await new Promise((res) => setTimeout(res, 150));
    }

    // Interleave so no single country dominates the top of the column: round
    // robin across regions rather than a straight view-count sort, which would
    // always surface whichever country has the largest audience.
    const byRegion = new Map();
    for (const c of all) {
      const r = c.region || "?";
      if (!byRegion.has(r)) byRegion.set(r, []);
      byRegion.get(r).push(c);
    }
    const queues = [...byRegion.values()].map((q) => q.slice());
    const out = [];
    let added = true;
    while (added && out.length < perRegion * regions.length) {
      added = false;
      for (const q of queues) {
        const c = q.shift();
        if (!c) continue;
        added = true;
        out.push(c);
      }
    }
    return out;
  }

  // ------------------------------------------------------------ dedupe

  /** Remove same-concept duplicates within a list, keeping the first (best). */
  function dedupe(cards) {
    const kept = [];
    for (const c of cards) {
      const words = new Set(contentWords(c.title));
      if (!words.size) {
        kept.push(c);
        continue;
      }
      const clash = kept.find((k) => {
        const kw = new Set(contentWords(k.title));
        let shared = 0;
        for (const w of words) if (kw.has(w)) shared++;
        const threshold = Math.min(words.size, kw.size) <= 3 ? 2 : 3;
        if (shared >= threshold) return true;
        if (k.chanId && c.chanId && k.chanId === c.chanId && shared >= 1) return true;
        return false;
      });
      if (!clash) kept.push(c);
    }
    return kept;
  }

  // ------------------------------------------------------------ classification

  /** Keyword sets used to keep a video in the right column.
   *
   *  Without this, a row was filled purely by search text, and YouTube returns
   *  anything loosely matching any word in the query - so a nature documentary
   *  surfaced under "new science research" and appeared in Sci & tech.
   *
   *  A result is accepted for a row if its title+channel matches that row's
   *  keywords and does not match a more specific row's keywords better.
   */
  const ROW_KEYWORDS = {
    world: [
      "war", "election", "geopolit", "sanction", "diplomat", "government",
      "parliament", "president", "minister", "economy", "inflation", "protest",
      "policy", "senate", "congress", "treaty", "border", "military", "nato",
      "conflict", "ceasefire", "referendum", "tariff", "immigration",
    ],
    sci: [
      "science", "research", "engineer", "physics", "quantum", "comput", "software",
      "program", "code", "ai ", "artificial intelligence", "algorithm", "chip",
      "semiconductor", "robot", "tech", "biolog", "genome", "experiment", "study",
      "breakthrough", "data", "math", "chemistry", "neuroscience", "fusion",
      "space", "nasa", "rocket",
    ],
    nature: [
      "wildlife", "animal", "nature", "dinosaur", "fossil", "species", "ecosystem",
      "documentary", "amazon", "ocean", "reef", "forest", "bird", "mammal",
      "insect", "predator", "prehistoric", "ancient", "archaeolog", "history",
      "civilisation", "civilization", "empire", "excavat", "atmospheric",
      "planet", "earth", "climate", "glacier", "volcan", "evolutio",
    ],
    art: [
      "art", "music", "painting", "sculpt", "design", "film", "cinema", "album",
      "guitar", "piano", "song", "concert", "band", "theatre", "theater", "dance",
      "poetry", "novel", "photograph", "calligraph", "craft", "ceramic", "pottery",
      "architect", "fashion", "animation", "illustrat", "strument",
      // performance and creative-craft vocabulary
      "performance", "performer", "busker", "violin", "cellist", "orchestra",
      "choir", "singer", "vocal", "artist", "gallery", "museum", "exhibition",
      "sketch", "drawing", "woodwork", "workshop", "made", "making", "handmade",
    ],
  };

  function rowMatches(def, card) {
    const text = ((card.title || "") + " " + (card.chanName || "")).toLowerCase();
    let hits = 0;
    for (const kw of ROW_KEYWORDS[def.id] || []) {
      if (text.includes(kw)) hits++;
    }
    return hits;
  }

  /** True when this card clearly belongs to a DIFFERENT row more than this one. */
  function belongsElsewhere(def, card) {
    const here = rowMatches(def, card);
    for (const other of Object.keys(ROW_KEYWORDS)) {
      if (other === def.id) continue;
      if (rowMatches({ id: other }, card) > here) return true;
    }
    return false;
  }

  // ------------------------------------------------------------ build


  /** Build a fresh daily snapshot.  Caller guarantees it is at most once/day.
   *
   *  Robustness: a row that fails to collect is retried once, and an empty row
   *  is recorded with a note rather than silently omitted.  If EVERY row comes
   *  back empty this throws, so the caller keeps the previous snapshot instead
   *  of caching a blank page for 24 hours. */
  async function buildSnapshot({ apiKey, since, seenIds = new Set(), onProgress } = {}) {
    const say = (s) => onProgress?.(s);

    const rows = [];

    for (const def of ROWS) {
      say(`collecting ${def.label}…`);
      let pool = [];

      for (let attempt = 0; attempt < 2 && pool.length === 0; attempt++) {
        for (const topic of def.topics) {
          try {
            const results = await search(topic);
            pool.push(...results);
          } catch (_) {
            /* one topic failing must not kill the row */
          }
          await new Promise((r) => setTimeout(r, 420));
        }
        if (!pool.length && attempt === 0) {
          say(`retrying ${def.label}…`);
          await new Promise((r) => setTimeout(r, 1200));
        }
      }

      pool.sort((a, b) => (b.views || 0) - (a.views || 0));

      // Keep only results that actually belong in this column.  A video with no
      // matching keyword at all is dropped too: search relevance alone is what
      // let a nature documentary appear under Sci & tech.
      const relevant = pool.filter((c) => {
        const score = rowMatches(def, c);
        if (score < 1) return false;
        return !belongsElsewhere(def, c);
      });

      // if filtering is too strict for this row, fall back to the unfiltered
      // pool rather than leaving the column empty
      const chosenPool = relevant.length >= 6 ? relevant : pool;
      const fresh = dedupe(chosenPool);
      rows.push({
        id: def.id,
        label: def.label,
        cards: fresh.slice(0, 24),
        note: fresh.length ? "" : "nothing returned — will retry on next rebuild",
      });
    }

    say("reading YouTube's popular chart…");
    const apiCards = await apiPopular(apiKey);

    // ---------- seen filtering, with top-rank escape ----------
    // A seen video is dropped UNLESS it still ranks in the top N of its row,
    // which is the "it can come back if it is still the most popular" rule.
    // Rank is taken AFTER sorting and de-duplicating.
    const TOP_RANK_ESCAPE = 4;

    for (const row of rows) {
      const ranked = dedupe(row.cards).slice(0, 24);
      row.cards = ranked.filter((c, i) => i < TOP_RANK_ESCAPE || !seenIds.has(c.id));
    }

    const popularRow = {
      id: "popular",
      label: "YouTube popular",
      cards: apiCards.filter((c, i) => i < TOP_RANK_ESCAPE || !seenIds.has(c.id)).slice(0, 24),
      note: apiKey ? "" : "needs a YouTube API key",
    };
    rows.push(popularRow);

    // global dedupe across rows so the same video is not in two places
    const claimed = new Set();
    for (const row of rows) {
      row.cards = row.cards.filter((c) => {
        if (claimed.has(c.id)) return false;
        claimed.add(c.id);
        return true;
      });
    }

    // refuse to cache a page that is entirely empty
    const anyCards = rows.some((r) => r.cards.length > 0);
    if (!anyCards) throw new Error("every row returned empty");

    return { ts: Date.now(), since: since || 0, rows };
  }

  // ------------------------------------------------------------ cache

  async function readSnapshot() {
    const x = await new Promise((r) => chrome.storage.local.get({ [SNAP_KEY]: null }, r));
    return x[SNAP_KEY];
  }

  async function writeSnapshot(snap) {
    await new Promise((r) => chrome.storage.local.set({ [SNAP_KEY]: snap }, r));
  }

  function isFresh(snap) {
    return !!(snap && snap.ts && Date.now() - snap.ts < DAY_MS);
  }

  function ageLabel(snap) {
    if (!snap || !snap.ts) return "";
    const mins = Math.round((Date.now() - snap.ts) / 60000);
    if (mins < 2) return "just now";
    if (mins < 60) return `${mins} min ago`;
    return `${Math.round(mins / 60)} h ago`;
  }

  /** "Load more": a further page of one row, without touching the snapshot. */
  async function loadMoreRow(rowId, excludeIds = new Set()) {
    const def = ROWS.find((r) => r.id === rowId);
    if (!def) return [];
    const pool = [];
    for (const topic of def.topics) {
      try {
        const res = await search(topic + " 2026");
        pool.push(...res);
      } catch (_) {}
      await new Promise((r) => setTimeout(r, 420));
    }
    pool.sort((a, b) => (b.views || 0) - (a.views || 0));
    return dedupe(pool).filter((c) => !excludeIds.has(c.id));
  }

  window.__yttSnap = {
    ROWS,
    buildSnapshot,
    readSnapshot,
    writeSnapshot,
    isFresh,
    ageLabel,
    loadMoreRow,
    dedupe,
    contentWords,
    parseViewCount,
    SNAP_KEY,
    DAY_MS,
  };
})();
