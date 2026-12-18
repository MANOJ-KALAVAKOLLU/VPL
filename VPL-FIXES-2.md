# VPL — round 2: countdown card, pick clock, list rows, header, dashboard

All five issues were reproduced first (new `test/countdown.js` for #1, extended `test/hub.js` for #3/#5,
`test/panels.js` for #4) and then fixed. Regression suites were re-run at **320×607** and **390×844**.

---

## 1. The price/timer card disappeared during the countdown — **root cause found**

**Reproduced** (`test/countdown.js`, sampling `#pricePanel` every 200 ms through a 20 s window):

```
t     clock  rect                                   styleH varH  hint
14.9    6    {t:187,b:253,l:8,r:312,w:304,h:66}      66px  66px  Opponent leading — tap to bid
15.4    5    {t:592,b:607,l:63,r:320,w:257,h:15}     15px  66px  Opponent leading — tap to bid   <-- card gone
16.9    4    {… h:15}                                15px  66px
17.4    3    {t:187,b:253,l:8,r:312,w:304,h:66}      66px  66px
```
`id:"SECTION#pricePanel.pricePanel call"`, `ringWrap {t:593,b:649,h:56}` inside a 15 px box → the card collapsed to
the bottom-right corner and its contents were clipped.

**Cause** — a CSS class-name collision: the countdown added the *state* class `call` to the panel
(`setClass(panel,'call', once && !twice)`), and `.call{position:absolute;right:0;bottom:0;height:15px;…}` (the rule
for the status line) therefore also matched the panel itself. So during "Going once!" (5 s→3 s) the whole card became
a 15 px absolutely-positioned box ✗ and it recovered at 3 s when the class was removed.

**Fix** (`public/index.html`)
* the panel state class is renamed `call` → **`count`** (`:1216,1225,1231`) and the ring rule follows
  (`.pricePanel.count .ringArc`, `:110`);
* the status element's rules are now id-scoped (`#call{…}`, `#call[hidden]{…}`, `:103-104`) so no state class can
  ever collide with it again.

**Retest** `node test/countdown.js --full` — for each of 2 viewports (320×607, 390×844) × 2 reduced-motion modes ×
4 panel states (none / Squads / Unsold / Chat) it samples a **full 20 s → 0** countdown and asserts: the card's rect
never moves (top/left/width/height within 1 px), the card and its price/status/ring children are always fully inside
the viewport, the panel itself never carries an animation (`animationName === 'none'`) and samples exist with the clock
≤ 5 s. `live.js` also still passes (it waits for `classList.contains('count')` now).

Only the ring (`heartbeat` scale in the last 3 s) and the number animate, exactly as asked.

## 2. Pick phase: 30 s per pick, then auto-pick the cheapest eligible player

* **Server** (`server.js`): `VPL_PICK_MS` (default **30000**), `armPick(i)` starts the clock for whoever holds the
  turn, `autoPick(i)` takes the **cheapest eligible** player (`fits()` + lowest base) at base price, logs it with
  `auto: true` and alternates the turn; the clock is re-armed on every turn change (pick, rejoin, disconnect) and
  cleared on finish/reset. The view exposes `pickLeft` / `pickDuration`.
* **Offline captain**: the clock runs for whoever holds the turn regardless of connectivity, so an offline captain is
  still picked for (and if the *other* captain can pick, the turn moves there first — the auction never waits).
* **Client** (`public/index.html`): BID is **hidden** in the pick phase (`renderDock` hides `#bidBtn`) and the dock +
  `#pickTimer` show `Auto-pick in Ns` (live via `tick()`), while the picker keeps the tappable list
  (`#pickList`, base price, 48 px rows).
* **Retest** `node test/qa-server.js pickclock` — the turn goes to the captain who can still pick, the clock is
  exposed, the cheapest eligible player is auto-picked at base with `auto:true`, and an **offline** captain is
  auto-picked for without ever coming back. UI side: `qa-ui.js` scenario 3 and `ui320.js` assert the hidden BID plus
  the visible `Auto-pick in Ns` clock.

## 3. Player list: two-line rows, single scrollable tab/chip rows, no sideways scroll

* Rows are now two lines: line 1 = ★ button + **full name** (wraps instead of ellipsis, never truncated) + status chip;
  line 2 = role chip + `Base ₹…` (or `₹paid (base ₹…)` once sold) + `Foreign` when relevant.
* Tabs and role chips are each **one horizontally scrollable row** (`flex-wrap:nowrap; overflow-x:auto`), and the page
  itself never scrolls sideways (`document.documentElement.scrollWidth <= innerWidth`).
* **Retest** `node test/hub.js` — asserts the name line sits above the meta line, the name is not clipped, line 2
  carries role+price+status, all tabs share one row, all chips share one row, both rows scroll, and
  `scrollWidth <= innerWidth` with the hub open at 320×607/390×844.

## 4. Header: title, round, Live + 44 px Players/Pause icons; Install moved to the lobby

* The top bar is now `VPL · R1 · 12 left · ~4 min` + `Live` + two **44 px icon buttons** (👥 Players, ⏸ Pause, the
  latter with a tiny count badge when only one pause is left, greyed when spent) + `Cancel` only when cancellation is
  available.
* **Install** is out of the header and lives in the lobby card instead (`#installBtn`, shown only when the browser
  offers installation, 44 px+ target, still `📲 Install the app`).
* **Retest** `test/panels.js` now checks header icons at **44 px** and every other control at ≥48 px (24 combinations),
  `ui360.js` asserts Install is in the lobby and not the header, `hub.js` checks the 44 px star/icon targets.

## 5. Teams dashboard: cards stacked

* The dashboard's two team cards are stacked one per row (full width) instead of side by side, so no value is cut off.
* **Retest** `hub.js` asserts both cards are stacked (same left edge, different top, equal width) and that no
  `.dashRow` value is clipped (`scrollWidth <= clientWidth`).

## 5b. Two regressions this round's own tests caught (both fixed)

| Regression | Caught by | Fix |
| --- | --- | --- |
| Scoping the status element to `#call` made that id rule outrank `.pricePanel.twice .call{color:#ff8f8f}`, so "Going twice!" stayed orange: `callColor:"rgb(255, 179, 71)"` instead of `rgb(255, 143, 143)` | `live.js` step 4 ("ring keeps depleting and turns red") | the override is now `.pricePanel.twice #call{…}` (`index.html:105`) |
| The lobby (extra Install button + the new compact spacing) pushed the identity form 3 px past the 320×568 viewport: `{t:68,b:571}` | `qa-ui.js` scenario 1 ("identity form fits") | tighter lobby spacing in the short-portrait block (`.lobbyCard{gap:4px;padding-top:2px}`) |

---

## 6. Verification (320×607 and 390×844)

| Suite | Result |
| --- | --- |
| `node test/countdown.js --full` | **COUNTDOWN OK** — 16/16 combinations (2 viewports × reduced-motion on/off × 4 panel states), each sampling a full 20 s → 0: the card's rect never moves, price/status/ring always inside it and inside the viewport, the panel itself never animates (only the ring arc + number), samples reach ≤1 s |
| `node test/panels.js` | **PANELS OK — 519/519 checks** (4 viewports: 320×607, 320×568, 360×640, 390×844; live + paused × 4 panel states; header icons 44 px, other controls ≥48 px; identical panel heights per viewport `190/221/419`) |
| `node test/qa-server.js` (14 sections, incl. new `pickclock`) | **QA SERVER OK** |
| `node test/hub.js` | **EXIT 0** — 40 rows, alphabetical upcoming, two-line rows, single scrollable tab/chip rows, no sideways scroll, stacked dashboard with nothing clipped, star + alert, 44/48 px targets at 320×607 |
| `node test/ui320.js` | **UI320 OK** — 320×610 live + pick + done; the pick dock shows the hint with **BID hidden** and the 30 s auto-pick clock |
| `node test/ui360.js` | **UI360 OK** (install in the lobby, 44 px pause icon, Resume on the big button, 3-2-1) |
| `node test/live.js` | **LIVE STEP 8 OK** (320×610 + 390×844, steps 1–8, incl. the countdown colour/ring checks) |
| `node test/qa-ui.js all` | **QA UI OK** (identity/live/pick/done at 5–6 viewports incl. 320×607, keyboard, wake lock, reconnect, SW, restart) |
| `node test/sim.js` · `pwa.js` · `card.js` · `browser.js` · `admin.js` | **TASK1 · TASK5 · TASK4 · TASK5 BROWSER · TASK2 OK** |

First load after this round: **54.3 KB** of the 100 KB budget (was 48.7 KB before the hub/dashboard/header work).

## 7. Notes / not testable

* The 44 px header icons are deliberately below the earlier "48 px targets" rule — that is the explicit request for
  this round; every other control is still verified at ≥48 px.
* The 30 s pick clock is exercised with short values in tests (`VPL_PICK_MS`) and disabled (`0`) in the layout suites
  used to be deterministic; the app default is 30 000 ms.
* Still not testable here: real-device 60 fps, real Screen Wake Lock, soft keyboard/notch, iOS share/install, and
  `test/db.js` (needs `DATABASE_URL`).
* Host note: one `qa-ui.js` run aborted with the Windows V8 abort code `0xC0000409` (no assertion involved, after two
  scenarios had already passed); the immediate re-run finished **QA UI OK**. Same one-off was seen once in the previous
  round and never reproduced.
* The countdown suite samples the live clock, so a lot that ends mid-window is handled by auditing the lot that
  actually shows a countdown; the price card does still sit under the player card, so it shifts a few pixels *when a
  new player loads* (facts content), never during a countdown.
