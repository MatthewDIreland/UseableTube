/* YousableTube — popup
 * Settings, Watch Later list and mute lists.  See popup.html.
 */

const STORE_KEY = "ytt_state_v1";
const WL_KEY = "ytt_watchlater_v1";
const API_KEY = "ytt_api_key";

function el(tag, cls, text) {
  const e = document.createElement(tag);
  if (cls) e.className = cls;
  if (text != null) e.textContent = text;
  return e;
}

function mask(k) {
  if (!k) return "";
  return k.length <= 10 ? "••••" : k.slice(0, 4) + "••••••••" + k.slice(-4);
}

// ------------------------------------------------------------------ api key

chrome.storage.local.get({ [API_KEY]: "" }, (x) => {
  const k = x[API_KEY] || "";
  document.getElementById("keystate").textContent = k ? "saved" : "";
  document.getElementById("keystatus").textContent = k
    ? `A key is saved (${mask(k)}).`
    : "";
});

document.getElementById("savekey").onclick = () => {
  const input = document.getElementById("apikey");
  const v = (input.value || "").trim();
  const st = document.getElementById("keystatus");
  if (!v) {
    st.style.color = "#e0b050";
    st.textContent = "Nothing to save.";
    return;
  }
  if (!/^AIza[0-9A-Za-z_-]{20,}$/.test(v)) {
    st.style.color = "#e0b050";
    st.textContent = "That does not look like a Google key (they start with AIza). Saving anyway.";
  } else {
    st.style.color = "#7bd88f";
  }
  chrome.storage.local.set({ [API_KEY]: v }, () => {
    input.value = "";
    document.getElementById("keystate").textContent = "saved";
    st.style.color = "#7bd88f";
    st.textContent = `Saved (${mask(v)}). Reload YouTube to apply.`;
  });
};

document.getElementById("clearkey").onclick = () => {
  chrome.storage.local.set({ [API_KEY]: "" }, () => {
    document.getElementById("apikey").value = "";
    document.getElementById("keystate").textContent = "";
    document.getElementById("keystatus").textContent = "Key cleared.";
  });
};

// ------------------------------------------------------------------ lists

function render(state) {
  // ---- watch later ----
  chrome.storage.local.get({ [WL_KEY]: {} }, (wx) => {
    const wl = wx[WL_KEY] || {};
    const entries = Object.values(wl).sort((a, b) => (b.added || 0) - (a.added || 0));
    const wlEl = document.getElementById("wllist");
    wlEl.innerHTML = "";
    document.getElementById("wlcount").textContent = entries.length ? `(${entries.length})` : "";
    if (!entries.length) {
      wlEl.appendChild(el("div", "empty", "nothing saved"));
    } else {
      for (const c of entries.slice(0, 30)) {
        const row = el("div", "row");
        const a = el("span");
        const link = el("a", null, c.title || c.id);
        link.href = `/watch?v=${c.id}`;
        link.target = "_blank";
        link.style.cssText = "color:#cfe2ff;text-decoration:none";
        a.appendChild(link);
        row.appendChild(a);
        const b = el("button", null, "remove");
        b.onclick = () => {
          chrome.storage.local.get({ [WL_KEY]: {} }, (y) => {
            const w = y[WL_KEY] || {};
            delete w[c.id];
            chrome.storage.local.set({ [WL_KEY]: w }, () => render(state));
          });
        };
        row.appendChild(b);
        wlEl.appendChild(row);
      }
    }
  });

  // ---- muted topics ----
  const topics = document.getElementById("topics");
  topics.innerHTML = "";
  const tEntries = Object.entries(state.mutedTopics || {}).sort(
    (a, b) => (b[1].weight || 0) - (a[1].weight || 0),
  );
  document.getElementById("topiccount").textContent = tEntries.length ? `(${tEntries.length})` : "";
  if (!tEntries.length) {
    topics.appendChild(el("div", "empty", "none"));
  } else {
    for (const [phrase, info] of tEntries) {
      const row = el("div", "row");
      const label = el("span", null, phrase);
      label.title = phrase;
      row.appendChild(label);
      const b = el("button", null, "unmute");
      b.onclick = () => {
        delete state.mutedTopics[phrase];
        chrome.storage.local.set({ [STORE_KEY]: state }, () => render(state));
      };
      row.appendChild(b);
      topics.appendChild(row);
    }
  }

  // ---- muted channels ----
  const chans = document.getElementById("chans");
  chans.innerHTML = "";
  const cEntries = Object.entries(state.mutedChannels || {});
  document.getElementById("chancount").textContent = cEntries.length ? `(${cEntries.length})` : "";
  if (!cEntries.length) {
    chans.appendChild(el("div", "empty", "none"));
  } else {
    for (const [id, info] of cEntries) {
      const row = el("div", "row");
      const label = el("span", null, info.name || id);
      label.title = id;
      row.appendChild(label);
      const b = el("button", null, "unmute");
      b.onclick = () => {
        delete state.mutedChannels[id];
        chrome.storage.local.set({ [STORE_KEY]: state }, () => render(state));
      };
      row.appendChild(b);
      chans.appendChild(row);
    }
  }

  const hidden = Object.keys(state.hiddenVideos || {}).length;
  document.getElementById("stats").textContent =
    `${hidden} videos removed · ${state.stats?.dismissed || 0} swept total`;
}

document.getElementById("wipe").onclick = () => {
  if (!confirm("Reset all YousableTube settings, mute lists and Watch Later?")) return;
  const fresh = {
    hiddenVideos: {},
    mutedChannels: {},
    mutedTopics: {},
    seen: {},
    stats: { dismissed: 0, shown: 0 },
  };
  chrome.storage.local.set(
    { [STORE_KEY]: fresh, [WL_KEY]: {}, ytt_snapshot_v1: null, ytt_seen_v1: {} },
    () => render(fresh),
  );
};

chrome.storage.local.get([STORE_KEY], (res) => {
  render(res[STORE_KEY] || { hiddenVideos: {}, mutedChannels: {}, mutedTopics: {} });
});
