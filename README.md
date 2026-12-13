# YousableTube

A calmer YouTube. Not a different video site — the same videos, with the parts that
make the place miserable removed.

**[Download the latest release](../../releases/latest)** · MIT licensed · no account, no tracking, no server.

There is no YousableTube server. Everything runs in your browser, and everything it
remembers (your Watch Later, what you've dismissed, what you've seen) is stored
locally on your machine.

---

## What it does

**On the home page**

- Replaces YouTube's recommendation feed with **five columns**, each showing a
  different slice of what's happening:
  - **World news**
  - **Sci & tech**
  - **Nature & history**
  - **Art & music**
  - **YouTube popular** — a blend of several countries' most-popular charts, so it
    isn't one country's taste
- Content comes from **Hacker News and Lobsters front pages** (ranked by human
  votes), **sampled topics** from a broad pool, and the popular charts. None of it
  comes from YouTube's recommender.
- Refreshes **once a day**, then serves from cache, so it opens instantly.
  If you don't open YouTube for a week, nothing is fetched.
- Videos you've actually **seen** drop out, unless they're still near the top of
  their column.

**Removed everywhere**

- **No Shorts.** Not in the feed, not in the sidebar, not on search.
- **No subscription feed.**
- **No chip row** (the "All / Music / Gaming" bar).
- **No recommendation sidebar** on video pages, no end-screen overlay, no
  autoplay card. You watch the video you chose, then it stops.

**Interaction**

| Action | Result |
|---|---|
| Left-click | Watch the video |
| Middle-click | Save to Watch Later (middle-click again to remove) |
| **Right-click** | Remove permanently, instantly, no dialog |
| Right-click + drag | Remove a whole sweep |
| Shift + left-drag | Also sweeps for removal |

Plain left-drag does nothing, so you can't delete something by accident while
trying to click it.

**Search**

- Sorted **newest first**, always — not YouTube's default "relevance", which buries
  fresh videos under years-old popular ones.

**Library button**

Watch Later, subscriptions, history, liked videos, playlists, account settings.
These open YouTube's own pages; the home feed and recommendations stay removed.

**Watch Later**

One saved video is promoted into position 3 of each column, once per day, marked
so you know why it's there. Right-click a promoted video and it leaves Watch Later
too.

---

## Install

YousableTube is not on the Chrome Web Store — YouTube actively removes extensions
that change its feed, so a store listing would be temporary. Install it manually:

1. Download the latest release and unzip it somewhere permanent.
2. Go to `chrome://extensions` (or `brave://extensions`, `edge://extensions`).
3. Turn on **Developer mode** (top right).
4. Click **Load unpacked** and choose the unzipped folder.
5. Open YouTube.

Updates are manual: download the new release, replace the folder, click the reload
icon on the extension card.

## The API key (optional)

Two features need a free Google API key:

- the **YouTube popular** column
- **newest-first search** on search pages

Everything else works without it.

1. Go to [console.cloud.google.com/apis/credentials](https://console.cloud.google.com/apis/credentials)
2. Create a project, then enable **YouTube Data API v3** under *APIs & Services → Library*.
3. *Credentials → Create credentials → API key*. Copy it.
4. Click the YousableTube icon in your toolbar and paste it in.

The free quota is 10,000 units per day. This uses roughly 600–700 of those on a
build day, so it won't run out.

**Restrict the key** before sharing it. In the console, edit the key and set
*Application restrictions → HTTP referrers*, adding `*://*.youtube.com/*`. That
makes it useless anywhere but a browser on YouTube.

## Permissions, and why

| Permission | Why |
|---|---|
| `storage` | To remember your Watch Later, mutes and seen items, locally. |
| `scripting`, `tabs` | The layout diagnostic, and finding your YouTube tab. |
| `youtube.com` | The entire point. |
| `googleapis.com` | The optional popular-chart column. |
| `hn.algolia.com`, `lobste.rs` | Human-voted headlines for the feed. |
| `en.wikipedia.org` | Random article titles, for genuinely unknown subjects. |

No analytics, no tracking, no telemetry, no remote code. Nothing is sent anywhere
except those hosts, from your own browser.

## Privacy

- Your API key is stored in your browser's extension storage. It is only ever sent
  to Google's API.
- What you watch, dismiss and save never leaves your machine.
- There is no account and no sign-in.

## Known limitations

- **This scrapes and shapes YouTube's own pages.** YouTube changes them regularly.
  When something breaks, it usually breaks visibly and loudly.
- **It can't change what YouTube recommends** — it doesn't read the recommendation
  feed at all. It replaces it.
- **Search pagination is not implemented.** You get the first page of results.
- **Watch Later is local**, not YouTube's real Watch Later. The two are separate.
- **Region blending costs 6 API units per day.** If the quota is exhausted the
  column empties rather than showing something fake.
- **Not tested on every Chromium build.** Reported working on Chromium and Brave on
  Linux. Firefox is not supported (different extension API).

## Development

No build step. Edit the files, press the reload icon on `chrome://extensions`, and
refresh YouTube.

```
manifest.json     extension definition
content.js        the home feed, interaction, library, boot
snapshot.js       daily snapshot: columns, dedupe, seen-filtering, region blend
search.js         newest-first search
suggestions.js    strips watch-page recommendations
watchlater.js     Watch Later list and daily promotion
seen.js           visibility tracking ("actually saw it")
layout.js         measures YouTube's chrome for positioning
random.js         the sampled-topic pool
style.css         all styling
popup.html/js     toolbar settings page
```

Each file is plain JavaScript with no dependencies and no bundler. The only build
artefact is the release zip.

## Licence

MIT. See `LICENSE`.
