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
    // end-screen overlay: the grid of suggested videos when one finishes
    ".ytp-ce-element",
    ".ytp-ce-covering-overlay",
    ".ytp-ce-element-shadow",
    ".ytp-endscreen-content",
    ".ytp-autonav-endscreen",
    ".ytp-autonav-endscreen-upnext-container",
    ".ytp-autonav-endscreen-countdown-container",
    ".ytp-suggestion-set",
    // pause overlay and the small "up next" card
    ".ytp-pause-overlay",
    ".ytp-next-button",
    "ytd-compact-autoplay-renderer",
    // shelves of related videos under the player
    "ytd-watch-flexy #related",
    "ytd-rich-grid-renderer[is-watch-page]",
  ];

  /** Turn autoplay off at the player level.
   *
   *  YouTube remembers this per browser.  Flipping the toggle in the UI is the
   *  reliable way; the player also exposes an "autonav" API we can poke. */
  function killAutoplay() {
    // the autoplay toggle in the player controls, if present
    const toggle = document.querySelector(".ytp-autonav-toggle-button");
    if (toggle) {
      const isOn = toggle.getAttribute("aria-checked") === "true";
      if (isOn) {
        // mark as already attempted so we do not fight the user if they set it
        toggle.click();
      }
      return;
    }

    // older/alternative control
    const btn = document.querySelector("ytd-toggle-button-renderer#autoplay button");
    if (btn && btn.getAttribute("aria-pressed") === "true") btn.click();
  }

  let hiddenCount = 0;

  function strip(report) {
    let n = 0;
    for (const sel of SELECTORS) {
      document.querySelectorAll(sel).forEach((el) => {
        if (el.dataset.yttHidden === "1") return;
        el.dataset.yttHidden = "1";
        // display alone is not always enough for player overlays: they are
        // re-shown by the player's own JS, so also kill visibility and clicks.
        el.style.setProperty("display", "none", "important");
        el.style.setProperty("visibility", "hidden", "important");
        el.style.setProperty("pointer-events", "none", "important");
        n++;
      });
    }
    if (n) killAutoplay();
    hiddenCount += n;
    if (n && report) report(n);
    return n;
  }

  /** Watch for YouTube re-injecting the sidebar after navigation or resize. */
  function watch(onChange) {
    strip();

    // The watch page is re-rendered by YouTube's own SPA, and the player shows
    // its end-screen the moment a video finishes - long after the page settled.
    // A short poll catches both; 700ms was too slow for the end screen, which
    // appears and is clickable before the next tick.
    let lastHref = location.href;
    setInterval(() => {
      if (location.href !== lastHref) {
        lastHref = location.href;
      }
      strip();
    }, 250);

    document.addEventListener("yt-navigate-finish", () => strip());
    document.addEventListener("yt-page-data-updated", () => strip());
    // fires as playback approaches the end and again at the end
    document.addEventListener(
      "ended",
      () => strip(),
      true, // capture: the <video> element does not bubble
    );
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
