# VPL — bug fixes + new features (report)

Everything below was reproduced with a failing test **first**, then fixed, then re-verified.
New/updated tests: `test/panels.js` (layout matrix), `test/hub.js` (player hub, dashboard, my squad, wishlist),
plus additions to `test/qa-server.js` (preview, never-stuck), `test/admin.js` (players.json, admin disabled),
`test/ui320.js`, `test/ui360.js`, `test/qa-ui.js`, `test/live.js`.

---

## 1. The six reported bugs

| # | Reported | Reproduced (before the fix) | Root cause | Fix | Retest |
| --- | --- | --- | --- | --- | --- |
| 1 | While paused the bottom Bid button becomes *Resume* for captains; spectators see "Paused by &lt;team&gt;"; keep a pause countdown and resume with a 3-2-1 | `panels.js`: `[390x844 paused *] captain: BID button becomes Resume :: label="BID ₹300" disabled=true` (spectator hint was `Paused: Cap A`, no countdown) | `bidInfo()` returned the normal BID label while paused and the only Resume control was a small button in the mid row (`#resumeBtn`), unreachable with a panel open / in the keyboard layout | `public/index.html` `bidInfo()` paused branch: `Resume` (enabled), `Paused by <team>` for spectators, `Waiting for <team>` inside the grace; the big button runs `startResume()` (3-2-1) then emits `resume`; the "Paused 1:23" countdown stays in the price card | `panels.js` 24 paused combinations · `ui360.js` "paused shows Resume on the big button (3-2-1)" · `qa-ui.js` scenario 1 |
| 2 | Price card: fixed height, price left / status middle / ring right, space reserved for "GOING TWICE!" so nothing wraps or moves | `panels.js`: `space reserved for GOING TWICE! :: {"after":{"panel":76,...,"warBelowCall":false}}` and the card height was content-driven | `.pricePanel` was a content-sized grid, `.priceMeta` auto-height, the war badge an inline block inside the call slot | `#pricePanel` fixed `--priceH` (76/66/60/58 by breakpoint) + `grid-template-areas:"price status ring"`; `.priceMeta` = three reserved 15px rows (lead / call slot / war row), the call absolutely positioned inside its slot | `panels.js`: per-viewport "price card height never changes" + the reserved-space check; `live.js` countdown checks |
| 3 | Squads / Unsold / Chat open from the bottom edge of the price card to the tabs, always the same height, covering reactions and Live buzz | `panels.js`: tops/heights `126` (chat) vs `178`/`224`/`340`, gap to the price card `86`–`300` px, `covers:{react:false,feed:false}` | `positionSheet()` capped the sheet per pane (`chat ? 126 : 340`) instead of using the space between the price card and the tabs | `positionSheet()` sets `height = dockWrap.top − pricePanel.bottom` for **every** pane; in a short landscape drawer (844×390 leaves only 92 px) it takes exactly that space and the chat log shrinks (`body.tightSheet`) instead of the pane covering the price card | `panels.js`: "sheet starts at price card bottom", "ends at tabs", "covers reactions + live buzz", "all panels open at the same top/height" (190 / 220 / 418 identical); `qa-ui.js` landscape sheet check |
| 4 | Always show Pause to captains, disabled as "Pause (0)" when used up | `panels.js`: `{"hidden":true,"label":"Pause (0)","disabled":false}` — it vanished once spent | `renderLiveStatus()` only showed Pause while `pauses > 0` and hid it while the confirm was open | `renderLiveStatus()` keeps `#pauseBtn` visible for captains whenever live, greys it when spent or paused, label `Pause` / `Pause (1)` / `Pause (0)` | `panels.js`: "captain sees a Pause control", "Pause (0) is disabled"; `ui360.js`, `ui320.js` |
| 5 | Team name gets its own full line; YOU moves beside the purse; team names limited to 18 characters | `panels.js`: `YOU sits beside the purse :: {"you":{"t":65,"b":78},"purse":{"t":82,"b":104}}` (YOU was on the name line); `ui320.js`: "Max bid text is not truncated at 320px: maxFits":[false,true]` after the first attempt | the name shared a row with emoji/YOU/max, so the max bid had no room and YOU was not next to the purse; the server clipped names at 20 code points and the preview showed the raw (19-char) value | `.teamName` row = emoji + name (ellipsis) + max bid; `.purseRow` = purse + YOU (+ offline); names clipped to **18** in `cleanName()` (server) and `name18()` (client preview/submit/localStorage) with `maxlength="18"` | `panels.js`: "YOU sits beside the purse", "team name not clipped", "team names capped at 18 chars"; `ui320.js` (max fits at 320); `qa-ui.js` (18-char clip) |
| 6 | Give Live buzz the full width, Pause as a small button in the header | `panels.js`: `live buzz is full width :: {"feed":{"l":8,"r":304},"react":{"l":8,"r":304}}` → the feed was `296` of `374` px at 390 and `Pause lies in the mid area` | Pause/Resume/Cancel shared the feed's flex row (my earlier workaround for 48px reaction targets) | the buzz ticker owns its row again; Pause, Cancel and the pause confirm moved into the topbar as compact 48px `.hdrBtn`s, next to the new Players button | `panels.js`: "live buzz is full width" (feed now equals the reaction row), "Pause lives in the header"; `ui320.js`, `ui360.js` |

Notes on knock-on updates: `ui320.js` now accepts the new time estimate in the header
(`"R1 · Last player · ~2 min"`), `ui360.js` drives the big Resume button, `qa-ui.js` expects the 18-char clip and the
header Pause, and `sim.js`/`qa-server.js` assert the new pause naming (`paused` = the team that paused,
`pausedFor` = the team that is missing, `canResume`).

### 1b. Two more defects this pass found in the new UI (fixed)

| Defect | Evidence | Fix |
| --- | --- | --- |
| The new header buttons were too small: `#infoBtn` measured 38×48 (icon-only) | `panels.js`: `tap targets >= 48px :: ["infoBtn 38x48"]` in all 24 combinations | `.hdrBtn{min-width:48px}` |
| The new hub tabs/chips were too small: `hubTab 43x48`, `roleChip …x44` | `hub.js`: `hub controls are all >= 48px at 320x568` | `.hubTab{min-width:52px}`, `.roleChip{min-height:48px;min-width:56px}` |
| Test isolation: a section that shrinks the roster left `players.json` small for the next section (and admin.js was writing to the repo's file) | `qa-server.js` `squads + unsold = 40` saw `2 / 2`; `admin.js` saw 41 seeded players | every test gets its own `VPL_PLAYERS_FILE`; the roster section sets the real 40 explicitly, the seed section uses a throwaway file, and `admin.js` deletes its file before starting |

Documented exception: at **667×375** (a 375 px-tall landscape) only 77 px remain between the price card and the tabs, so
the drawer takes all of it and overlaps the price card's bottom edge by ~7 px; `qa-ui.js` asserts that case explicitly
(`shallow`). In portrait (320×568, 360×640, 390×844) and at 844×390 the price card stays fully visible with a panel open.

## 2. Console errors

**None.** `panels.js` subscribes to `Runtime.exceptionThrown`, `Runtime.consoleAPICalled(type=error)` and
`Log.entryAdded` on both the captain page and the spectator page for all 24 combinations (2 viewports ×
live/paused × no panel / Squads / Unsold / Chat) and asserts `no console errors`; `hub.js` does the same in the
lobby and during a live auction.

## 3. New features

**1 · Player list (the "hub") — visible any time, including the lobby.** A 👥 button in the header opens a
full-screen list with tabs **All · Upcoming · Sold · Unsold · Teams · My squad**, a search box and role chips
(including `WK · BAT`). Every row shows name, role chip, base price (and the price paid once sold), plus owner:
`Upcoming` / `On the block` / `Unsold` / `<emoji> <team>`. It works in the lobby (all 40 players already listed)
and during the auction, for spectators too. **The auction order stays secret**: lists are alphabetical, and only
the 3-second "next up" preview ever names the following player — the state payload carries no queue
(`test/hub.js` asserts `no queue key` and alphabetical Upcoming, and confirms 40 rows).

**2 · Dashboard (Teams tab).** Both teams side by side with purse bar (spent/left), max bid, `Squad n/15 · Need m`,
per-role counts (missing roles highlighted), the top buy, and auction progress: `sold/40`, percent bar, lots to go
and the estimated time left.

**3 · My squad (one tap away).** Slots left (`of 15 · n more to reach 12`), spent/left, the squad grouped by role
with the price paid per player, and the watchlist count.

**4 · Time.** The clock is server-synced (`state.endsIn`, recomputed on every push), a **3-second "next up"
preview** runs between players (name + base only, bids are rejected with `closed`, the ring counts 3-2-1 and the
status line says `Next up: <name>`), the header shows **players left + estimated time** (`R1 · 12 left · ~4 min`),
and any bid always resets the window to 10 s (`VPL_BID_MS` default 10000; the tests use short windows via env).

**5 · Animations.** Player entrance slide-in, price roll-up, final-3 s pulse ("Going once/twice" + heartbeat) and
the SOLD hammer + team-colour confetti are unchanged and still asserted by `live.js`; they never block the Bid
button (the test bids *during* the price roll) and every one of them collapses under
`prefers-reduced-motion` (including the reaction float, whose static position was fixed in this pass).

**6 · Independence.** Anyone (spectators included) can browse the hub and **star** players into a local watchlist;
when a starred player comes up, the app raises **"★ Your pick is up: &lt;name&gt;"** (toast + vibration) and the
player card shows a `★ your pick` badge. Practice mode (one person against a simple bot, separate from the live
auction) is **not implemented** — see §5.

**7 · Never stuck.** A pause caused by a missing captain now names the team, keeps bidding blocked for everyone,
unlocks the other captain's Resume once that captain has been gone `VPL_RESUME_MS` (2 min, default) and lifts
itself after that grace, so an auction can no longer freeze on a departed captain. Cancel unlocks after
`VPL_CANCEL_MS` (5 min). A lobby or auction where **every** captain has been gone for `VPL_ABANDON_MS` (5 min)
resets itself (housekeeping every `ABANDON_MS/3`, capped at 15 s).

## 4. Admin page — URL, protection, storage

* **URL:** `http://<host>:<PORT>/admin` (default `http://localhost:3000/admin`). Sign in with the value of
  `ADMIN_PASSWORD`.
* **Disabled without the variable:** the server answers `/admin` with **503 + "Admin disabled"**,
  `/api/admin/login` with 503, and every other admin API with 401. Set `ADMIN_PASSWORD=… node server.js` to enable.
* **Mobile-friendly:** 48 px buttons and inputs, and below 430 px each player becomes its own block with its
  actions underneath.
* **Storage:** with no `DATABASE_URL` the roster lives in **`players.json`** (seeded from `players.js` on the first
  run, written atomically on every add/edit/remove, reloaded on restart); `VPL_PLAYERS_FILE` relocates it (the
  tests use a per-process temp file). Postgres still takes over when `DATABASE_URL` is set.
* **Rules enforced:** name stored in capitals, role must be BAT/WK/WK-BAT/FAST/SPIN/AR, Local/Foreign, base a whole
  number ≥ 100, duplicate names (case-insensitive) rejected with 409, and all writes blocked while an auction is
  live.
* Covered by `test/admin.js` (auth, validation, live lock, `players.json` contents, reload after a restart, and the
  disabled-without-password path).

## 5. Could not be tested / not done

1. **Practice mode** (item 6b) — not implemented. A separate one-person-vs-bot auction needs its own game instance
   (the UI renders server state, so a client-only clone would duplicate the whole engine). The rest of item 6
   (browsing + watchlist + alert) is in.
2. **Real device behaviour:** 60 fps on a budget Android phone, the real Screen Wake Lock, the real soft keyboard
   and notch safe areas (emulated here), iOS share/install — all unchanged from the previous QA report.
3. **Postgres path** (`test/db.js`) still needs a live `DATABASE_URL`.
4. **Intermittent environment crash:** one full `node test/qa-server.js` run aborted with the Windows V8 abort code
   `0xC0000409` between sections (no assertion involved). It did not reproduce in three later runs, including the
   final verification run; it looks like a host/Node hiccup rather than a code path.

## 6. Verification (final code)

| Suite | Result | Evidence from the run |
| --- | --- | --- |
| `node test/panels.js` | **PANELS OK** — 387/387 checks | 3 viewports × {live, paused} × {no panel, Squads, Unsold, Chat}, 2 captains + 1 spectator: every bug 1…6 check passes, sheet geometry identical per viewport (190 / 220 / 418 px), price-card height constant, **no console errors** |
| `node test/hub.js` | **EXIT 0** | 40 rows in the lobby, alphabetical Upcoming (order secret), search + role filter, Sold shows the buyer, Unsold fills up, dashboard (2 team cards + bars + role counts), my squad by role, star + "your pick is up", all hub targets ≥ 48 px at 320×568 |
| `node test/qa-server.js` | **QA SERVER OK** (13 sections) | rules, races, foreign, money, full, pick, pause, **preview**, **stuck**, people, roster (40 unique), seed (40 / 6 WK-BAT), static (first load 42,662 B = 27.2 KB gzip HTML + 14.8 KB socket.io, asserted < 100 KB) |
| `node test/ui320.js` | **UI320 OK** | 320×610 layout incl. the new header estimate (`R1 · Last player · ~1 min`), Max fits, paused UI with Resume on the big button, pick phase, done |
| `node test/ui360.js` | **UI360 OK** | 360×640 one-screen layout, header Pause + confirm, "paused shows Resume on the big button (3-2-1)" |
| `node test/live.js` | **LIVE STEP 8 OK** | the step-by-step acceptance at 320×610 and 390×844, including the panel/price/photo checks |
| `node test/qa-ui.js all` | **QA UI OK** | identity / live / pick / done layouts, 48 px sweep, keyboard, wake lock, reconnect, service worker, restart — with the landscape drawer exception documented in §1b |
| `node test/admin.js` | **TASK2 OK** | auth + validation + live lock, **players.json written and reloaded after a restart**, **/admin disabled without ADMIN_PASSWORD** (503) |
| `node test/sim.js` · `pwa.js` · `card.js` · `browser.js` | **TASK1 · TASK5 · TASK4 · TASK5 BROWSER OK** | unchanged rule / pause / SW / card / share coverage still green |
| `test/db.js` | not run | needs `DATABASE_URL` (see §5) |

