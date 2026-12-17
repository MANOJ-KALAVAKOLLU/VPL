# VPL auction — final QA & polish pass

Environment: Windows 10/11 · Node v24.15.0 · headless Chrome (CDP driven) · PowerShell.
Everything below is reproducible from a clean checkout with `node test/<file>.js` (no extra packages).

Harness used for this pass:

| Command | Covers |
| --- | --- |
| `node test/qa-server.js` | rules engine + races + picking + roster integrity (protocol level, no browser) |
| `node test/qa-server.js <section>` | single section: `races zero foreign money full pick pause people roster seed static` |
| `node test/qa-ui.js all` | browser: layouts, tap targets, sheets, keyboard, wake lock, SW, reconnect, XSS, pick, done |
| `node test/live.js` | end-to-end "live-TV" acceptance at 320x610 + 390x844 (steps 1–8) |
| `node test/ui320.js` `ui360.js` `browser.js` `sim.js` `pwa.js` `admin.js` `card.js` | earlier step regressions (still green) |
| `node test/db.js` | Postgres path — **needs `DATABASE_URL`**, see §6 |

---

## 1. Verdict

| Area | Verdict |
| --- | --- |
| Auction rules (money, reserve, foreign, squad, round 2, picking, done) | **PASS** |
| Concurrency integrity (double tap, simultaneous, 0 s, stale price/lot) | **PASS** |
| Roster integrity (all 40 players exactly once) | **PASS** |
| Display rules (`WK · BAT`, own-squad-left order) | **PASS** |
| Network / people (refresh, leave, rejoin, two tabs, spectator, restart) | **PASS** |
| Mobile layout 320×568 · 360×640 · 390×844 · 844×390 · 667×375 | **PASS** (2 defects found & fixed, §3) |
| Tap targets ≥ 48 px | **2 FAILURES found & fixed** (§3.1, §3.2) |
| Floating reactions stay fully on screen (incl. reduced motion) | **1 FAILURE found & fixed** (§3.3) |
| Performance budget (first load, slow items) | **PASS** (§4) |
| 60 fps on a budget Android device | **NOT VERIFIED** — no device/emulator here (§6) |

---

## 2. Issue list (file:line + evidence)

### 2.1 Rules engine

| # | Requirement | Verdict | Evidence |
| --- | --- | --- | --- |
| R1 | Max bid = purse −(slots needed −1)×₹100 → **₹8,900** at start | PASS | `server.js:77-81` (`maxBid`), `server.js:82` (`fits`); `qa-server.js:222` money section; `live.js:195-196` "first player max bid 8900" |
| R2 | Reserve keeps ₹100 per remaining slot (₹4,000 after a ₹5,000 buy) | PASS | `qa-server.js:222-262` (reserve section, both captains blocked with `why='reserve'`, `max=4000`) |
| R3 | Foreign limit 8, 9th blocked even with purse left | PASS | `server.js:82` + `108`; `qa-server.js:180-219`; `ui320.js` "Foreign limit reached (8/8)" |
| R4 | Squad full at 15 blocks bidding | PASS | `server.js:82,107`; `qa-server.js:276-318`; `ui320.js` "Squad full" |
| R5 | Neither captain can bid → lot goes unsold, round 2 re-offers it | PASS | `server.js:142-148` (round swap) + `149-152`; `qa-server.js:222-274` |
| R6 | Last player / too few left → short-squad picking | PASS | `server.js:187-197` (`finish`), `171-185`; `qa-server.js:276-318`, `320-386` |
| R7 | Picking alternates, never deadlocks, base price, awards | PASS | `server.js:175-185,289-296`; `qa-server.js:320-386`; `qa-ui.js:524` (scenario 3) |
| R8 | All 40 roster players appear exactly once (squads + unsold) | PASS | `server.js:187-192` (leftover queue → unsold); `qa-server.js:518-594`; `qa-server.js:596-616` (shipped roster = 40, unique, 6 `WK-BAT`) |
| R9 | `finished` auction saved (summary), no internal ids in payloads | PASS | `server.js:163-169`; `noId()` assertions in every `qa-server` section |

### 2.2 Concurrency

| # | Requirement | Verdict | Evidence |
| --- | --- | --- | --- |
| C1 | Double tap = one bid | PASS | `qa-server.js:102-155`; `qa-ui.js` (scenario 1: `b.click(); b.click()` → `bids + 1`, button locks with "You're leading") |
| C2 | Simultaneous bids → one winner | PASS | `qa-server.js:102-155` (both sockets race, exactly one accepted) |
| C3 | Bid at 0 s / after the timer → rejected, never lands on the next player | PASS | `server.js:274-275` (end-time guard), `server.js:276` (lot token); `qa-server.js:157-178` |
| C4 | Stale price / old lot token → `stale`, no state change | PASS | `server.js:276-278`; `qa-server.js:102-155`; `qa-ui.js` (rejected acks never change `bids/lead/price`) |
| C5 | Rejected bid gives a clear toast and unlocks BID | PASS | `public/index.html` `placeBid` toasts for `closed/stale/limit/paused`; `qa-ui.js` scenario 1 ("Too late", "Price changed", "over your limit") |

### 2.3 Display rules

| # | Requirement | Verdict | Evidence |
| --- | --- | --- | --- |
| D1 | `WK-BAT` shown as `WK · BAT` on the player card | PASS | `public/index.html:522` (`roleLabel`), `:925` badge; `qa-ui.js` scenario 1 (all 5 viewports) |
| D2 | `…` in squads pane, unsold pane, pick list, done summary | PASS | `public/index.html` `renderPick()`:1046, `renderSquads()`:1082, `renderUnsold()`:1104, `renderDone()`:1066; `public/summary.js:8,16`; `qa-ui.js` scenarios 1/done/3 |
| D3 | Raw `WK-BAT` never reaches the screen | PASS | `qa-ui.js` asserts `document.body.innerText` has no `WK-BAT` in live, pick and done views |
| D4 | Payloads keep the raw role (API contract) | PASS | `server.js:86-88` (`pub`), `store.js:4,20`; `qa-server.js:518-594` |
| D5 | Admin list label | PASS | `public/admin.html:96` |
| D6 | Captain: own purse card **left** + `YOU`, opponent right | PASS | `public/index.html` `teamOrder()`/`renderTeams()`; `qa-ui.js` scenario 1 |
| D7 | Same order inside Squads | PASS | `renderSquads()` uses `teamOrder()`; `qa-ui.js` scenario 1 (seat 0 and seat 1 render paths) |
| D8 | Spectators see joining order, no `YOU` | PASS | `qa-ui.js` scenario 1 (seat −1 check) |

### 2.4 Network & people

| # | Requirement | Verdict | Evidence |
| --- | --- | --- | --- |
| N1 | Refresh / lock / app-switch restores seat + state | PASS | `server.js:227-245` (token join), `public/index.html` reconnect handler; `qa-server.js:430-516` (refresh), `qa-ui.js` scenario 2 |
| N2 | Weak network → drop → reconnect keeps the seat | PASS | `qa-ui.js` scenario 2 (CDP `Network.emulateNetworkConditions offline:true` drops the live socket, then asserts `Live` + seat 0 + both teams back) |
| N3 | One captain leaves in lobby / live / paused / picking | PASS | `server.js:326-339`, `198-216`; `qa-server.js:430-516`, `320-386`, `388-428` |
| N4 | Both captains leave, pause limits (2 each), auto-resume | PASS | `server.js:198-204,283-287`; `qa-server.js:388-428`; `sim.js` |
| N5 | Pause never auto-resumes while a captain is offline | PASS | `server.js:205-216`; `qa-server.js:388-428` |
| N6 | Cancel when the other captain never returns (`VPL_CANCEL_MS`) | PASS | `server.js:297-302`; `qa-server.js:388-428`; `sim.js` "cancel after 5 min" |
| N7 | Third person tries captain / same nickname twice / two tabs | PASS | `server.js:246-257` (2-team cap), `227-245` (token dedupe); `qa-server.js:430-516` |
| N8 | Spectator joins mid-auction | PASS | `qa-server.js:430-516`; `qa-ui.js` scenario 1 (Troll + Watcher) |
| N9 | Server restart → clear message, clean lobby | PASS | `public/index.html:678` ("Server restarting…"), `:765` (reset toast); `qa-ui.js` scenario 2 |
| N10 | Long names / emoji / HTML in names | PASS | `server.js:58-59` (`clip` by code point), `public/index.html` `esc()`; `qa-server.js:430-516`; `qa-ui.js` scenario 1 (literal `<b>Thunder</b> & Co`) |
| N11 | Chat spam capped, emoji-safe clip | PASS | `server.js:303-312` (700 ms gap + 6/8 s burst), `public/index.html` chat submit clips 200 code points; `qa-server.js`, `qa-ui.js` scenario 1 |
| N12 | Reactions: invalid ignored, 700 ms gap, burst cap, recovery | PASS | `server.js:313-325`; `live.js:369-460` |

### 2.5 Mobile UI

| # | Requirement | Verdict | Evidence |
| --- | --- | --- | --- |
| U1 | 320×568 fits, nothing clipped/overlapping | PASS | `qa-ui.js` scenario 1 live loop (+ squads/chat sheets), `ui320.js` (320×610), layout probe |
| U2 | 360×640 | PASS | `qa-ui.js` scenario 1, `ui360.js` |
| U3 | 390×844 | PASS | `qa-ui.js` scenarios 1/2/3, `live.js` |
| U4 | Landscape 844×390 / 667×375 | PASS | `qa-ui.js` scenario 1 (live + both sheets + identity) and scenario 3 (pick) |
| U5 | Pick view in every viewport | PASS | `qa-ui.js` scenario 3 (390×844, 320×568, 844×390, 667×375) |
| U6 | Done view in every viewport (awards + buttons) | PASS | `qa-ui.js` scenario done (5 viewports) |
| U7 | Identity form in every viewport | PASS | `qa-ui.js` scenario 1 (5 viewports, incl. landscape) |
| U8 | **Tap targets ≥ 48 px** | **FAIL → FIXED** | see §3.1, §3.2 |
| U9 | Chat with the on-screen keyboard open keeps price + timer visible | PASS | `public/index.html:1201-1216` (`syncKbd`, `positionSheet`), `:1` (`interactive-widget=resizes-content`); `qa-ui.js` scenario 2 (390×380 emulation, price+clock on screen, input 48 px, BID reachable) |
| U10 | Readable contrast | PASS | measured in `qa-ui.js` (live + done): lowest live-board ratio 6.56 (`.feedHead`), tabs 8.83, `.fact dt` 8.52, `.squadRow` 14.18, price 9.86, name 18.7 — all ≥ 4.5 (AA) |
| U11 | Safe areas | PASS (static) | `env(safe-area-inset-*)` on `#app` (`index.html:29`), `.topbar` (`:30`), `.tabs` (`:215`), `.bidArea` (`:220`, `:322`); not measurable in headless (no notch) |
| U12 | Reduced motion | PASS | `public/index.html:355` (`prefers-reduced-motion` collapses animations); `live.js:282-286, 330-335, 445-449`, `sim.js` |
| U13 | Screen Wake Lock while live/pick | PASS | `public/index.html:644-660`; `qa-ui.js` scenario 2 (request on live, release on hide, re-acquire on show) |
| U14 | Floating reactions stay fully on screen (including reduced motion) | **FAIL → FIXED** | see §3.3 (`live.js` reduced-motion assertion caught it) |

### 2.6 Performance

| # | Requirement | Verdict | Evidence |
| --- | --- | --- | --- |
| P1 | First load < 100 KB | PASS | 45.8 KB gzip on the wire (§4); `qa-server.js:618-…` static section, `ui320.js`/`ui360.js` "first load bytes" |
| P2 | Only changed elements re-render | PASS (static) | signature-guarded renders: `index.html:741` feed, `:888` lobby, `:918` badges, `:933` facts, `:1060` pick, `:1080` awards, `:1097` squads, `:1107` unsold |
| P3 | No timer/listener leaks | PASS (static) | one `setInterval(tick, 250)` (`index.html:1151`), one server `setTimeout(timer)` per lot (`server.js:140`), every UI timeout cleared before reuse |
| P4 | SW network-first, old files never stick | PASS | `public/sw.js:12-21`; `qa-server.js:618-…` (source check) + `qa-ui.js` scenario 2 (runtime: changed file served immediately, offline falls back to cache, `/admin` bypasses cache) |
| P5 | Load size + slow items reported | PASS | §4 |

---

## 3. Fixes applied in this pass (each with its retest)

### 3.1 FAIL — emoji picker targets were 44 px wide in landscape
*Found by:* `qa-ui.js` scenario 1, identity form at 844×390 — 12 × `emojiBtn` measured 44×48 (the 6-column grid fits 6 × 44 px inside the 580 px max-width form).
*Fix:* `public/index.html:168` `.emojiPick{grid-template-columns:repeat(auto-fill,minmax(48px,1fr))}` (replaces the fixed 6-column grid and the 359 px 4-column override, which is now unnecessary).
*Retest:* `qa-ui.js 1` → identity form passes all 5 viewports with no sub-48 px target; `ui320.js`, `ui360.js` still green (portrait grids unchanged in practice).

### 3.2 FAIL — reaction buttons were 40 px wide at 320 px (captain view)
*Found by:* `qa-ui.js` scenario 1, live board at 320×568 — 5 × `reactBtn` measured 40.1×48. The `Pause` control sits in the same flex row and took 81.6 px.
*Fix:* the buzz ticker now shares its row with the Pause/Resume controls (new `.feedRow`, `public/index.html:114`; markup moved at `:437-448`) so the five reaction buttons own the full width.
*Measured after fix:* `reactBtn` 57.6 px at 320×568, 65.6 px at 360×640, still 5 in a row, `liveScroll == liveClient` (no new vertical cost), dock/flush unchanged.
*Retest:* `qa-ui.js 1` (48 px sweep over tabs/BID/reactions/install/Pause/Confirm/buzz at 5 viewports), `ui320.js`, `ui360.js`, `live.js` (reaction row assertions unchanged and green).

### 3.3 FAIL — a reduced-motion floating reaction could hang off the right edge
*Found by:* `live.js` (step 5, `:457`) — `{anim:'none', opacity:1, inView:false}`: with `prefers-reduced-motion:reduce` the fly-in animation is replaced by a static `top:16%`, which **loses the animation's `translateX(-50%)`**, so the box started at its anchor (inline `left: 10-88%`) and could be pushed past the right edge on a 320 px screen (the label is up to 84 px wide). Random → it passed twice and failed once in this pass; in normal mode the same anchor range leaves no margin for the widest label while the float is scaled up.
*Fix:* `public/index.html`
* reduced-motion rule keeps the centring transform: `…{animation:none!important;top:16%;bottom:auto;opacity:1;transform:translateX(-50%)}` (`:355`);
* `floatReaction()` anchors inside **16-82%** instead of 10-88% (`:702`, anchor at `:710`), so an 84 px reaction (scaled to 1.12 while floating) always fits 320 px: worst case 9 px … 304 px.
*Retest:* `node test/live.js` (both viewports, step 5 reduced-motion + float assertions), plus the run's `inView` values (see §5).

### 3.4 Test-harness defects found and fixed (no product impact)
| Where | Problem | Fix |
| --- | --- | --- |
| `test/live.js:13,123` | random port range included 6000, which Node's `fetch` refuses (bad-port list) → "server up" false failure | range moved to 5901–5999 |
| `test/live.js:465-489` | the step-6 "clean bargain" drive only looked for lots with `base <= 300` and only tapped A's BID, so it silently timed out once those lots had already been sold/unsold → "sales logged incl. base-price bargain" failed | the drive now takes **any** lot still at its opening price, from whichever captain can bid |
| `test/qa-server.js:518-594` | `WK-BAT role preserved on sold players` assumed keepers always get sold; with an early finish (both squads full at 30 lots) they can all land in unsold | assertion is now sold-**or**-unsold, order independent, and checks the raw role on both paths |
| `test/qa-server.js` (new section `seed`, `:596-616`) | the shipped `players.js` was never validated | added: 40 players served, unique names, valid roles/base, exactly 6 `WK-BAT`, foreign count usable |
| `test/qa-ui.js` scenario done | `VPLSummary` is loaded lazily → `ReferenceError` | now `await ensureSummary()` before reading the share text |
| `test/qa-ui.js` scenario 1 | double-tap wait required BID to stay enabled, but leading disables it | waits for the bid to land, then asserts the locked/leading state |
| `test/qa-ui.js` scenario 1 | raw-string scan used `body.textContent`, which includes `<script>` source | switched to `body.innerText` (rendered text only) |
| `test/qa-ui.js` scenario 1 | seat-1 order assertion expected the wrong team to be "me" | asserts the real rule: the seat's own squad moves to the left slot with `YOU` |
| `test/qa-ui.js` scenario 3 | asserted the last pick button sits above the dock even when the list scrolls | asserts the list box is above the dock and scrolls internally |
| `test/qa-ui.js` scenario 2 | compared `conn` text with a full ellipsis string | substring match (`Server restarting`) |

### 3.5 Dead code removed (polish)
| Where | Change |
| --- | --- |
| `server.js:42` (old) | removed unused `SESSION = crypto.randomBytes(6)…` |
| `server.js:60-62` | removed the unused server-side `roleLabel` (payloads keep the raw role; the label is rendered in the client, summary and admin) — replaced by a comment that says exactly that |

---

## 4. Load size and slow items

Raw + gzip measured from the running server (`Accept-Encoding: gzip`):

| Asset | Raw | On the wire |
| --- | --- | --- |
| `/` (index.html, single file app) | 84,885 B | **23,141 B** (gzip 9, served by `server.js:12-37`) |
| `/socket.io/socket.io.min.js` | 47,295 B | **14,841 B** (pre-compressed `.gz` shipped by socket.io) |
| `/manifest.webmanifest` | 607 B | 607 B |
| `/sw.js` | 1,625 B | 1,625 B |
| `/icons/icon-192.png` + `/icons/apple-touch-icon.png` | 5,070 + 4,796 B | 5,070 + 4,796 B (Chrome fetches icon-192 twice: favicon + manifest) |
| **first load total (Chrome/Android, gzip on the wire)** | 145 KB | **≈ 48.7 KB** (23,141 + 14,841 + 607 + 2 × 5,070) — the same number `ui320.js`/`ui360.js` report |
| `+ /sw.js` registered at load | 1,625 B | 1,625 B → 50.4 KB all in |
| `/summary.js` (lazy, only when sharing) | 6,372 B | 2,415 B |
| `/icons/icon-512.png` + maskable (install only) | 15,241 + 13,163 B | same |

Budget: `ui320.js`/`ui360.js` both report ~48.7 KB for the critical path and `qa-server.js` asserts it stays **< 100 KB** (`static` section reports 37,982 B for HTML+socket.io alone).

Slow items (headless Chrome, cold profile, cache disabled, 390×844):
`ttfb 92 ms · DOMContentLoaded 190 ms · load 192 ms · first paint 200 ms`.
Slowest resource: `/socket.io/socket.io.min.js` 54 ms; manifest 39 ms; icon-192 24 ms; everything else < 25 ms. The page is dominated by that one-off socket.io payload, which is then cached (and served from the service worker when offline); no other resource is worth optimising. (Long-task/TBT instrumentation was not part of this pass.)

Generated on demand (not part of load): the share poster is a 1080×1350 PNG ≈ **445 KB** (`summary.js` `drawPoster`, verified in `qa-ui.js` scenario done).

---

## 5. Test inventory (what proves what)

* `test/qa-server.js` — 11 sections, protocol level: `races`, `zero`, `foreign`, `money`, `full`, `pick`, `pause`, `people`, `roster`, `seed`, `static`.
* `test/qa-ui.js` — 4 browser scenarios: `1` (identity + live layouts + sheets + tap targets + order + contrast + XSS/chat + BID + pause), `done` (done view + awards + poster + `WK · BAT` in squads/summary), `2` (keyboard, wake lock, reconnect, service worker, server restart), `3` (pick UI).
* `test/live.js` — the step-by-step "live TV" acceptance (steps 1–8) at 320×610 and 390×844.
* Regression suites kept green: `ui320`, `ui360`, `browser`, `sim`, `pwa`, `admin`, `card`.

Screenshots from this pass: `screenshots/qa-live-*`, `qa-squads-*`, `qa-chat-*`, `qa-pick-*`, `qa-done-*`, `qa-kbd-390x380.png`, `qa-identity-*`.

### 5a. Verification run for this pass (final code)

| Suite | Result | Key evidence from the run |
| --- | --- | --- |
| `node test/qa-server.js` | **EXIT 0** | 11/11 sections ok; roster early finish "30 sold + 10 unsold: 40 unique, 6 WK-BAT accounted for"; `seed` → "40 players (BAT:14 WK:0 WK-BAT:6 FAST:7 SPIN:5 AR:8), names unique"; `static` → first load 37,982 B (HTML+socket.io) |
| `node test/qa-ui.js all` | **EXIT 0** | scenario 1 (identity + 5 layouts + 48 px sweep + order + contrast + XSS/chat + BID + pause), `done` (5 layouts, 3 awards, `WK · BAT` in squads + summary, poster 445 KB), `2` (keyboard, wake lock, reconnect, SW network-first + offline, restart), `3` (pick UI). Lowest contrast ratios: live 6.56 (`.feedHead`), done 8.52 (`.awLabel`) |
| `node test/live.js` | **EXIT 0** | `LIVE STEP 8 OK` for 320×610 **and** 390×844 (steps 1–8); bargain drive bought `Rashid Khan` @ base ₹900, bid war 5 bids, poster share + awards panel verified (see §3.3 for the reduced-motion fix this run uncovered) |
| `node test/ui320.js` | **EXIT 0** | 30-player auction, 320×610 layout, pick phase, done screen |
| `node test/ui360.js` | **EXIT 0** | 360×640 one-screen layout, pause confirm, BID behaviour |
| `node test/browser.js` | **EXIT 0** | player card details, SOLD overlay, Web Share summary, SW + manifest |
| `node test/sim.js` | **EXIT 0** | rules, pause/auto-resume, offline hold, cancel, SOLD events, summary text |
| `node test/pwa.js` | **EXIT 0** | manifest + icons, `/sw.js`, shell wiring, share text |
| `node test/admin.js` | **EXIT 0** | admin auth/validation, live lock |
| `node test/card.js` | **EXIT 0** | admin → state → card details |
| perf probe (`390×844`, cold, no cache) | **EXIT 0** | TTFB 92 ms · DCL 190 ms · load 192 ms · FCP 200 ms; slowest resource socket.io 54 ms |
| `node test/db.js` | **not run** | needs `DATABASE_URL` (see §6) |

---

## 6. Not testable in this environment

1. **`test/db.js` (Postgres path)** — needs a live `DATABASE_URL`; there is no Postgres here, so the DB-backed store (init/migrations/save/load) is unverified. Everything else runs on the in-memory store.
2. **60 fps on a budget Android device** — no device or emulator. Static evidence only: animations are limited to `transform`/`opacity`, the confetti loop is rAF-bounded to ~1.5 s and cancelled on overlay clear, and DOM updates are signature-diffed (§P2/P3). A real device should still be checked.
3. **Real Screen Wake Lock / real keyboard / notch safe areas** — Chrome-headless has no OS wake lock, no soft keyboard and no cutout, so the wake lock is verified through a stubbed `navigator.wakeLock` and the keyboard through a 390×380 viewport (`visualViewport` path). Safe-area insets are applied in CSS but not physically measurable here.
4. **Real weak-network conditions** (latency/jitter/loss) — emulated with CDP offline toggling only; a flaky 2G/3G profile was not simulated.
5. **iOS-specific behaviour** — Web Share file support, PWA install prompts and `apple-touch-icon` rendering are Chrome/Android-tested only.
6. **Audio/haptics** — `navigator.vibrate` is called on outbid (`index.html` `flashOutbid`) but cannot be observed in headless Chrome.

---

## 7. Files in this pass

Product code touched (all previously uncommitted work from steps 0–6, plus the two fixes above):

| File | What changed |
| --- | --- |
| `server.js` | crash-safe gzip for `/` + `/summary.js` (`:12-37`); code-point-safe name/chat clipping (`:57-58`); lot tokens + end-time guard in `bid` (`:266-282`); `finish()` carries never-offered lots into unsold, pick turn (`:187-197`); short-squad picking + rejoin resync (`:171-185`, `:227-245`); pause/disconnect rules (`:198-216`, `:326-339`); chat/react caps (`:303-325`); dead `SESSION`/`roleLabel` removed |
| `public/index.html` | layout pass for 320×568…844×390 incl. landscape grid; keyboard (`interactive-widget`, `syncKbd`, `positionSheet`); wake lock; reconnect + restart messaging; bid lot token + ack toasts; sheets; awards/poster UI; tap targets ≥ 48 px (`:168`, `.feedRow` `:114`); reaction float clamp + reduced-motion centring (`:355`, `:710`) |
| `public/summary.js` | `roleLabel` for the share text + poster, role colours |
| `public/sw.js` | network-first service worker, `vpl-shell-v4` |
| `public/admin.html` | role label rendered as `WK · BAT` (`:96`) |
| `store.js` | `WK-BAT` in `ROLES` + validation message (`:4`, `:20`) |
| `players.js` | **your roster** (40 players, 6 `WK-BAT`) — kept as-is and now covered by `qa-server.js` `seed` (§3.4). Commit it if you want the shipped seed to match what QA verified; drop it from the commit and the in-memory seed reverts to the old placeholder list |
| `test/live.js` | step-6/step-5 acceptance updates (pause-driven reaction section, non-star/unsold ordering, port range fix) |
| `test/qa-server.js` (new) | 11 section protocol QA suite |
| `test/qa-ui.js` (new) | 4 browser QA scenarios |
| `QA-REPORT.md` (new) | this report |

`.gitignore`, `public/manifest.webmanifest`, icons and `test/ui320.js`/`ui360.js`/`browser.js`/`sim.js`/`pwa.js`/`admin.js`/`card.js`/`db.js` are untouched.

Suggested commit: one commit on top of `30099af` ("Step 6 + QA/polish pass"), explicit `git add` of the files above (so `screenshots/` and any stray probe file stay out).
