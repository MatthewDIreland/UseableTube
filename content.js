/* YT Triage — content script
 *
 * Replaces the YouTube home feed with a dense triage grid.
 *
 * Design notes (see README):
 *  - We do NOT try to make YouTube's own feed better.  We read the feed data it
 *    already shipped to the page, then render our own grid.  That is the only
 *    way to get real density: YouTube's DOM is virtualised and fights you.
 *  - Memory lives in chrome.storage.local and is keyed by video id, channel id
 *    and "topic phrases" mined from titles.  A sweep marks a set of cards; the
 *    terms shared by that set become suppressed topics.  That is the part that
 *    stops the same talking point coming back from a different channel.
 */

(() => {
  "use strict";

  if (window.__yttLoaded) return;
  window.__yttLoaded = true;

  const STORE_KEY = "ytt_state_v1";

  // ---------------------------------------------------------------- state

  let state = {
    hiddenVideos: {},   // videoId -> ts
    mutedChannels: {},  // channelId -> {name, ts}
    mutedTopics: {},    // phrase    -> {ts, weight}
    seen: {},           // videoId -> ts  (shown at least once)
    stats: { dismissed: 0, shown: 0 },
  };

  let allCards = [];     // parsed videos from the page
  let visible = [];      // after filtering
  let rendered = 0;
  const PAGE = 72;

  /** True while we are writing our own state to storage, so the onChanged
   *  listener can tell our write apart from an edit made in the popup. */
  let writingState = false;

  let selecting = false;
  let dragStart = null;
  let pendingDrag = null;
  let rightDown = null;
  let marked = new Set();
  let randomMode = false;
  let outsideMode = false;
  const randomQueriesUsed = [];
  const outsideUsed = [];

  // ---------------------------------------------------------------- storage

  const loadState = () =>
    new Promise((resolve) => {
      chrome.storage.local.get([STORE_KEY], (res) => {
        if (res && res[STORE_KEY]) {
          state = Object.assign(state, res[STORE_KEY]);
        }
        resolve();
      });
    });

  let saveTimer = null;
  function saveState() {
    // debounce; the object is small (<1MB) but drags can fire fast
    if (saveTimer) return;
    saveTimer = setTimeout(() => {
      saveTimer = null;
      // Flag our own write so chrome.storage.onChanged does not treat it as an
      // external edit and re-render the page.
      writingState = true;
      chrome.storage.local.set({ [STORE_KEY]: state }, () => {
        // release on the next tick, after the onChanged event has fired
        setTimeout(() => {
          writingState = false;
        }, 0);
      });
    }, 250);
  }

  // ---------------------------------------------------------------- utils

  const DROP_WORDS = new Set(
    ("the a an and or but of to in on for with from by at as is are was were be been " +
      "this that these those it its it's i you he she they we my your his her their our " +
      "what why how when where who which do does did not no yes all any some more most " +
      "can could would should will shall may might must just very really only also than " +
      "then there here if so because about into over under out up down off again once " +
      "vs versus ft feat official video new full part ep episode vol live hd 4k").split(/\s+/),
  );

  function tokens(s) {
    return (s || "")
      .toLowerCase()
      .replace(/[’']/g, "")
      .replace(/[^a-z0-9\s-]/g, " ")
      .split(/\s+/)
      .filter((t) => t && t.length > 2 && !DROP_WORDS.has(t) && !/^\d+$/.test(t));
  }

  // crude singularisation so "prices"/"price" collide
  function stem(t) {
    if (t.length > 4 && t.endsWith("ies")) return t.slice(0, -3) + "y";
    if (t.length > 4 && t.endsWith("ses")) return t.slice(0, -2);
    if (t.length > 3 && t.endsWith("s") && !t.endsWith("ss")) return t.slice(0, -1);
    return t;
  }

  function bigrams(toks) {
    const out = new Set();
    const s = toks.map(stem);
    for (let i = 0; i < s.length - 1; i++) out.add(s[i] + " " + s[i + 1]);
    return out;
  }

  function videoKey(c) {
    return c.id;
  }

  // ---------------------------------------------------------------- filtering

  function topicMatches(title) {
    if (!Object.keys(state.mutedTopics).length) return null;
    const toks = tokens(title);
    if (!toks.length) return null;
    const bi = bigrams(toks);
    const single = new Set(toks.map(stem));

    for (const [phrase, info] of Object.entries(state.mutedTopics)) {
      if ((info.weight || 0) < 1) continue;
      if (phrase.includes(" ")) {
        if (bi.has(phrase)) return phrase;
      } else {
        // single terms need weight 2+ so one sweep can't kill a whole word
        if (single.has(phrase) && (info.weight || 0) >= 2) return phrase;
      }
    }
    return null;
  }

  function isHidden(c) {
    if (!c) return true;
    if (looksLikeShort(c)) return true;               // no Shorts, ever
    if (state.hiddenVideos[c.id]) return true;
    if (state.mutedChannels[c.chanId]) return true;
    if (topicMatches(c.title)) return true;
    return false;
  }

  // Three independent Shorts signals (a title mentioning "shorts" is NOT one):
  //   1. the lockup declares LOCKUP_CONTENT_TYPE_SHORT
  //   2. the link points at /shorts/
  //   3. the duration badge is <= 60s, when a badge exists
  function looksLikeShort(c) {
    if (c.isShort) return true;
    if (c.dur) {
      const m = c.dur.match(/^(\d+):(\d{2})$/);
      if (m) {
        const secs = parseInt(m[1], 10) * 60 + parseInt(m[2], 10);
        if (secs <= 60) return true;
      }
    }
    return false;
  }

  function applyFilters(cards) {
    return cards.filter((c) => {
      if (!c.title) return false;
      if (looksLikeShort(c)) return false;
      return !isHidden(c);
    });
  }

  // ---------------------------------------------------------------- render

  let root, grid, actions, band, toast, emptyEl;

  function buildShell() {
    if (root) return;
    root = document.createElement("div");
    root.id = "ytt-root";
    root.innerHTML = `
      <div id="ytt-bar">
        <strong>USEABLETUBE</strong>
        <span id="ytt-stamp"></span>
        <span id="ytt-status"></span>
        <span class="ytt-spacer"></span>
        <button id="ytt-refresh">rebuild</button>
        <button id="ytt-library">library</button>
        <button id="ytt-help">help</button>
      </div>
      <div id="ytt-librarypanel" style="display:none"></div>
      <div id="ytt-grid"></div>
      <div id="ytt-empty" style="display:none"></div>
    `;
    document.body.appendChild(root);

    grid = root.querySelector("#ytt-grid");
    emptyEl = root.querySelector("#ytt-empty");

    band = document.createElement("div");
    band.id = "ytt-band";
    document.body.appendChild(band);

    actions = document.createElement("div");
    actions.id = "ytt-actions";
    document.body.appendChild(actions);

    toast = document.createElement("div");
    toast.id = "ytt-toast";
    document.body.appendChild(toast);

    root.querySelector("#ytt-refresh").onclick = async () => {
      if (!confirm("Rebuild the snapshot now? This spends quota and replaces today's cache.")) return;
      await new Promise((r) => chrome.storage.local.remove(["ytt_snapshot_v1"], r));
      location.reload();
    };
    root.querySelector("#ytt-help").onclick = showHelp;

    // ---- library: watch later, subscriptions, account ----
    root.querySelector("#ytt-library").onclick = () => openLibrary();

    document.documentElement.classList.add("ytt-active");
  }

  /** On a search page, hide YouTube's own result list but keep the masthead so
   *  the search box still works.  Our panel renders the newest-first results. */
  function hideYouTubeSearchResults() {
    const sel = [
      "ytd-search #contents",
      "ytd-two-column-search-results-renderer #primary",
      "ytd-section-list-renderer",
      "#primary.ytd-search",
    ];
    for (const s of sel) {
      document.querySelectorAll(s).forEach((el) => {
        el.style.setProperty("display", "none", "important");
      });
    }
  }

  /** Un-hide YouTube's results without the explanatory note.  Used when starting
   *  a new search, so the previous query's cards are cleared rather than left on
   *  screen while the new request is in flight. */
  function showYouTubeSearchResultsQuiet() {
    const sel = [
      "ytd-search #contents",
      "ytd-two-column-search-results-renderer #primary",
      "ytd-section-list-renderer",
      "#primary.ytd-search",
      // forceHomeVisible() hides these by inline style on the home page; a
      // search page must get them back or the fallback list is invisible.
      "ytd-rich-grid-renderer",
      "#primary ytd-rich-grid-renderer",
      "ytd-browse #contents",
    ];
    for (const s of sel) {
      document.querySelectorAll(s).forEach((el) => {
        el.style.removeProperty("display");
        delete el.dataset.yttHomeHidden;
      });
    }
    // remove any note left by a previous failed search
    document.querySelectorAll(".ytt-searchfallback").forEach((n) => n.remove());
  }

  /** Restore YouTube's own results and collapse our failed panel, so a search
   *  that finds nothing (or errors) shows YouTube's results rather than a blank
   *  page.  Better a list we did not curate than silence. */
  function showYouTubeSearchResults(panel, query) {
    // reuse the quiet restore so the selector list cannot drift out of sync
    showYouTubeSearchResultsQuiet();

    const note = document.createElement("div");
    note.className = "ytt-searchfallback";
    note.style.cssText =
      "margin:10px 0;padding:9px 13px;background:#22201a;border:1px solid #4a4020;" +
      "border-radius:6px;color:#e0cfa0;font:12px/1.5 system-ui;";
    note.textContent =
      "UseableTube could not load its own results" +
      (query ? ` for "${query}"` : "") +
      ". Showing YouTube's results instead. Try again in a moment.";

    if (panel) {
      panel.innerHTML = "";
      panel.style.display = "none";
      const parent = panel.parentElement;
      if (parent) parent.insertBefore(note, panel);
    }
  }

  /** Force the browser and OS to leave the search box alone.
   *
   *  YouTube's input already declares autocorrect="off" in its markup, but that
   *  can be lost when it re-renders, and some IMEs ignore it.  Re-applying it is
   *  cheap and stops text being rewritten while typed. */
  function stopAutoCorrect() {
    const inputs = document.querySelectorAll(
      "ytd-searchbox input, #search input, input#search, ytd-masthead input",
    );
    inputs.forEach((el) => {
      el.setAttribute("autocorrect", "off");
      el.setAttribute("autocapitalize", "none");
      el.setAttribute("autocomplete", "off");
      el.setAttribute("spellcheck", "false");
    });
  }

  /** Navigation handling for pages other than the home feed.
   *
   *  Home has its own richer watcher installed by boot().  Watch, search and
   *  channel pages use this one, so that:
   *    - searching from the end of a video opens OUR results, not YouTube's
   *    - arriving back at "/" rebuilds our feed instead of showing YouTube's
   *  Installed once per page. */
  let navWatcherInstalled = false;

  function installNavigationWatchers() {
    if (navWatcherInstalled) return;
    navWatcherInstalled = true;

    const react = () => {
      if (location.pathname === "/results") {
        lastSearchQuery = ""; // force a render for the current query
        renderSearchPage();
      } else if (location.pathname === "/") {
        remountIfHome();
      } else {
        hideSearchPanel();
      }
    };

    document.addEventListener("yt-navigate-finish", react);
    document.addEventListener("yt-page-data-updated", react);
    window.addEventListener("pageshow", (ev) => {
      if (ev.persisted) react();
    });

    let lastHref = location.pathname + location.search;
    setInterval(() => {
      const href = location.pathname + location.search;
      if (href === lastHref) return;
      lastHref = href;
      react();
    }, 400);
  }

  /** The library: everything YouTube's sidebar used to hold, on our own page.
   *  Watch Later (ours), Subscriptions and Account, so those stay reachable
   *  without restoring YouTube's feed. */
  async function openLibrary() {
    const panel = root.querySelector("#ytt-librarypanel");
    if (!panel) return;

    if (panel.style.display === "block") {
      panel.style.display = "none";
      return;
    }
    panel.style.display = "block";
    panel.innerHTML = '<div class="ytt-libloading">loading…</div>';

    // ---- watch later ----
    const wl = window.__yttWatchLater ? await window.__yttWatchLater.all() : {};
    const wlEntries = Object.values(wl).sort((a, b) => (b.added || 0) - (a.added || 0));

    const wlHtml = wlEntries.length
      ? wlEntries
          .map(
            (c) => `
        <div class="ytt-libitem" data-id="${c.id}">
          <a href="/watch?v=${c.id}" class="ytt-libthumb">
            <img loading="lazy" src="${c.thumb || `https://i.ytimg.com/vi/${c.id}/hqdefault.jpg`}" alt="">
          </a>
          <div class="ytt-libmeta">
            <a href="/watch?v=${c.id}" class="ytt-libtitle">${escapeHtml(c.title || "")}</a>
            <div class="ytt-libsub">${escapeHtml(c.chanName || "")}</div>
          </div>
          <button class="ytt-libremove" data-remove="${c.id}" title="remove">×</button>
        </div>`,
          )
          .join("")
      : '<div class="ytt-libempty">Nothing saved yet. Middle-click a video to add it.</div>';

    // ---- subscriptions: links out, no feed ----
    const subs = [
      ["Subscriptions", "/feed/subscriptions", "the chronological list, YouTube's own page"],
      ["History", "/feed/history", "the videos you have watched"],
      ["Liked videos", "/playlist?list=LL", "everything you have liked"],
      ["Your playlists", "/feed/playlists", "all the playlists you have made"],
    ];

    panel.innerHTML = `
      <div class="ytt-libhead">
        <strong>LIBRARY</strong>
        <button id="ytt-libclose">close</button>
      </div>

      <section class="ytt-libsec">
        <h3>Watch later <span class="ytt-libcount">${wlEntries.length}</span></h3>
        <div class="ytt-liblist" id="ytt-wllist">${wlHtml}</div>
      </section>

      <section class="ytt-libsec">
        <h3>Subscriptions &amp; playlists</h3>
        <div class="ytt-liblinks">
          ${subs
            .map(
              ([label, href, desc]) => `
            <a href="${href}" class="ytt-liblink">
              <span class="ytt-liblinkname">${label}</span>
              <span class="ytt-liblinkdesc">${desc}</span>
            </a>`,
            )
            .join("")}
        </div>
        <div class="ytt-libnote">
          These open YouTube's own pages. The home feed, its recommendations and
          the watch-page sidebar stay removed.
        </div>
      </section>

      <section class="ytt-libsec">
        <h3>Account</h3>
        <div class="ytt-liblinks">
          <a href="/account" class="ytt-liblink">
            <span class="ytt-liblinkname">Account settings</span>
            <span class="ytt-liblinkdesc">privacy, notifications, playback</span>
          </a>
          <a href="/account_music" class="ytt-liblink">
            <span class="ytt-liblinkname">Music library</span>
            <span class="ytt-liblinkdesc">liked music and subscriptions</span>
          </a>
        </div>
      </section>
    `;

    panel.querySelector("#ytt-libclose").onclick = () => {
      panel.style.display = "none";
    };

    panel.querySelectorAll(".ytt-libremove").forEach((btn) => {
      btn.onclick = async () => {
        await window.__yttWatchLater.remove(btn.dataset.remove);
        btn.closest(".ytt-libitem")?.remove();
        const c = panel.querySelector(".ytt-libcount");
        if (c) c.textContent = String(panel.querySelectorAll(".ytt-libitem").length);
      };
    });
  }

  function escapeHtml(s) {
    return String(s)
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;");
  }

  /** Layout modes, because where YouTube's chrome sits varies by screen size,
   *  zoom and whether the guide is expanded.  Auto measures; the others are
   *  manual overrides for when a measurement is wrong. */
  /** Layout is measured automatically (layout.js sets --ytt-top from the real
   *  masthead height).  The old manual modes existed to work around a sidebar
   *  offset that the full-width grid no longer uses, so they are gone. */
  function applyLayoutMode() {
    window.__yttLayout?.measure();
  }

  function statusText() {
    const el = root?.querySelector("#ytt-status");
    if (!el) return;
    const hiddenN =
      Object.keys(state.hiddenVideos).length +
      Object.keys(state.mutedChannels).length +
      Object.keys(state.mutedTopics).length;
    el.textContent = `${visible.length} candidates · ${hiddenN} suppressed`;
  }

  function cardEl(c) {
    // A real anchor, so left-click navigates natively (middle-click opens a new
    // tab, ctrl-click too) and it behaves like every other link on the page.
    const el = document.createElement("a");
    el.className = "ytt-card";
    el.href = `/watch?v=${c.id}`;
    el.dataset.id = c.id;
    el.dataset.chan = c.chanId;
    el.setAttribute("draggable", "false");
    el.innerHTML = `
      <img loading="lazy" src="${c.thumb}" alt="">
      <div class="ytt-dur"></div>
      <div class="ytt-tag">MARKED</div>
      <div class="ytt-meta">
        <div class="ytt-title"></div>
        <div class="ytt-sub"></div>
      </div>
    `;
    el.querySelector(".ytt-title").textContent = c.title;
    el.querySelector(".ytt-sub").textContent =
      [c.chanName, c.metaText].filter(Boolean).join(" · ");
    if (c.dur) el.querySelector(".ytt-dur").textContent = c.dur;

    // Left-click: navigate via the anchor.  Record it as seen on the way out.
    // Previously this handler recorded "seen" and then did nothing at all, which
    // is why left-click felt dead.
    el.addEventListener("click", (e) => {
      // a completed left-drag selection must not also navigate
      if (el.classList.contains("ytt-marked") || selecting) {
        e.preventDefault();
        e.stopPropagation();
        return;
      }
      if (e.button === 0) {
        state.seen[c.id] = Date.now();
        saveState();
      }
      // let the anchor do its job for plain left-clicks
    });

    // track whether this card was genuinely on screen for a few seconds
    if (window.__yttSeen) window.__yttSeen.observe(el);

    // ---- middle-click: toggle Watch Later instead of opening a new tab ----
    // Only ONE handler may act per click.  Previously both auxclick and
    // mousedown fired toggle(), so a single middle-click added and then
    // immediately removed the video, and the toast always said "Removed".
    let midHandled = 0;
    const onMiddle = (e) => {
      if (e.button !== 1) return;
      e.preventDefault();
      e.stopPropagation();
      const now = Date.now();
      if (now - midHandled < 400) return; // ignore the duplicate event
      midHandled = now;
      toggleWatchLater(el, c);
    };
    el.addEventListener("mousedown", onMiddle);
    el.addEventListener("auxclick", onMiddle);

    // reflect existing membership as a subtle marker
    if (window.__yttWatchLater) {
      window.__yttWatchLater.has(c.id).then((yes) => {
        if (yes) el.classList.add("ytt-in-wl");
      });
    }

    return el;
  }

  /** Middle-click handler: add/remove from Watch Later with a visible ack. */
  async function toggleWatchLater(el, c) {
    if (!window.__yttWatchLater) return;
    const added = await window.__yttWatchLater.toggle(c);
    el.classList.toggle("ytt-in-wl", added);
    toastMsg(added ? "Added to Watch Later" : "Removed from Watch Later", 1800, el);

    // keep the in-memory set honest so refills respect the change immediately
    if (added) watchLaterIds.add(c.id);
    else watchLaterIds.delete(c.id);

    // Saving something for later means you have dealt with it now: the card
    // leaves the feed and a different video takes its position.  The
    // replacement comes from the same column's pool and must not itself be a
    // Watch Later item, or you would just be shuffling saved videos around.
    if (added) {
      setTimeout(() => {
        if (!el.isConnected) return;
        removeCardForWatchLater(el.dataset.id);
      }, 450); // let the toast be seen before the card moves
    }
  }

  /** Remove a card because it was saved, filling the slot from the column pool. */
  function removeCardForWatchLater(id) {
    if (!id) return;
    const el = grid.querySelector(`.ytt-card[data-id="${CSS.escape(id)}"]`);
    if (!el) return;

    const body = el.parentElement;
    const index = [...body.children].indexOf(el);
    const colId = body.parentElement?.dataset?.row || "";

    el.remove();
    // keep the in-memory list honest so a rebuild does not resurrect it
    visible = visible.filter((x) => x.id !== id);
    allCards = allCards.filter((x) => x.id !== id);

    fillSlot({ body, index, colId, skipWatchLater: true });
    rendered = grid.querySelectorAll(".ytt-card").length;
    statusText();
  }

  /** Render daily-snapshot rows.  Each row is a horizontal strip of cards with a
   *  category heading, so the page reads down as categories and across as items. */
  /** Self-check: verify the five sections really are side-by-side columns. */
  function verifyLayout() {
    if (!grid) return;
    const problems = [];
    const cols = grid.querySelectorAll(".ytt-col");
    const cards = grid.querySelectorAll(".ytt-card");

    if (!cols.length) problems.push("no columns rendered");
    if (!cards.length) problems.push("no cards rendered");

    // The five columns must sit next to each other: same top, increasing left.
    if (cols.length >= 2) {
      const rects = [...cols].map((c) => c.getBoundingClientRect());
      const sameTop = Math.abs(rects[0].top - rects[1].top) < 4;
      const sideBySide = rects[1].left > rects[0].left + 50;
      if (!sameTop || !sideBySide) {
        problems.push(
          `columns are stacked, not side by side (col1 left=${Math.round(rects[0].left)} ` +
            `top=${Math.round(rects[0].top)}, col2 left=${Math.round(rects[1].left)} ` +
            `top=${Math.round(rects[1].top)})`,
        );
      }
      const w = Math.round(rects[0].width);
      if (w < window.innerWidth / 5 - 40) {
        problems.push(`column is only ${w}px wide (window ${window.innerWidth}px, 5 columns)`);
      }
    }

    const ok = problems.length === 0;

    let bar = document.getElementById("ytt-checkbar");
    if (bar) bar.remove();
    bar = document.createElement("div");
    bar.id = "ytt-checkbar";
    bar.style.cssText = [
      "position:fixed",
      "left:12px",
      "bottom:12px",
      "z-index:999999",
      "padding:8px 13px",
      "border-radius:6px",
      "font:12px/1.5 system-ui,sans-serif",
      "max-width:70ch",
      "white-space:pre-wrap",
      "cursor:pointer",
      ok
        ? "background:#0e2a16;border:1px solid #2c7a44;color:#b6f5c8"
        : "background:#3a2f14;border:1px solid #8a6f30;color:#ffe8b0",
    ].join(";");
    bar.textContent = ok
      ? `✓ YT Triage working — ${cols.length} columns, ${cards.length} videos. Click to hide.`
      : `✗ YT Triage layout problem:\n  - ` +
        problems.join("\n  - ") +
        `\n\n(columns=${cols.length}, cards=${cards.length}) Click to hide.`;
    bar.title = "click to dismiss";
    bar.onclick = () => bar.remove();
    document.body.appendChild(bar);

    if (ok) setTimeout(() => bar.remove(), 6000);
    if (ok) console.log(`[YT Triage] OK — ${cols.length} columns, ${cards.length} cards`);
    else console.warn("[YT Triage] problems:", problems);
  }

  /** Render the daily snapshot as five side-by-side columns.
   *  Each column is one section, stacked vertically inside itself — the
   *  newspaper layout, not rows. */
  /** The hamburger toggles YouTube's sidebar, which we hide on the home page, so
   *  it looked broken.  On the home page repurpose it to open "my picks". */
  function wireHamburger() {
    const btn = document.querySelector("#guide-button, ytd-masthead #guide-button");
    if (!btn || btn.dataset.yttWired === "1") return;
    btn.dataset.yttWired = "1";
    btn.addEventListener(
      "click",
      (e) => {
        if (location.pathname !== "/") return; // let YouTube have it elsewhere
        e.preventDefault();
        e.stopPropagation();
        const libBtn = root?.querySelector("#ytt-library");
        if (libBtn) libBtn.click();
      },
      true,
    );
    // also neutralise the mini-guide toggle so it cannot re-show the sidebar
    document.querySelectorAll("ytd-mini-guide-renderer, #guide").forEach((el) => {
      el.style.setProperty("display", "none", "important");
    });
  }

  /** Per-column pool of every card the column was built from, including ones
   *  not currently on screen.  Used to refill a slot when a card is removed. */
  const columnPools = {};

  /** Ids currently in Watch Later.  Kept in memory so refilling a saved card's
   *  slot can skip other saved videos without a storage round-trip per card. */
  const watchLaterIds = new Set();

  function renderRows(rows, wlPicks) {
    // wlPicks: map of columnId -> Watch Later card to promote into position 3
    wlPicks = wlPicks || {};
    grid.innerHTML = "";
    grid.classList.add("ytt-columns");
    grid.classList.remove("ytt-rows");
    allCards = [];
    visible = [];

    // The grid is a 5-column grid, full width, nothing inside it can narrow it.
    // It is a NORMAL FLOW block inside #ytt-root.  It used to be
    // position:absolute + left:12px + right:12px with width:auto, which made an
    // absolutely positioned box SHRINK TO FIT: with `right` resolving against
    // the containing block instead of the viewport, the whole grid collapsed to
    // 544px and every card was squeezed into that strip.  Normal flow means the
    // width comes from #ytt-root's content box, which is already the full
    // viewport minus its 16px padding.
    grid.style.setProperty("display", "grid", "important");
    grid.style.setProperty("position", "static", "important");
    grid.style.removeProperty("left");
    grid.style.removeProperty("right");
    grid.style.setProperty("width", "100%", "important");
    grid.style.setProperty("max-width", "none", "important");
    grid.style.setProperty("min-width", "0", "important");
    grid.style.setProperty("box-sizing", "border-box", "important");
    grid.style.setProperty("grid-template-columns", "repeat(5, minmax(0, 1fr))", "important");
    grid.style.setProperty("gap", "14px", "important");
    grid.style.setProperty("align-items", "start", "important");

    // Pre-compute every id that the columns themselves will show, so a Watch
    // Later pick can be tested against the WHOLE page rather than only the
    // column being built.  Without this, column 1's promoted pick could reappear
    // as a normal card in column 3, and vice versa.
    const shownIds = new Set();
    for (const r of rows) {
      for (const c of r.cards) shownIds.add(c.id);
    }
    // also guard against two columns being handed the same pick
    const usedPicks = new Set();

    for (const row of rows) {
      const col = document.createElement("div");
      col.className = "ytt-col";
      col.dataset.row = row.id;
      col.style.setProperty("display", "flex", "important");
      col.style.setProperty("flex-direction", "column", "important");
      col.style.setProperty("min-width", "0", "important");
      /* Fill the grid track, don't just shrink to content — `stretch` is the
       * default alignment, but the explicit width keeps a long unbreakable title
       * from pushing the track wider than 1fr. */
      col.style.setProperty("width", "auto", "important");
      col.style.setProperty("justify-self", "stretch", "important");

      const head = document.createElement("div");
      head.className = "ytt-colhead";
      const labelEl = document.createElement("span");
      labelEl.className = "ytt-rowlabel";
      labelEl.textContent = row.label;
      head.appendChild(labelEl);
      const meta = document.createElement("span");
      meta.className = "ytt-rowmeta";
      meta.textContent = row.cards.length ? `${row.cards.length}` : "empty";
      head.appendChild(meta);
      col.appendChild(head);

      const body = document.createElement("div");
      body.className = "ytt-colbody";
      // single column of cards, stacked
      body.style.setProperty("display", "flex", "important");
      body.style.setProperty("flex-direction", "column", "important");
      body.style.setProperty("gap", "10px", "important");
      body.style.setProperty("width", "100%", "important");
      body.style.setProperty("min-width", "0", "important");

      if (!row.cards.length) {
        const n = document.createElement("div");
        n.className = "ytt-colnote";
        n.textContent = row.note || "nothing returned this time";
        body.appendChild(n);
      }

      // build the card list, promoting today's Watch Later pick into slot 3
      const list = [];
      let wlPromoted = null;
      const pick = wlPicks[row.id];
      if (pick && !shownIds.has(pick.id) && !usedPicks.has(pick.id)) {
        wlPromoted = { ...pick, _promoted: true };
        usedPicks.add(pick.id);
      }
      for (const c of row.cards) list.push(c);
      if (wlPromoted) {
        // position 3 means index 2
        list.splice(Math.min(2, list.length), 0, wlPromoted);
      }

      for (const c of list) {
        const clean = { ...c };
        delete clean._words;
        delete clean._promoted;
        allCards.push(clean);
        visible.push(clean);
        const card = cardEl(clean);
        if (c._promoted) {
          card.classList.add("ytt-promoted");
          const badge = document.createElement("div");
          badge.className = "ytt-wl-badge";
          badge.textContent = "WATCH LATER";
          card.appendChild(badge);
        }
        body.appendChild(card);
      }

      // Remember this column's full card list, so a removed card can be
      // replaced by the next one from the same column rather than leaving a gap
      // or rebuilding the page.
      columnPools[col.dataset.row] = list.map((c) => ({ ...c, _words: undefined }));

      // per-column "load more"
      if (row.cards.length) {
        const more = document.createElement("button");
        more.className = "ytt-loadmore";
        more.textContent = "load more";
        more.onclick = async () => {
          more.disabled = true;
          more.textContent = "loading…";
          const exclude = new Set(allCards.map((c) => c.id));
          const extra = await window.__yttSnap.loadMoreRow(row.id, exclude);
          more.textContent = "load more";
          more.disabled = false;
          if (!extra.length) {
            more.textContent = "nothing more";
            return;
          }
          for (const c of extra.slice(0, 12)) {
            allCards.push(c);
            visible.push(c);
            body.insertBefore(cardEl(c), more);
          }
          meta.textContent = `${body.querySelectorAll(".ytt-card").length}`;
        };
        body.appendChild(more);
      }

      col.appendChild(body);
      grid.appendChild(col);
    }

    rendered = grid.querySelectorAll(".ytt-card").length;
    statusText();
    requestAnimationFrame(verifyLayout);
  }

  /** Render the columnar world feed.  Each column is a stacked card list under a
   *  heading, so the page reads like a newspaper page rather than a ranked grid. */
  function renderColumns(columns) {
    grid.innerHTML = "";
    grid.classList.add("ytt-columns");
    allCards = [];
    visible = [];

    const active = columns.filter((c) => c.cards.length || c.note);

    for (const col of active) {
      const wrap = document.createElement("div");
      wrap.className = "ytt-col";

      const head = document.createElement("div");
      head.className = "ytt-colhead";
      head.textContent = col.label;
      if (col.cards.length) {
        const n = document.createElement("span");
        n.className = "ytt-colcount";
        n.textContent = col.cards.length;
        head.appendChild(n);
      }
      wrap.appendChild(head);

      const body = document.createElement("div");
      body.className = "ytt-colbody";

      if (!col.cards.length && col.note) {
        const note = document.createElement("div");
        note.className = "ytt-colnote";
        note.textContent = col.note;
        body.appendChild(note);
      }

      for (const c of col.cards) {
        const clean = { ...c };
        delete clean._words;
        allCards.push(clean);
        visible.push(clean);
        body.appendChild(cardEl(clean));
      }
      wrap.appendChild(body);
      grid.appendChild(wrap);
    }

    rendered = grid.querySelectorAll(".ytt-card").length;
    emptyEl.style.display = active.length ? "none" : "block";
    if (!active.length) {
      emptyEl.textContent = "No columns returned anything. Reload to try again.";
    }
    statusText();
  }

  function renderMore() {
    if (rendered >= visible.length) return;
    const slice = visible.slice(rendered, rendered + PAGE);
    const frag = document.createDocumentFragment();
    for (const c of slice) frag.appendChild(cardEl(c));
    grid.appendChild(frag);
    rendered += slice.length;
    statusText();
  }

  function renderAll() {
    grid.innerHTML = "";
    rendered = 0;
    renderMore();
    emptyEl.style.display = visible.length ? "none" : "block";
    if (!visible.length) {
      emptyEl.textContent =
        "Nothing left in this feed after filtering. Reload to pull a fresh one, or unmute some topics from the panel.";
    }
  }

  // ---------------------------------------------------------------- selection

  function clearMarked() {
    marked.forEach((id) => {
      const el = grid.querySelector(`.ytt-card[data-id="${CSS.escape(id)}"]`);
      el?.classList.remove("ytt-marked");
    });
    marked.clear();
    actions.style.display = "none";
  }

  function markInRect(rect) {
    grid.querySelectorAll(".ytt-card").forEach((el) => {
      const r = el.getBoundingClientRect();
      const hit =
        !(r.right < rect.left || r.left > rect.right || r.bottom < rect.top || r.top > rect.bottom);
      if (hit) {
        marked.add(el.dataset.id);
        el.classList.add("ytt-marked");
      } else if (marked.has(el.dataset.id)) {
        marked.delete(el.dataset.id);
        el.classList.remove("ytt-marked");
      }
    });
  }

  function showActions() {
    if (!marked.size) {
      actions.style.display = "none";
      return;
    }
    actions.innerHTML = `
      <span class="ytt-count">${marked.size} selected</span>
      <button class="ytt-danger" data-act="never"><kbd>X</kbd>Never again</button>
      <button data-act="channel"><kbd>C</kbd>Mute channel</button>
      <button data-act="topic"><kbd>T</kbd>Same old topic</button>
      <button data-act="cancel"><kbd>Esc</kbd>Cancel</button>
    `;
    actions.style.display = "flex";
    actions.querySelectorAll("button").forEach((b) => {
      b.onclick = () => doAction(b.dataset.act);
    });
  }

  function toastMsg(msg, ms = 2600, anchorEl = null) {
    toast.textContent = msg;
    toast.style.display = "block";
    clearTimeout(toast._t);

    // Appear over the card that was acted on, rather than at the bottom of the
    // window where it was easy to miss.
    if (anchorEl) {
      const r = anchorEl.getBoundingClientRect();
      toast.style.position = "fixed";
      toast.style.left = Math.round(r.left + r.width / 2) + "px";
      toast.style.top = Math.round(r.top + r.height / 2) + "px";
      toast.style.bottom = "auto";
      toast.style.transform = "translate(-50%, -50%)";
      toast.classList.add("ytt-toast-over");
    } else {
      toast.style.left = "50%";
      toast.style.top = "auto";
      toast.style.bottom = "78px";
      toast.style.transform = "translateX(-50%)";
      toast.classList.remove("ytt-toast-over");
    }

    toast._t = setTimeout(() => (toast.style.display = "none"), ms);
  }

  function mineTopics(ids) {
    // phrases repeated across the marked titles become topics;
    // a phrase needs to appear in at least 3 of them (or all, if fewer)
    const byId = new Map(allCards.map((c) => [c.id, c]));
    const titles = ids.map((id) => byId.get(id)?.title || "").filter(Boolean);
    if (!titles.length) return [];

    const counts = new Map();
    for (const t of titles) {
      const toks = tokens(t);
      const seenHere = new Set();
      const grams = [...bigrams(toks)];
      // also single stems, so one-word recurring themes can be caught
      for (const s of new Set(toks.map(stem))) seenHere.add(s);
      for (const g of grams) seenHere.add(g);
      for (const g of seenHere) counts.set(g, (counts.get(g) || 0) + 1);
    }

    const threshold = Math.min(3, titles.length);
    const phrases = [];
    for (const [g, n] of counts) {
      if (n < threshold) continue;
      // a bigram is only a topic if it is meaningfully common
      if (g.includes(" ") && titles.length >= 4 && n < titles.length * 0.5) continue;
      phrases.push({ g, n });
    }

    // drop a unigram if a bigram contains it (avoid "price" shadowing "gpu price")
    const bigramToks = new Set();
    phrases.filter((p) => p.g.includes(" ")).forEach((p) => p.g.split(" ").forEach((t) => bigramToks.add(t)));

    return phrases
      .filter((p) => p.g.includes(" ") || !bigramToks.has(p.g))
      .sort((a, b) => b.n - a.n)
      .slice(0, 8)
      .map((p) => p.g);
  }

  function doAction(act) {
    const ids = [...marked];
    const byId = new Map(allCards.map((c) => [c.id, c]));
    const now = Date.now();

    if (act === "cancel" || !act) {
      return clearMarked();
    }

    if (act === "never") {
      ids.forEach((id) => (state.hiddenVideos[id] = now));
      state.stats.dismissed += ids.length;
      saveState();
      removeCards(ids);
      clearMarked();
      toastMsg(`Never showing ${ids.length} again`);
      return;
    }

    if (act === "channel") {
      const chans = new Set();
      ids.forEach((id) => {
        const c = byId.get(id);
        if (c && c.chanId && c.chanId !== "unknown") {
          state.mutedChannels[c.chanId] = { name: c.chanName, ts: now };
          chans.add(c.chanName || c.chanId);
        }
        state.hiddenVideos[id] = now;
      });
      saveState();
      removeCards(ids);
      clearMarked();
      toastMsg(`Muted ${chans.size} channel(s): ${[...chans].slice(0, 3).join(", ")}`);
      return;
    }

    if (act === "topic") {
      const phrases = mineTopics(ids);
      if (!phrases.length) {
        // fall back to never-again so the sweep is not wasted
        ids.forEach((id) => (state.hiddenVideos[id] = now));
        saveState();
        removeCards(ids);
        clearMarked();
        toastMsg(`${ids.length} dismissed (no shared topic found)`);
        return;
      }
      for (const p of phrases) {
        const cur = state.mutedTopics[p] || { weight: 0, ts: now };
        cur.weight = Math.min(4, (cur.weight || 0) + 1);
        cur.ts = now;
        state.mutedTopics[p] = cur;
      }
      ids.forEach((id) => (state.hiddenVideos[id] = now));
      state.stats.dismissed += ids.length;
      saveState();
      // re-run the whole filter: the new topic may hide cards outside the sweep
      removeCards(ids);
      refilterAfterTopic();
      clearMarked();
      toastMsg(`Muted topic: ${phrases.slice(0, 3).join(", ")}`);
    }
  }

  /** After a topic is learned, re-filter the remaining cards so the effect is
   *  immediate and visible, not just on next load. */
  function refilterAfterTopic() {
    visible = visible.filter((c) => {
      if (isHidden(c)) {
        const el = grid.querySelector(`.ytt-card[data-id="${CSS.escape(c.id)}"]`);
        if (el) el.remove();
        return false;
      }
      return true;
    });
    rendered = grid.querySelectorAll(".ytt-card").length;
    statusText();
  }

  /** Right-click a card: gone immediately, recorded permanently.
   *  No confirmation dialog, no menu, no undo prompt. */
  function quickRemove(id) {
    if (!id) return;
    const byId = new Map(allCards.map((c) => [c.id, c]));
    const c = byId.get(id);
    state.hiddenVideos[id] = Date.now();
    state.stats.dismissed = (state.stats.dismissed || 0) + 1;

    // Dismissing means it is not wanted even later, so it also leaves
    // Watch Later.  This is what keeps the promoted daily pick from
    // resurrecting something the user just threw away.
    if (window.__yttWatchLater) window.__yttWatchLater.remove(id);

    // if this video is one of a repetitive cluster, learn the topic too, so
    // right-clicking a few does not have to be repeated endlessly
    if (c) noteClip(c);

    saveState();
    removeCards([id]);
    clearMarked();
  }

  /** Track recently removed cards so right-clicking several on the same subject
   *  silently promotes that subject to a muted topic - which is the "learn why"
   *  behaviour, without asking the user anything. */
  const recentRemovals = [];

  function noteClip(c) {
    recentRemovals.push({ id: c.id, title: c.title, ts: Date.now() });
    while (recentRemovals.length > 12) recentRemovals.shift();

    // only consider the last few minutes
    const cutoff = Date.now() - 6 * 60 * 1000;
    const fresh = recentRemovals.filter((r) => r.ts > cutoff);
    if (fresh.length < 3) return;

    // is there a phrase shared by 3+ of the last few removals?
    const counts = new Map();
    for (const r of fresh) {
      const toks = tokens(r.title);
      const seen = new Set(bigrams(toks));
      for (const s of new Set(toks.map(stem))) seen.add(s);
      for (const g of seen) counts.set(g, (counts.get(g) || 0) + 1);
    }
    for (const [g, n] of counts) {
      if (!g.includes(" ")) continue;         // phrases only, never single words
      if (n < 3) continue;
      const cur = state.mutedTopics[g] || { weight: 0, ts: 0 };
      if ((cur.weight || 0) >= 2) continue;   // don't stack endlessly
      cur.weight = (cur.weight || 0) + 1;
      cur.ts = Date.now();
      state.mutedTopics[g] = cur;
    }
  }

  function removeCards(ids) {
    const set = new Set(ids);

    // Remember where each removed card sat, so a replacement can go in the same
    // spot instead of the column silently shrinking.
    const slots = [];
    ids.forEach((id) => {
      const el = grid.querySelector(`.ytt-card[data-id="${CSS.escape(id)}"]`);
      if (!el) return;
      const body = el.parentElement;
      const index = [...body.children].indexOf(el);
      slots.push({ body, index, colId: body.parentElement?.dataset?.row || "" });
      el.remove();
    });

    visible = visible.filter((c) => !set.has(c.id));
    rendered = grid.querySelectorAll(".ytt-card").length;
    statusText();

    // Fill each emptied slot with the next unused card for that column.
    for (const slot of slots) {
      fillSlot(slot);
    }
  }

  /** Put the next unseen card from the same column into a freed slot.
   *
   *  Removing a video used to leave a gap, and refilling meant rebuilding the
   *  whole page.  Now the column draws from cards it already fetched but is not
   *  currently showing, so the page keeps its shape and nothing re-fetches. */
  function fillSlot(slot) {
    if (!slot.body || !slot.colId) return;

    const pool = columnPools[slot.colId] || [];
    const onPage = new Set([...grid.querySelectorAll(".ytt-card")].map((el) => el.dataset.id));

    const usable = (c) => {
      if (onPage.has(c.id)) return false;
      if (state.hiddenVideos[c.id]) return false;
      // When refilling after a save, do not put another Watch Later item in its
      // place - that would just move saved videos around the page.
      if (slot.skipWatchLater && watchLaterIds.has(c.id)) return false;
      return true;
    };

    const next = pool.find(usable);
    if (!next) return; // nothing spare: the column is simply one shorter

    const clean = { ...next };
    delete clean._words;
    delete clean._promoted;

    const card = cardEl(clean);
    const ref = slot.body.children[Math.min(slot.index, slot.body.children.length)];
    if (ref) slot.body.insertBefore(card, ref);
    else slot.body.appendChild(card);

    rendered = grid.querySelectorAll(".ytt-card").length;
  }

  /** Mouse handling for the grid: right-click removes, Shift+left-drag sweeps,
   *  left-click navigates (the cards are real anchors, so we do not intercept it).
   *
   *  NOTE: this function was accidentally deleted during a dead-code cleanup and
   *  restored.  Keep the removal path here and nowhere else. */
  function attachDrag() {
    document.addEventListener(
      "mousedown",
      (e) => {
        const card = e.target.closest && e.target.closest(".ytt-card");
        if (!card || !root || !root.contains(card)) return;

        // right button: mark for immediate removal
        if (e.button === 2) {
          e.preventDefault();
          e.stopPropagation();
          rightDown = card.dataset.id;
          card.classList.add("ytt-marked");
          return;
        }

        // left button: only a Shift-drag sweeps
        if (e.button === 0) {
          pendingDrag = { x: e.clientX, y: e.clientY, id: card.dataset.id };
        }
      },
      true,
    );

    document.addEventListener(
      "mousemove",
      (e) => {
        if (rightDown) {
          const under = document.elementFromPoint(e.clientX, e.clientY);
          const c = under && under.closest && under.closest(".ytt-card");
          if (c && root.contains(c)) {
            marked.add(c.dataset.id);
            c.classList.add("ytt-marked");
          }
          return;
        }

        if (pendingDrag && !selecting && e.shiftKey) {
          const dx = Math.abs(e.clientX - pendingDrag.x);
          const dy = Math.abs(e.clientY - pendingDrag.y);
          if (dx > 6 || dy > 6) {
            selecting = true;
            dragStart = { x: pendingDrag.x, y: pendingDrag.y };
            pendingDrag = null;
            document.documentElement.classList.add("ytt-dragging");
            if (band) band.style.display = "block";
          }
        }
        if (!selecting) return;
        e.preventDefault();
        const x1 = Math.min(dragStart.x, e.clientX);
        const y1 = Math.min(dragStart.y, e.clientY);
        const x2 = Math.max(dragStart.x, e.clientX);
        const y2 = Math.max(dragStart.y, e.clientY);
        if (band) {
          band.style.left = x1 + "px";
          band.style.top = y1 + "px";
          band.style.width = x2 - x1 + "px";
          band.style.height = y2 - y1 + "px";
        }
        markInRect({ left: x1, top: y1, right: x2, bottom: y2 });
      },
      true,
    );

    document.addEventListener(
      "mouseup",
      () => {
        if (rightDown) {
          const seed = rightDown;
          rightDown = null;
          const ids = new Set(marked);
          ids.add(seed);
          marked.clear();
          ids.forEach((id) => quickRemove(id));
          return;
        }

        pendingDrag = null;
        if (!selecting) return;
        selecting = false;
        if (band) band.style.display = "none";
        document.documentElement.classList.remove("ytt-dragging");
        if (marked.size) {
          const ids = [...marked];
          marked.clear();
          ids.forEach((id) => quickRemove(id));
        }
      },
      true,
    );

    // our grid drives removal itself; suppress YouTube's context menu over it
    document.addEventListener(
      "contextmenu",
      (e) => {
        if (root && root.contains(e.target)) {
          e.preventDefault();
          e.stopPropagation();
        }
      },
      true,
    );
  }

  /** The help overlay. */
  function showHelp() {
    const prev = document.getElementById("ytt-helpbox");
    if (prev) {
      prev.remove();
      return;
    }
    const box = document.createElement("div");
    box.id = "ytt-helpbox";
    // Sized to its content, capped so it can never exceed the window.
    box.style.cssText =
      "position:fixed;top:50%;left:50%;transform:translate(-50%,-50%);" +
      "width:min(560px,92vw);max-height:min(84vh,640px);overflow:auto;" +
      "background:#161616;border:1px solid #3a3a3a;border-radius:10px;" +
      "padding:18px 22px 20px;z-index:100004;font-size:12.5px;" +
      "line-height:1.6;color:#ddd;box-sizing:border-box;" +
      "box-shadow:0 16px 48px rgba(0,0,0,.7);" +
      "font-family:Roboto,system-ui,sans-serif;";
    box.innerHTML = `
      <div style="display:flex;align-items:center;justify-content:space-between;
                  margin-bottom:12px;padding-bottom:9px;border-bottom:1px solid #2a2a2a">
        <strong style="font-size:12px;letter-spacing:.09em;color:#fff">USEABLETUBE</strong>
        <button id="ytt-helpclose" style="background:#2a2a2a;border:1px solid #444;
          color:#ccc;padding:3px 12px;border-radius:4px;cursor:pointer;font-size:11px">close</button>
      </div>

      <h3 style="font-size:11px;letter-spacing:.07em;text-transform:uppercase;
                 color:#888;margin:0 0 6px">Mouse</h3>
      <table style="width:100%;border-collapse:collapse;margin-bottom:14px">
        <tr><td style="padding:2px 10px 2px 0;color:#9cc5f0;white-space:nowrap">left-click</td>
            <td>watch the video</td></tr>
        <tr><td style="padding:2px 10px 2px 0;color:#9cc5f0;white-space:nowrap">middle-click</td>
            <td>save to Watch Later (again to remove)</td></tr>
        <tr><td style="padding:2px 10px 2px 0;color:#9cc5f0;white-space:nowrap">right-click</td>
            <td>remove permanently, no dialog</td></tr>
        <tr><td style="padding:2px 10px 2px 0;color:#9cc5f0;white-space:nowrap">right-drag</td>
            <td>sweep a whole area away</td></tr>
        <tr><td style="padding:2px 10px 2px 0;color:#9cc5f0;white-space:nowrap">shift + drag</td>
            <td>also sweeps; plain left-drag does nothing</td></tr>
      </table>

      <h3 style="font-size:11px;letter-spacing:.07em;text-transform:uppercase;
                 color:#888;margin:0 0 6px">Buttons</h3>
      <table style="width:100%;border-collapse:collapse;margin-bottom:14px">
        <tr><td style="padding:2px 10px 2px 0;color:#9cc5f0;white-space:nowrap">rebuild</td>
            <td>fetch a fresh snapshot now</td></tr>
        <tr><td style="padding:2px 10px 2px 0;color:#9cc5f0;white-space:nowrap">library</td>
            <td>Watch Later, subscriptions, history, account</td></tr>
        <tr><td style="padding:2px 10px 2px 0;color:#9cc5f0;white-space:nowrap">help</td>
            <td>this panel</td></tr>
      </table>

      <h3 style="font-size:11px;letter-spacing:.07em;text-transform:uppercase;
                 color:#888;margin:0 0 6px">The feed</h3>
      <p style="margin:0 0 12px">Five columns, refreshed once a day: world news,
         sci &amp; tech, nature &amp; history, art &amp; music, and a blend of several
         countries' most-popular charts. Content comes from Hacker News, Lobsters
         and sampled topics — never from YouTube's recommender.</p>

      <h3 style="font-size:11px;letter-spacing:.07em;text-transform:uppercase;
                 color:#888;margin:0 0 6px">Removed</h3>
      <p style="margin:0 0 12px;color:#8a8a8a">No Shorts. No home-feed
         recommendations. No subscription feed. No watch-page sidebar. No end-screen
         suggestions and no autoplay. Search ranks by how well results match what
         you typed.</p>

      <h3 style="font-size:11px;letter-spacing:.07em;text-transform:uppercase;
                 color:#888;margin:0 0 6px">Dislike counts</h3>
      <p style="margin:0;color:#8a8a8a">Shown next to the dislike button on video
         pages, from the Return YouTube Dislike API. For anything uploaded after
         2021 these are <b>estimates</b> scaled from that project's users' votes —
         YouTube no longer publishes real counts. Only the video ID is sent.</p>
    `;
    document.body.appendChild(box);
    box.querySelector("#ytt-helpclose").onclick = () => box.remove();
  }

  // ---------------------------------------------------------------- boot

  /** Remove Shorts entry points from YouTube's own chrome (sidebar, shelves). */
  function scrubShorts() {
    document.querySelectorAll('a[href^="/shorts/"], a[href*="/shorts/"]').forEach((a) => {
      const host = a.closest(
        "ytd-guide-entry-renderer, ytd-mini-guide-entry-renderer, ytd-rich-section-renderer, ytd-reel-shelf-renderer, ytd-rich-shelf-renderer",
      );
      (host || a).remove();
    });
    document.querySelectorAll("ytd-reel-shelf-renderer, ytd-rich-section-renderer").forEach((el) => {
      if (/shorts/i.test(el.textContent || "")) el.remove();
    });
  }

  /** Discovery-only: remove the subscription feed as a feature. */
  function scrubSubscriptions() {
    const SUB_FEED_SELECTORS = [
      'ytd-guide-entry-renderer a[href="/feed/subscriptions"]',
      'ytd-guide-entry-renderer a[href*="/feed/subscriptions"]',
      'ytd-mini-guide-entry-renderer a[href*="/feed/subscriptions"]',
      'ytd-guide-renderer a[title="Subscriptions"]',
      'a[title="Subscriptions"][href*="/feed"]',
      "ytd-subscriptions-shelf-renderer",
    ];
    for (const sel of SUB_FEED_SELECTORS) {
      document.querySelectorAll(sel).forEach((a) => {
        const host =
          a.closest("ytd-guide-entry-renderer") ||
          a.closest("ytd-mini-guide-entry-renderer") ||
          a.closest("ytd-guide-renderer") ||
          a.parentElement;
        if (host) host.style.setProperty("display", "none", "important");
      });
    }
    document.querySelectorAll("ytd-guide-section-renderer").forEach((sec) => {
      const heading = (sec.querySelector("#guide-section-title")?.textContent || "").trim();
      if (/^subscriptions?$/i.test(heading)) {
        sec.style.setProperty("display", "none", "important");
      }
    });
  }

  /** Build (or reuse) the daily snapshot and render the columns.
   *  Separate from boot() so it can run again when the browser restores the home
   *  page from bfcache, or YouTube navigates back in-page - without a reload.
   *
   *  NOTE: accidentally removed once during a dead-code cleanup; restored. */
  /** Built-in API key for the owner's personal build.
   *
   *  The owner asked for this to avoid re-entering it on every test.  It is
   *  deliberately NOT part of the public extension behaviour: a key stored by
   *  the user always wins, and keys/local.env is gitignored.
   *
   *  If this file is ever published with a key baked in, that key is public.
   *  Rotate it and restrict it to *://*.youtube.com/* referrers in the Cloud
   *  Console. */
  const BUILTIN_API_KEY = "AIzaSyBe3TC7ZT9J-IunQngMIwKrl58TUnVNAMY";

  async function mountHomeFeed() {
    const storedKey = await new Promise((r) =>
      chrome.storage.local.get({ ytt_api_key: "" }, (x) => r(x.ytt_api_key)),
    );
    const apiKey = (storedKey || "").trim() || BUILTIN_API_KEY; // stored key wins
    const seenIds = window.__yttSeen
      ? new Set(Object.keys(await window.__yttSeen.getSeenMap()))
      : new Set();

    const say = (s) => {
      const el = root && root.querySelector("#ytt-status");
      if (el) el.textContent = s;
    };

    let snap = await window.__yttSnap.readSnapshot();
    // Show the running version next to the snapshot age, so it is obvious
    // whether a reload has actually picked up new code.
    const stamp = root && root.querySelector("#ytt-stamp");
    const VER = chrome.runtime.getManifest().version;

    if (window.__yttSnap.isFresh(snap)) {
      if (stamp) stamp.textContent = `v${VER} · snapshot ${window.__yttSnap.ageLabel(snap)}`;
      say("");
    } else {
      say("building today's snapshot…");
      if (stamp) stamp.textContent = `v${VER} · building…`;
      try {
        snap = await window.__yttSnap.buildSnapshot({
          apiKey: apiKey || "",
          since: snap ? snap.ts : 0,
          seenIds,
          onProgress: say,
        });
        await window.__yttSnap.writeSnapshot(snap);
        if (stamp) stamp.textContent = `v${VER} · snapshot just now`;
      } catch (e) {
        if (stamp) {
          stamp.textContent = snap
            ? `build failed — showing ${window.__yttSnap.ageLabel(snap)}`
            : `build failed: ${String(e.message || e).slice(0, 60)}`;
        }
        if (!snap) {
          if (emptyEl) {
            emptyEl.style.display = "block";
            emptyEl.textContent =
              "Could not build today's snapshot: " + String(e.message || e) +
              ". YouTube may be rate-limiting — reload in a minute, or press 'rebuild now'.";
          }
          return;
        }
      }
      say("");
    }

    if (!snap || !snap.rows || !snap.rows.length) {
      if (emptyEl) {
        emptyEl.style.display = "block";
        emptyEl.textContent =
          "Could not build a snapshot and no cached one exists. Reload to try again.";
      }
      return;
    }

    // one random Watch Later entry per column, chosen once per day
    let wlPicks = {};
    if (window.__yttWatchLater) {
      try {
        wlPicks = await window.__yttWatchLater.dailyPicks(snap.rows.map((r) => r.id));
        // populate the id set used when refilling a saved card's slot
        const all = await window.__yttWatchLater.all();
        watchLaterIds.clear();
        for (const id of Object.keys(all)) watchLaterIds.add(id);
      } catch (_) {
        wlPicks = {};
      }
    }

    renderRows(snap.rows, wlPicks);
    scrubShorts();
    scrubSubscriptions();
    document.documentElement.classList.add("ytt-active");
    applyLayoutMode();
  }

  /** Put the home feed back when the browser restores a cached page or the SPA
   *  navigates back to "/".  Rendering in place is instant, and avoids the flash
   *  of YouTube's own feed that a full reload always shows first. */
  async function remountIfHome() {
    if (location.pathname !== "/") return;
    if (!window.__yttSnap || !window.__yttRandom) return;

    // Leaving search: drop the search-page marker so the home feed rules apply.
    document.documentElement.classList.remove("ytt-search");

    // Arriving at the home page must put the search panel away first, otherwise
    // it stays fixed over the whole viewport and covers the feed underneath.
    hideSearchPanel();

    // A bfcache restore can hand us a DOM where our root is gone or empty.
    if (!document.getElementById("ytt-root")) {
      buildShell();
      attachDrag();
      if (window.__yttLayout) window.__yttLayout.measure();
    }

    // ALWAYS re-assert that our feed covers YouTube's.  A restored page can come
    // back with YouTube's own feed re-rendered on top of ours, and having cards
    // in the DOM is not proof they are visible - this was why Back sometimes
    // showed the old YouTube page even though our grid still existed.
    forceHomeVisible();

    // Only rebuild when our feed is genuinely absent or empty.
    //
    // YouTube fires yt-navigate-finish for internal events, not just real page
    // navigation, so remount() can be called while the feed is healthy.  A
    // rebuild there throws away the whole page - including the user's scroll
    // position and any card they just removed - and re-fetches every column.
    const rendered = grid ? grid.querySelectorAll(".ytt-card").length : 0;
    if (rendered > 0) {
      scrubShorts();
      scrubSubscriptions();
      return;
    }
    await mountHomeFeed();
  }

  /** True when the grid currently holds at least one card.  Used to decide
   *  whether a remount is actually needed. */
  function feedIsMounted() {
    return !!(grid && grid.querySelectorAll(".ytt-card").length > 0);
  }

  /** Make sure YouTube's home feed is hidden and ours is showing.  Idempotent,
   *  cheap, and safe to call on every navigation.
   *
   *  Guarded against re-entry: it mutates the DOM, and it is called from a
   *  MutationObserver, so without the flag it would trigger itself forever. */
  let forcingHome = false;

  function forceHomeVisible() {
    if (forcingHome) return;
    // Only the home page: on /results and /watch this would hide the search
    // panel and fight YouTube's own layout.  Running it everywhere is what
    // blanked search entirely.
    if (location.pathname !== "/") return;
    forcingHome = true;
    try {
      document.documentElement.classList.add("ytt-active");

      const rootEl = document.getElementById("ytt-root");
      if (rootEl) rootEl.style.setProperty("display", "block", "important");

      // Hide every container YouTube uses to paint its own home feed.  Doing
      // this by style rather than relying only on the stylesheet means it still
      // works when a restored page has re-inlined its own styles over ours.
      const hide = [
        "ytd-browse #contents",
        "ytd-rich-grid-renderer",
        "#primary ytd-rich-grid-renderer",
        "ytd-browse[page-subtype='home'] #contents",
      ];
      for (const sel of hide) {
        document.querySelectorAll(sel).forEach((el) => {
          if (el.dataset.yttHomeHidden === "1") return; // already done, no mutation
          el.dataset.yttHomeHidden = "1";
          el.style.setProperty("display", "none", "important");
        });
      }

      // And make sure the search panel is not lying over it.
      const sp = document.getElementById("ytt-searchpanel");
      if (sp) sp.style.setProperty("display", "none", "important");
    } finally {
      forcingHome = false;
    }
  }

  /** Ensure the search panel is put away.  It is position:fixed over the whole
   *  viewport, so leaving it visible covers whatever page is underneath - which
   *  is why Back to the home page looked like it had not worked. */
  function hideSearchPanel() {
    const panel = document.getElementById("ytt-searchpanel");
    if (panel) panel.style.setProperty("display", "none", "important");
    document.documentElement.classList.remove("ytt-search");
    // Also restore YouTube's own results if we had hidden them.
    showYouTubeSearchResultsQuiet();
  }

  /** Render our search results for the current /results query.
   *
   *  This has to be callable repeatedly.  YouTube handles a new search by
   *  changing the URL in-page - no reload - so a handler that only ran at boot
   *  left the first search's results on screen forever, and later searches did
   *  nothing at all.  That was why "AI news" appeared to return nothing while
   *  the previous search stayed put. */
  let lastSearchQuery = "";

  /** Search results use the full page width, not the library modal. */
  function ensureSearchPanel() {
    let panel = document.getElementById("ytt-searchpanel");
    if (panel) return panel;
    panel = document.createElement("div");
    panel.id = "ytt-searchpanel";
    panel.style.setProperty("display", "none", "important");
    panel.style.setProperty("position", "fixed", "important");
    panel.style.setProperty("left", "0", "important");
    panel.style.setProperty("right", "0", "important");
    panel.style.setProperty("top", "56px", "important");
    panel.style.setProperty("bottom", "0", "important");
    panel.style.setProperty("overflow-y", "auto", "important");
    panel.style.setProperty("background", "#0f0f0f", "important");
    panel.style.setProperty("z-index", "2", "important");
    panel.style.setProperty("padding", "10px 16px 60px", "important");
    panel.style.setProperty("box-sizing", "border-box", "important");
    document.body.appendChild(panel);
    return panel;
  }

  async function renderSearchPage() {
    if (location.pathname !== "/results") return;
    const q = window.__yttSearch ? window.__yttSearch.currentQuery() : "";
    if (!q) return;
    if (q === lastSearchQuery) return; // already showing this query
    lastSearchQuery = q;

    const panel = ensureSearchPanel();
    panel.style.setProperty("display", "block", "important");
    document.documentElement.classList.add("ytt-active");
    // Marks this as a search page so the home-feed hiding rules do not apply.
    document.documentElement.classList.add("ytt-search");

    // Show YouTube's results again while the new search loads, so a slow fetch
    // never leaves the previous query's cards on screen.
    showYouTubeSearchResultsQuiet();
    panel.innerHTML = '<div class="ytt-libloading">searching…</div>';

    try {
      const results = await window.__yttSearch.render(panel, q);
      if (results && results.length) {
        hideYouTubeSearchResults();
      } else {
        showYouTubeSearchResults(panel, q);
      }
    } catch (_) {
      showYouTubeSearchResults(panel, q);
    }

    if (window.__yttSuggestions) window.__yttSuggestions.watch();
  }

  async function boot() {
    await loadState();

    // ---- search results page ----
    if (location.pathname === "/results") {
      renderSearchPage();
      return;
    }

    // ---- not the home page: strip suggestions and stop ----
    if (location.pathname !== "/") {
      if (window.__yttSuggestions) window.__yttSuggestions.watch();
      scrubShorts();
      stopAutoCorrect();
      // dislike counts on watch pages
      if (window.__yttDislikes) window.__yttDislikes.start();

      // Watch pages must still handle navigation: searching from the end of a
      // video moves to /results in-page, and bfcache restores can land back on
      // "/" - neither was handled here because this branch used to return
      // immediately, which is why searching from a video opened YouTube's own
      // results and Back showed YouTube's home page.
      installNavigationWatchers();

      const obs = new MutationObserver(() => {
        scrubShorts();
        stopAutoCorrect();
        if (window.__yttSuggestions && location.pathname.startsWith("/watch")) {
          window.__yttSuggestions.strip();
        }
      });
      obs.observe(document.documentElement, { childList: true, subtree: true });
      return;
    }

    buildShell();
    attachDrag();

    if (window.__yttLayout) {
      window.__yttLayout.watch(() => {});
      window.__yttLayout.measure();
    }

    await mountHomeFeed();
    wireHamburger();

    // Record when the user leaves, so "since you last looked" has a real anchor
    if (window.__yttSeen) window.__yttSeen.installLastLook();

    // YouTube keeps injecting shelves; keep Shorts and subscriptions out
    const mo = new MutationObserver(() => {
      scrubShorts();
      scrubSubscriptions();
      wireHamburger();
      if (allCards.length) {
        // YouTube re-renders its feed after a bfcache restore or an in-page
        // navigation, which can un-hide it on top of ours.  Re-assert ours.
        forceHomeVisible();
      }
    });
    mo.observe(document.body, { childList: true, subtree: true });

    // ---- return to home without a reload ----
    // Pressing Back used to restore a cached page showing YouTube's normal feed,
    // because nothing rebuilt our own.  Now we listen for every way the browser
    // can bring the page back and re-mount in place - no reload, no flash.
    let mounted = true; // boot() has just mounted it
    let remounting = false;

    const remount = async () => {
      if (remounting || !mounted) return;
      // Do not rebuild a feed that is already on screen.  yt-navigate-finish
      // fires for internal YouTube events too, and rebuilding on those made the
      // entire page change whenever a single video was removed.
      if (location.pathname === "/" && feedIsMounted()) {
        forceHomeVisible();
        return;
      }
      remounting = true;
      try {
        await remountIfHome();
      } finally {
        remounting = false;
      }
    };

    window.addEventListener("pageshow", (ev) => {
      // On a bfcache restore the DOM is the stale one and our grid is gone or
      // empty.  Skip the very first pageshow (initial load) - boot already ran.
      if (ev.persisted) {
        mounted = false;
        // A restored page may still have the fixed search panel over it.
        if (location.pathname !== "/results") hideSearchPanel();
        remount();
      }
    });

    document.addEventListener("yt-navigate-finish", () => {
      if (location.pathname === "/") remount();
    });

    // Watch the full URL, not just the path.  YouTube performs a new search by
    // changing only the query string on /results, so a path-only watcher never
    // noticed a second search and left the first one's results on screen.
    let lastHref = location.pathname + location.search;
    setInterval(() => {
      const href = location.pathname + location.search;

      // Cheap, non-mutating check: on the home page our feed must stay on top.
      // YouTube can restore or re-render its own feed without changing the URL,
      // so the URL watcher alone is not enough.
      if (href === lastHref) {
        if (location.pathname === "/" && allCards.length) forceHomeVisible();
        return;
      }
      lastHref = href;

      if (location.pathname === "/") {
        remount();
      } else if (location.pathname === "/results") {
        // a different search_query on the same page counts as a navigation
        lastSearchQuery = ""; // force a re-render for the new query
        renderSearchPage();
      } else {
        // /watch, /@channel, anything else: the search panel must not stay over
        // the page, or the page appears not to have changed at all.
        hideSearchPanel();
      }
    }, 400);

    // YouTube also fires these on in-page navigation; use them as a fast path.
    document.addEventListener("yt-navigate-finish", () => {
      if (location.pathname === "/results") {
        renderSearchPage();
      }
    });
    document.addEventListener("yt-page-data-updated", () => {
      if (location.pathname === "/results") {
        renderSearchPage();
      }
    });
  }

  // storage changes from the popup (unmuting) should reflect without reload
  // storage changes from the popup (unmuting) should reflect without reload.
  //
  // IMPORTANT: this must not full-rebuild on our own writes.  quickRemove()
  // calls saveState(), which writes storage, which lands here - and calling
  // renderAll() threw away and re-created every column, so removing one video
  // rearranged the whole page.  Only react when the change came from somewhere
  // else (the popup), and then only re-apply filtering, not re-render.
  chrome.storage.onChanged.addListener((changes, area) => {
    if (area !== "local" || !changes[STORE_KEY]) return;
    if (writingState) return; // our own write; ignore
    state = Object.assign(state, changes[STORE_KEY].newValue || {});
    // The popup only edits mute lists.  Re-render is acceptable there because
    // the user is looking at the popup, but never from a removal.
    if (location.pathname === "/" && allCards.length && grid) {
      // remove any now-muted cards in place rather than rebuilding
      grid.querySelectorAll(".ytt-card").forEach((el) => {
        const id = el.dataset.id;
        if (id && isHidden({ id, title: el.querySelector(".ytt-title")?.textContent || "" })) {
          el.remove();
        }
      });
    }
  });

  /** Surface a boot failure on the page instead of dying silently.  Without this
   *  a single thrown error leaves the YouTube page looking normal with no grid
   *  and no explanation. */
  function safeBoot() {
    Promise.resolve()
      .then(boot)
      .catch((e) => {
        console.error("[YT Triage] boot failed:", e);
        try {
          const box = document.createElement("div");
          box.style.cssText =
            "position:fixed;left:12px;bottom:12px;z-index:999999;background:#3a1414;" +
            "border:1px solid #8a3030;color:#ffd0d0;padding:10px 14px;border-radius:6px;" +
            "font:12px system-ui;max-width:60ch;white-space:pre-wrap";
          box.textContent =
            "YT Triage failed to start:\n" + (e && e.message ? e.message : String(e));
          document.body.appendChild(box);
        } catch (_) {}
      });
  }

  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", safeBoot);
  } else {
    safeBoot();
  }
})();
