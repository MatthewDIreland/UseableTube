/* YT Triage — Watch Later
 *
 * A local, self-owned watch-later list.  Nothing is sent to YouTube; the list
 * lives in chrome.storage.local.
 *
 * Behaviour:
 *   - Middle-click a card: add to Watch Later (or remove if already there).
 *   - Each day, one random entry per column is promoted into position 3 of that
 *     column, so the list surfaces itself instead of being forgotten.
 *   - If a promoted video is right-click dismissed, it is also removed from
 *     Watch Later - dismissing something means it is not wanted even later.
 *
 * The daily pick is keyed by the calendar date so it is stable all day and
 * changes once per day, independently of the snapshot refresh.
 */

(() => {
  "use strict";

  const KEY = "ytt_watchlater_v1";
  const PICK_KEY = "ytt_watchlater_picks_v1";

  // ------------------------------------------------------------ storage

  async function all() {
    const x = await new Promise((r) => chrome.storage.local.get({ [KEY]: {} }, r));
    return x[KEY] || {};
  }

  async function save(list) {
    await new Promise((r) => chrome.storage.local.set({ [KEY]: list }, r));
  }

  function today() {
    return new Date().toISOString().slice(0, 10); // YYYY-MM-DD
  }

  async function has(id) {
    const list = await all();
    return !!list[id];
  }

  /** Add or toggle.  Returns the new state: true = now in the list. */
  async function toggle(card) {
    const list = await all();
    if (list[card.id]) {
      delete list[card.id];
      await save(list);
      return false;
    }
    list[card.id] = {
      id: card.id,
      title: card.title,
      chanName: card.chanName || "",
      chanId: card.chanId || "",
      thumb: card.thumb || "",
      dur: card.dur || "",
      metaText: card.metaText || "",
      added: Date.now(),
    };
    await save(list);
    return true;
  }

  async function remove(id) {
    const list = await all();
    if (list[id]) {
      delete list[id];
      await save(list);
      return true;
    }
    return false;
  }

  async function count() {
    return Object.keys(await all()).length;
  }

  // ------------------------------------------------------------ daily picks

  /** Assign one random Watch Later entry to each column, once per day.
   *  @param {string[]} columnIds  e.g. ["world","sci","nature","art","popular"]
   *  @returns {object} map of columnId -> card
   */
  async function dailyPicks(columnIds) {
    // NOTE: the callback resolves to x[PICK_KEY] itself (the inner object).
    // An earlier version then indexed it again with PICK_KEY, always got
    // undefined, and so re-rolled the picks on every call.
    const picks = await new Promise((r) =>
      chrome.storage.local.get({ [PICK_KEY]: {} }, (x) => r(x[PICK_KEY])),
    );
    const day = today();

    const list = await all();
    const entries = Object.values(list);
    if (!entries.length) return {};

    if (picks && picks.day === day && picks.map) {
      // already chosen today: return only entries still in the list
      const out = {};
      for (const [col, id] of Object.entries(picks.map)) {
        if (list[id]) out[col] = list[id];
      }
      return out;
    }

    // choose fresh picks for today, one per column, without repeating a video
    const pool = entries.slice();
    const map = {};
    for (const col of columnIds) {
      if (!pool.length) break;
      // shuffle lightly each time so it is not always the same order
      const i = Math.floor(Math.random() * pool.length);
      const chosen = pool.splice(i, 1)[0];
      map[col] = chosen.id;
    }

    await new Promise((r) =>
      chrome.storage.local.set({ [PICK_KEY]: { day, map } }, r),
    );

    const out = {};
    for (const [col, id] of Object.entries(map)) {
      if (list[id]) out[col] = list[id];
    }
    return out;
  }

  // ------------------------------------------------------------ UI

  /** Small badge shown on a promoted card so it is clear why it is there. */
  function makeBadge() {
    const b = document.createElement("div");
    b.className = "ytt-wl-badge";
    b.textContent = "WATCH LATER";
    return b;
  }

  window.__yttWatchLater = {
    all,
    save,
    has,
    toggle,
    remove,
    count,
    dailyPicks,
    makeBadge,
    KEY,
    PICK_KEY,
  };
})();
