/* YT Triage — layout
 *
 * The grid must render correctly against YouTube's chrome, which is:
 *   - a FIXED masthead at the top (56px, plus a chip/filter row on home)
 *   - a left guide: expanded ~240px, collapsed mini-rail ~72px
 *   - a content column beside it
 *
 * Rather than hard-coding magic numbers (which break on zoom, on the collapsed
 * rail, and whenever YouTube changes), we MEASURE the live chrome at runtime
 * and set CSS custom properties from the real bounding boxes.  That is also
 * what a userscript like Stylus cannot do, and why building it ourselves wins
 * here.
 */

(() => {
  "use strict";

  const CSSVars = {
    top: "--ytt-top",
    left: "--ytt-left",
  };

  function measure() {
    const root = document.documentElement;

    // --- vertical: bottom edge of whatever is pinned at the top ---
    // NOTE: querySelector must not be given a comma list here.  #masthead-container
    // has height 0 and matched first, so we measured a zero-height box.  Take the
    // TALLEST real masthead instead.
    let top = 56;
    const mastheadCandidates = ["ytd-masthead", "#masthead-container", "#masthead"];
    let bestBottom = 0;
    for (const sel of mastheadCandidates) {
      const el = document.querySelector(sel);
      if (!el) continue;
      const r = el.getBoundingClientRect();
      const s = getComputedStyle(el);
      if (s.display === "none" || s.visibility === "hidden") continue;
      if (r.height < 20) continue;          // ignore collapsed wrappers
      bestBottom = Math.max(bestBottom, r.bottom);
    }
    if (bestBottom > 0) top = bestBottom;

    // The chip row sits below the masthead when it is shown.  It is hidden by our
    // CSS, but measure it anyway in case a mode shows it.
    const chips = document.querySelector("#chips-wrapper, ytd-feed-filter-chip-bar-renderer");
    if (chips) {
      const cr = chips.getBoundingClientRect();
      const cs = getComputedStyle(chips);
      if (cs.display !== "none" && cr.height > 10 && cr.bottom <= top + 200) {
        top = Math.max(top, cr.bottom);
      }
    }

    // #frosted-glass is the blurred backdrop behind the masthead.  YouTube sizes
    // it to masthead + chip row (112px).  We hide the chip row, so it must shrink
    // to the masthead height or it paints a black ribbon over the first row.
    const frosted = document.getElementById("frosted-glass");
    if (frosted) {
      frosted.style.setProperty("height", `${Math.round(top)}px`, "important");
      frosted.style.setProperty("min-height", "0", "important");
    }

    // --- horizontal: the guide, when it is really showing ---
    // The expanded drawer (#guide, 240px) and the collapsed rail
    // (ytd-mini-guide-renderer, 72px) BOTH exist at once.  The drawer is mounted
    // but visually collapsed, so pick by an explicit visibility test on the
    // element that actually has width, preferring the wider (expanded) one.
    let left = 0;
    const guideVisible = (el) => {
      if (!el) return false;
      const r = el.getBoundingClientRect();
      const s = getComputedStyle(el);
      if (s.display === "none" || s.visibility === "hidden") return false;
      if (r.width < 40 || r.height < 100) return false;
      // the collapsed drawer still reports its width; it gets translated away
      const m = new DOMMatrixReadOnly(s.transform === "none" ? undefined : s.transform);
      if (m.m41 < -20) return false;          // pushed off-screen to the left
      if (s.opacity === "0") return false;
      return true;
    };

    const expanded = document.querySelector("#guide, tp-yt-app-drawer#guide");
    const mini = document.querySelector("ytd-mini-guide-renderer");

    if (guideVisible(expanded) && expanded.getBoundingClientRect().width >= 200) {
      left = expanded.getBoundingClientRect().right;
    } else if (guideVisible(mini)) {
      left = mini.getBoundingClientRect().right;
    } else if (guideVisible(expanded)) {
      left = expanded.getBoundingClientRect().right;
    }

    // clamp only defensively; these bounds are far wider than any real chrome
    top = Math.min(Math.max(top, 0), 200);
    left = Math.min(Math.max(left, 0), 400);

    root.style.setProperty(CSSVars.top, `${Math.round(top)}px`);
    root.style.setProperty(CSSVars.left, `${Math.round(left)}px`);

    return { top, left };
  }

  /** Re-measure when chrome changes (sidebar collapse, hover-expand, resize). */
  function watch(onChange) {
    let last = "";
    let raf = null;

    const tick = () => {
      raf = null;
      const { top, left } = measure();
      const sig = `${Math.round(top)}:${Math.round(left)}`;
      if (sig !== last) {
        last = sig;
        onChange?.({ top, left });
      }
    };

    const queue = () => {
      if (raf) return;
      raf = requestAnimationFrame(tick);
    };

    window.addEventListener("resize", queue);
    document.addEventListener("mousemove", (e) => {
      // sidebar expands on hover over the left edge
      if (e.clientX < 400) queue();
    });

    const mo = new MutationObserver(queue);
    mo.observe(document.documentElement, { attributes: true, childList: true, subtree: false });

    // a few timed re-measures while the page settles
    [0, 120, 400, 900, 1800].forEach((ms) => setTimeout(queue, ms));

    setInterval(queue, 1500);
    queue();
  }

  /** Diagnostic: dump what the page actually looks like.  Attach to window so
   *  it can be run from the console; also auto-runs and logs a compact copy. */
  function diagnose() {
    const el = (sel) => document.querySelector(sel);
    const info = (sel) => {
      const n = el(sel);
      if (!n) return `${sel.padEnd(46)} MISSING`;
      const r = n.getBoundingClientRect();
      const s = getComputedStyle(n);
      return (
        `${sel.padEnd(46)} x=${Math.round(r.x)} y=${Math.round(r.y)} ` +
        `w=${Math.round(r.width)} h=${Math.round(r.height)} pos=${s.position} ` +
        `disp=${s.display} z=${s.zIndex}`
      );
    };

    const sels = [
      "ytd-masthead",
      "#masthead-container",
      "#masthead",
      "#guide",
      "ytd-guide-renderer",
      "ytd-mini-guide-renderer",
      "#chips-wrapper",
      "ytd-feed-filter-chip-bar-renderer",
      "#primary",
      "ytd-browse",
      "#page-manager",
      "#content",
      "#ytt-root",
    ];

    const root = document.getElementById("ytt-root");
    const rs = root ? getComputedStyle(root) : null;

    const lines = [
      "=== YT Triage diagnostic ===",
      `viewport ${window.innerWidth}x${window.innerHeight} dpr=${window.devicePixelRatio}`,
      `--ytt-top=${getComputedStyle(document.documentElement).getPropertyValue("--ytt-top") || "(unset)"} ` +
        `--ytt-left=${getComputedStyle(document.documentElement).getPropertyValue("--ytt-left") || "(unset)"}`,
      "",
      ...sels.map(info),
      "",
      root
        ? `#ytt-root styles: top=${rs.top} left=${rs.left} right=${rs.right} bottom=${rs.bottom} ` +
          `position=${rs.position} z=${rs.zIndex} scrollTop=${root.scrollTop}`
        : "#ytt-root NOT PRESENT",
    ];

    // what is painted at the top-left of the first row?
    if (root) {
      const r = root.getBoundingClientRect();
      const probeX = Math.round(r.left + 40);
      const probeY = Math.round(r.top + 30);
      const under = document.elementFromPoint(probeX, probeY);
      lines.push(
        "",
        `element at (${probeX},${probeY}) — near first row: ` +
          (under ? `${under.tagName.toLowerCase()}${under.id ? "#" + under.id : ""}` : "none"),
        `  parents: ${under ? [...new Set(pathOf(under))].slice(0, 6).join(" < ") : "-"}`,
      );
    }

    const out = lines.join("\n");
    console.log(out);
    return out;
  }

  function pathOf(node) {
    const p = [];
    let n = node;
    while (n && n !== document.body && p.length < 8) {
      p.push(n.tagName ? n.tagName.toLowerCase() + (n.id ? "#" + n.id : "") : "?");
      n = n.parentElement;
    }
    return p;
  }

  window.__yttDiagnose = diagnose;
  window.__yttLayout = { measure, watch, diagnose };
})();
