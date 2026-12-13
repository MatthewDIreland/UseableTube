/* YT Triage — strip YouTube's recommendation surfaces
 *
 * The home feed is replaced outright (see content.js), but YouTube still pushes
 * suggestions on the WATCH page: the "up next" sidebar, the end-screen overlay,
 * the autoplay card and the next-video thumbnail.  This module removes them so
 * watching a single video never leads into another recommendation.
 *
 * Distinct from the home feed: this only ever hides, and it never touches the
 * player itself, the description, or the comments — you can still read about the
 * video you chose.
 */

(() => {
  "use strict";

  const SELECTORS = [
    // the "up next" / related sidebar on a watch page
    "#secondary",
    "ytd-watch-next-secondary-results-renderer",
    "#related",
    "#items.ytd-watch-next-secondary-results-renderer",
    // end-screen and autoplay overlays
    ".ytp-ce-element",
    ".ytp-endscreen-content",
    ".ytp-autonav-endscreen",
    ".ytp-pause-overlay",
    // the "next up" card on the right of the player controls
    ".ytp-next-button",
    "ytd-compact-autoplay-renderer",
    // the shelf of related videos under a video
    "ytd-watch-flexy #related",
    "ytd-rich-grid-renderer[is-watch-page]",
  ];

  let hiddenCount = 0;

  function strip(report) {
    let n = 0;
    for (const sel of SELECTORS) {
      document.querySelectorAll(sel).forEach((el) => {
        if (el.dataset.yttHidden === "1") return;
        el.dataset.yttHidden = "1";
        el.style.setProperty("display", "none", "important");
        n++;
      });
    }
    hiddenCount += n;
    if (n && report) report(n);
    return n;
  }

  /** Watch for YouTube re-injecting the sidebar after navigation or resize. */
  function watch(onChange) {
    strip();

    // The watch page is re-rendered by YouTube's own SPA; a light poll is more
    // reliable here than observing the whole document, because YouTube rebuilds
    // #secondary many times while the player initialises.
    let lastHref = location.href;
    setInterval(() => {
      if (location.href !== lastHref) {
        lastHref = location.href;
        strip();
      } else {
        strip();
      }
    }, 700);

    document.addEventListener("yt-navigate-finish", () => strip());
    document.addEventListener("yt-page-data-updated", () => strip());
    if (onChange) setTimeout(() => strip(onChange), 1200);
  }

  window.__yttSuggestions = {
    strip,
    watch,
    get hiddenCount() {
      return hiddenCount;
    },
    SELECTORS,
  };
})();
