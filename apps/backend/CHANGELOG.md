# Changelog

## Unreleased

- Disk waits are off the arena's main thread (`src/arena/disk.ts`). Stalls of 5–29 s from 2026-11-27 to 11-30 sat in fsync (the tick spool's synchronous=FULL commit every 250 ms, checkpoints of both databases) or in pread64 of month-old pages (daily equity thinning 6.5–19 s, the hourly equity points 5–7 s), while video encoding and model serving kept the disk and page cache busy. One worker thread per database now checkpoints it (SQLite's own checkpoints are off on the main connection), fsyncs the tick spool's WAL, and reads the pages those writes touch before the main thread writes them; hourly housekeeping no longer runs inside the minute poll, so its reads never delay a candle poll. Measured on a copy with its pages evicted: the daily thinning delete takes 5.2 s cold and 0.4 s after the worker's read of each run's last two months (12.6 s on the worker); the hour's 4,276 equity points take 1.5 s cold and 0.45 s warmed. The tick export serves only ticks up to the last completed fsync. A dead worker hands the work back to the main thread; a checkpoint outstanding for two minutes is run on the main thread. Graceful shutdown checkpoints `arena.db`.
- Stall reports name the SQL statement the main thread was blocked in (`src/arena/sql-label.ts`): every statement stores its number in shared memory while it runs and the probe reads it with each sample. Stalls in pread64 outside a measured part (10.4 s on 2026-11-29 06:25 UTC) could not be traced before.
- The quote stream reuses a fresh session when it reconnects. During Capital's maintenance (Saturdays 06:00–08:00 UTC, around 22:00 UTC daily) the server accepts the socket, sends nothing and closes it after 60 s; each reconnect logged in again, about 120 logins every Saturday since 2026-10-17, and 120 warn events. Silent sockets are now one warn when they start and one info event when quotes return.
- A failed Capital login holds further logins from the process for 2 s, doubling to 30 s, until one succeeds (`LoginHold`). In Capital's 504 outage on 2026-11-28 07:24–07:39 UTC every client retried on its own and it ended in 429s for the shared login.
- Trades are indexed by run and entry time (`trades_by_entry`): pairing a demo deal with its paper trade read every trade of the run for each deal, and `/api/twins` held the main thread for 5.3 s (3.1 s measured on a copy, 0.1 s with the index, about 110 MB).
- A close confirmation that does not match its deal lists what differed (epic, direction, size, deal ids, level). It happened 30 times from 2026-11-12 to 11-29; each time the close had gone through and its price was dropped, and nothing recorded why.
- The arena's hourly stall is gone at its cause: the hourly housekeeping read cold database pages from disk while the arena's only thread waited. `DELETE FROM candles WHERE t < ?` (and the same on `stream_candles`) cannot use their (epic, t) keys, so each hour scanned 163 MB and 59 MB of rows; equity thinning visited all 10,431 demo runs in the 598 MB equity table. The stall probe saw the main thread in `pread64(arena.db)` waiting on the page cache in uninterruptible sleep for 25 of 29 samples of a 30.3 s stall (2026-11-27 10:00:48 UTC; 2.6 s of CPU, 11.7 s of cgroup I/O pressure). Candles are now pruned with one key-range delete per instrument, and equity is thinned once a day, only in the hours that aged past 30 days since the last pass (`equity.thinnedThrough`), in runs alive then: even that pass reads one cold page per live run (2.4 s for 4,300 runs, measured on a copy with its pages evicted). Housekeeping and the portfolio repick are measured parts (`housekeeping`, `portfolio`).
- Event-loop stalls are named (`src/arena/stall-monitor.ts`, `src/arena/stall-probe.ts`): every stall of 5 s or more is a warn event splitting it into the arena's measured parts, the process's CPU time, the time its cgroup waited for CPU, memory or I/O, and where a worker thread found the blocked main thread (system call, file, kernel wait point); `/api/execution` adds `stalls` and `eventLoopMaxMs`. The arena stopped answering for over 30 s at a time around hour boundaries (tick archive timeouts 2026-11-25 01:01 UTC and 2026-11-26 00:01–00:03 UTC, `maxPollMs` 201 s, `persist` up to 13.5 s and `clock` up to 12 s in one call), and the existing counters could not say what held it. The first measured one (2026-11-27 09:00:45 UTC, 28.6 s) used 2.4 s of CPU, waited 0.4 s for CPU and none for memory: blocked off-CPU outside every measured part, which the probe located (entry above).
- A forecast request that times out or loses its connection is sent once more. On 2026-11-26 at 00:00 UTC all 17 daily-bar forecast requests were aborted by the arena's 20 s timeout during such a stall although the forecaster answered each in about 0.3 s (it found every socket closed when it replied), so those TimesFM runs decided their daily bar without a forecast.
- A Capital market response without dealing rules (META and US500 on 2026-11-25) keeps the previous rules and is reported with the keys and error code Capital sent, instead of `undefined is not an object (evaluating 'rules.minDealSize')`.

- The arena portfolio (user request, 2026-11-25): every running strategy record whose same-code backtest has a Sharpe ratio before T-bills of 0.5 or more, held at equal risk, is judged as one record (`src/arena/portfolio.ts`, `portfolios` in `agents/roster.json`, `GET /api/portfolios`). Members are picked from backtests alone in the first hour after deploy and in the first hour of each UTC month, each pick is stored, and the record starts at the first pick. It is one claim made in advance, so it is confirmed at the always-valid bar for one record on its own after 42 days (t 3.0 after a year, against 4.6 for one of 844 records); agreement with its backtests is shown, not required. On 2026-11-25 the rule holds 74 records from 32 agent files on 14 markets, with a backtest Sharpe of 3.0 at the pick's weights: about a year to confirmation if it holds that, about four at half. It holds no Capital slot and changes no record's verdict. `bun run review` lists it.
- The Visar night rule follows New York time (user request, 2026-11-25): reference at the 16:00 close, entry 21:27, exit 02:27, which is 22:00, 03:27 and 08:27 in Tirana except in the weeks when Europe and the US change their clocks apart. All eight night sources changed (`visar-night-trading`, the v3 and v4 cohort files, their controls and the backtest-only `night-risk-twin`), so all twenty forward records restart under new hashes with their admissions; the earlier records stay in history and in the `visar-night` family's record. In the 2024-01 to 2026-09 backtest the original makes 70 trades instead of 71 and loses 99.99% instead of 99.98%; four of its nights fell in clock-change weeks. Trade explanations read either clock from the version's `timeZone`. The Night Lab cohort is `research/night-cohort-v5-20261125.json`; its study tables keep Tirana clocks. No other agent used the user's local time.
- Families (user request, 2026-11-25): every strategy record's family is judged as one record, the average of its members' weekday returns at equal risk, with retired members counted on the days they ran (`pool` in `src/arena/judging.ts`). It is `evidence.family`, beside the record's clock and changing nothing in it, with `member`: the record's rank in the family and its t with the luck taken out (the members' average plus the share of its lead that the spread between members supports). A family is an agent file with its variants, instruments and tiers, or several files joined under `families` in `agents/roster.json`; `visar-night` joins the nine night rule files, running and retired (16 running records, 84 ever), so the original night strategy is no longer judged alone. Family verdicts are early, keep, candidate and confirmed; confirmed families are counted over every family ever started (39). Rows carry `family` (id and name); `bun run review` lists families. A family verdict moves no slots. About 3 ms per evidence refresh.
- The daily clock (user request, 2026-11-25): every forward record is judged on its return per weekday, flat days included, instead of its trade count (`src/arena/judging.ts`). t = mean ÷ volatility × √weekdays, the volatility never below the same-code backtest's (the martingale monkey scored 5.2 on its own volatility). Records are judged from 10 closed trades and 42 days. "Leader" is replaced by two verdicts: **candidate** (t ≥ 2, above the instrument's monkeys; competes for Capital demo slots, ranked by daily t) and **confirmed** (an e-value valid under daily checking, the e-BH bar over every strategy record ever started at a 10% false discovery rate, and agreement with the backtest). Virtual retirement uses the daily t (≤ −1 after 30 trades and 42 days, or 10 and 90); Capital demotion the daily realized cash. Rows carry `evidence.clock`; `observation` is gone. On deploy: no retirement or demotion pending under either rule, one candidate (already mirrored), none confirmed. The clock adds 0.2 ms per pass over 556 records once read; the first read after a start takes about 1.4 s (556 backtest curves, 35 stored values per record). The broker's candidate step runs at 0.1% of a core.
- How often the backtest did this (user request, 2026-11-25): every forward record with a closed trade carries `frequency`, the share of periods in the backtest of the same code, instrument and leverage, each as long as the record has lived, that returned at least as much and at most as much as the record (virtual: its Return; Capital demo: its cash since the first deal), with the chance of its win count at the backtest's win rate. `GET /api/runs/<backtest id>/periods?days=N` lists every period for the chart. Counted from stored daily equity, about 6 ms per evidence refresh for 1,044 records; backtest curves (440,000 points, 7 MB) are read once.
- The shared server's SSH target and its user's home come from the untracked `apps/backend/.env` (`TRADER_SERVER_SSH`, `TRADER_SERVER_HOME`; see `.env.template`) instead of the code: `ops/server/runtime.sh`, the deploy and research-sync scripts, the inspector and tunnel units, `src/lab/runtime.ts`, `ops/lab/night_lab_db.py` and `ops/server/native-access.py` read them. The inspector finds the arena database next to its deployed copy. `ops/server/trader-arena.service` is a template the deploy fills in. Docs describe the current PC topology only; `DESIGN.md` and `VALIDATION.md` (the removed v1 engine) are deleted, and the iPhone delivery log moved to `apps/ios/CHANGELOG.md`.
- The 1:1 hold is bought outright: no CFD funding, full exposure, plus what owning it pays (index-tracker and share dividends, foreign deposit rates for currencies). It replaces the Buy & Hold CFD control run as every record's benchmark; the control stays. Sharpe and Sortino measure returns above 3-month T-bills everywhere (stored records re-measured from their equity curves); the backtest admission gate keeps checking the Sharpe of the returns themselves. The app's rows read Return · vs T-bills · vs hold, with the trade count beside the instrument.
- Cash and inflation beside every hold comparison: what 3-month US Treasury bills earned and what US CPI-U inflation took over the same dates, and the return after inflation. Rates come from FRED (bills fall back to treasury.gov), are stored in the arena database and survive failed refreshes. The app's rows read "Hold · T-bills · inflation" then "After inflation · Sharpe · drawdown"; a run's screen adds the excess over T-bills.
- Buy-and-hold comparisons cover the same dates as the Return beside them: virtual runs from their start (not the tick-feed epoch), Capital demo cash since the first deal (new), and backtests left on an earlier engine (65 of 637 had none). A demoted run competing to return is ranked on the trades since its demotion, the same ones that make it eligible.
- Visar night v4 cohort (user request, 2026-11-22): five looser variants per index at 1:20 (`loose-body`: net move ≥30% of range; `no-pullback`: no overnight counter-move needed; `any-day`: any up or down session; `every-night`: both; `full-day`: the 09:30–16:00 day) replace the stricter v3 variants, which could trade only on the base's nights. The v4 source adds `direction` and `pullback` switches to the v3 rule and reproduces it exactly at its defaults. The paper grid gains the two looser day filters and the no-pullback entry (540 settings per index) and runs every cell on the v4 source; all 336 earlier settings replay identically through November 21.
- Twins: a close that finds the deal already gone at Capital (404) counts as Capital's own stop or target, even when Capital books it after our request. Quotes now reach us ~0.1 s after their stamps, so both legs react to the same quote and Capital settles the race: since November 10, 114 of 411 such closes were booked 0–400 ms after our request and read as arena closes (2026-11-14: 16 stop-loss and 14 take-profit exits among 44 twins). The broker now marks an open deal whose close went out without a matching confirmation (one naming another deal, or a failed request); a later 404 on it is noted "not found after an unconfirmed close", and timing decides those.
- Capital HTTP telemetry counts failed requests in its window by route and status (`errorsByRoute`, identifiers replaced by `:id`); `bun run twins` prints the top ones. On 2026-11-14 half of the last 2,048 requests failed, which the totals alone could not explain.
- Twins: who closed a deal first is decided by Capital's close time against the arena's close request, not against paper's exit time. Paper's exit time is when the releasing quote reached us, seconds after the arena sends the close it decided, so every signal exit (73 of 73 on 2026-11-12/13) had been labelled broker-closed.
- Engine `2026-11-arrival-stall`: the 30-second quote freshness limit applies to the quote that releases a pending order, not to the earlier quote it fills at. Under `2026-11-arrival-price`, a stall in Capital's stream (GOLD 2026-11-12 15:00: quotes 23–34 s late in one backlog) left the price in effect at the due time over 30 s old when the order executed. Opens were rejected (193 rejections on November 12 against 11–23 a day before, 41 on standard runs) after the demo had already traded them, and closes and stop changes were dropped without a log line. One reversal left demo flat while paper stayed short for a day (gold-session/both GOLD, +57 bp twin gap).
- Costs: a take-profit filled at its level between quotes (engine `2026-11-tp-level`) now records the quote that crossed the level as its exit evidence (`limit`), with the level's distance from that quote in the adjustment term. Since November 11 these exits had carried no cost breakdown (67 demo trades, all take-profits), because only an exact bid/ask match counted as evidence. The archive backfill and the ingest check accept the same case. Fills and P&L unchanged; no engine version bump.
- Broker: an order Capital refuses without a reason (its activity shows a REJECTED working order from SYSTEM; 3 of ~170 orders on 2026-11-11, one since October before) goes out once more a second later instead of five minutes later, still within the 5 attempts. Each such demo entry had come 5.3–5.5 minutes after its paper twin's.
- Engine `2026-11-arrival-price`: a paper order fills at the price in effect when it reaches the venue (decision + 500 ms), the last quote stamped at or before that moment, instead of the first quote stamped after it. Capital fills demo orders exactly so (189 of 246 orders at the last quote stamped at or before acceptance, 13 at the next); after a hole in our stream the next quote is seconds later (US100 2026-11-11 23:00: 5 s). Replayed on those 246 orders: mean paper–demo entry gap 0.55 → 0.40 bp, median 0.24 → 0.15 bp, no bias. After a pause in quoting (over a minute) the reopening quote is still the fill.
- Twins: a demo deal the lifecycle closed (demoted to virtual, run no longer mirrored) is not a twin of the paper trade, which continues; such deals are counted apart instead of paired. Two ema-cross reversals demoted minutes after their demo entries had made up +103 of the +120 bp summed gap on 2026-11-12.
- Engine `2026-11-tp-level`: a take-profit crossed while the instrument quotes continuously fills at its level, not at the next quote our stream delivered. Capital fills targets at the level or better (median +0.26 bp over 83 closes), but its stream arrives in bursts with holes of seconds in fast markets; paper had filled 25 targets better than demo beyond a spread in 14 days (−356 bp), e.g. ETHUSD on 2026-11-10 at 13:30 (level 2055.76, Capital 2055.28, paper 2038.36). After a pause in quoting (over a minute) the reopening quote is still the fill. Stops unchanged (market orders; paper stays conservative).
- Broker: a new position is checked by the account's next reconciliation (one list of all positions) instead of one GET per order, so a top-of-hour burst carries orders and confirmations only (about a third fewer requests in the shared budget). The protection resync after confirmation sends nothing when the levels did not change.

- Sub-second demo orders: one Capital session per demo account (no account switching), a job queue per account with orders before reconciliation, request priorities in the shared budget (orders, then confirmations and position checks, then polling) and an immediate first confirmation. Decision → accepted fell from a 7.4 s median (52 s at 40+ decisions a minute) to 0.2 s on the first night.

- Engine `2026-11-feed-time-v2`: paper orders no longer pass through a modelled shared broker queue (FIFO pacing, 600 opens an hour across all runs); a burst never delays or blocks a paper order. A per-run guard of 12 opens an hour stays. Quotes reach only the positions they can change, and agent contexts are built from a per-run base; both proven identical on 11 recorded days.

- Add paper–demo twins (user request 2026-11-09): every closed Capital demo deal is paired with its paper trade and compared per unit of notional (a pair agrees within one typical spread); per-agent verdicts converged / watch / diverged, by instrument, exit, day and largest gaps. `GET /api/twins?days=N`, `bun run twins` for the now-daily babysitter visit. Demo close prices come from Capital's booked P&L, since most demo closes are broker-side stops or closes confirmed with another deal's confirmation.

- Engine `2026-11-feed-time`: Capital's demo quote stream arrives 6–13 s after each quote's timestamp (REST shows the price 5–7 s earlier; a fresh connection is just as late). Paper orders now fill on the first quote stamped at or after the moment the order reaches Capital, instead of the stale quote in hand, and the clock closes a quiet minute only after 1.5 × the observed delay, so live minutes contain their late quotes like Capital's candles and our backtests. Generated quotes have no delay and replay as before. Backtests refresh with the version; idle-minute thinning now switches to every quote when a decision falls inside a thinned minute.

- The broker mirror sends demo orders when the paper order is decided (new `order` run event: opens with their decided size and protections, agent closes), not when the delayed paper fill arrives; the paper fill is then linked to its deal for pairing. A fill without a decided order (across a restart) still opens as before.

- Cheaper idle agents: the engine skips flat runs without orders or tick callbacks on each quote and hands them the latest quote when they are next observed (identical results on 11 recorded days for 486 runs and 1,525 trades). The arena saves such runs every 10 minutes and hourly instead of every minute. `/api/execution` reports CPU per part (`cpuParts`) and Capital's quote delay per instrument (`feed`). `bun run benchmark-arena` now replays a full recorded day through the live execution path.

- Add the Visar night paper grid (`bun run night-grid`, last step of the nightly lab): every meaningful setting — NY window × 7 day filters × 4 overnight gaps × 1:20/1:200 × rule/always-long/coin — 336 per index, replayed through the full engine on recorded quotes from 2026-10-01, split into before and after the cohort was fixed (2026-11-10). Backtests can now deliver only each idle minute's open/high/low/close quotes (`idleOhlcOnly`); a full replay since October matched it exactly for all 672 settings and every candle, at 4–8× less time. The engine's quote acceptance rule is now one exported function (`acceptsTick`), unchanged.

- Resume the nightly lab on its own: the lab units now check `ops/lab/lab-control.py` (blocked only while the heavy-resource hold lists a lab unit) instead of waiting for the hold file to disappear, which had kept the lab stopped since 2026-10-21 after only TimesFM was resumed. `lab-control.py resume` removes the lab from the hold and starts the timer; a new `heavy-resources-stop` still pauses it.

- Restructure the Visar night cohort as v3: ten agents per index, each one base (10:30–15:30 NY day, standard day filter, any gap, 1:20, 50% loss limit, 08:27) plus a single change — day size, day shape, overnight gap, leverage 1:200, or side (always-long and random-direction controls). The original agent keeps its record as the US500 full-day 1:200 point; US100 gets the same settings. Inert exits (profit targets, loss limits that never trigger at 1:20) are dropped. v2 agents archived with their histories.

- Add direction controls to the Visar night cohort: always-long and random-direction agents per index that trade exactly the `frequent-core` agent's eligible nights with identical settings. They replace four low-weight rule agents (US500 full-reversal and full-steps, US100 largest-gap and full-steps), so the cohort stays at 20. Strategy explanations show the control's side against the rule's; the Night Lab report adds a same-nights comparison.

- Fix broker close confirmations: Capital.com reports the closing order's direction (SELL for a long), but closes were checked against the position's direction. Since 2026-10-15 nearly every close was re-sent and stored without an exit price (P&L stayed correct from transaction history). Verified with an Arena 01 round trip; tests now use the real confirmation shape.

- Add capital-profit close targets to the Visar cohort and a20,736-case full-engine study with5,184 exact deadline controls. Rebase SL/TP to fills; fix queued native protection synchronization; retain original and source-version histories.

- Replace nineteen Visar experiments with source-pinned full/central-session, gap/frequency/risk variants. Preserve the original and archive superseded histories with explicit replacement reasons. Extend native/web strategy context to the exact window and gap boundary.

- Add isolated Night Lab central-session/gap research, independent signal/ledger oracle and cached
  signal execution. Require exact financial equivalence for all1,296zero-gap controls before
  accepting new thresholds. Original agents, admissions and runtime financial behavior are unchanged.

- Recheck persisted backtest admissions after startup warm-up so uploads arriving before readiness
  cannot strand eligible runs until a later manual upload. Cover the startup/upload race directly.

- Add the user-requested 20-member Visar night cohort: preserve the original US500 source and
  forward record, add nine US500 and ten US100 variants with source-pinned demo exceptions,
  and replace 19 weak eligible flat standard runs while keeping their histories. Retain strategy
  context adapters for both families. Give named sparse frequency experiments an explicit shared
  no-trade window, preserving error/ruin and losing-evidence safeguards.

- Audit visar-night-trading historical/forward execution. Correct replay coverage reporting: retain
  requested and actual input bounds, leave unknown calendar gaps null, and warn on large missing
  tails. Financial replay, strategy parameters and existing forward records remain unchanged.

- Add source-pinned strategy explanations across all 46 current families: pre-entry paths, indicator/
  forecast bands, range boundaries, session/calendar rules and numeric headroom to rejection. Capture
  compressed standard-run entry context and link it to fills; retain source hashes and financial behavior.
  Historical reconstructions use only closed candles and remain distinct from retained decision inputs.

- Add a separate bounded, read-only tick-history inspector for native and web trade charts, costs,
  decisions and drawdown. Preserve capture gaps and unknown legacy costs. Expose stable trade
  indices without changing engine recovery, source hashes, stored fills or strategy behavior.

- Restore existing frozen latency comparisons after their standard run is retired for performance.
  Keep standard/explicit comparison retirements intact and require an admitted standard run before
  creating comparisons. Reopening the database no longer changes the active experimental cohort.

- Add common-date buy-and-hold comparisons, current exposure/stop downside, cost provenance and
  fixed-trade spread/timing/funding diagnostics. Capture derived fill references going forward;
  backfill only price-matched archived quote evidence, with unknowns and coverage explicit.
  Preserve all original cash/prices/trades/hashes. Separate broker cash coverage from virtual costs.
- Persist forecast availability, exclude known outages from virtual maturity/promotion and protect
  open passive holdings from zero-closed-trade silence retirement. Keep safety/error/ruin checks active.
- Add the predeclared quote-breakout execution pair and a small-risk night twin through normal
  backtest gates, with no inherited special demo exception. Existing strategy files stay unchanged.
- Use snapshot-free API read models and cached evidence; keep comparison copies out of independent
  evidence counts. See EVIDENCE.md and agents/RESEARCH-2026-10-29.md.

- Reduce arena GC parallelism to one marker after paced replay showed 21% less total CPU with
  matching state and unchanged quote p95, at roughly 120 MB extra RSS. Scope the setting to the
  arena and publish it from committed deploy configuration; keep model/nightly hold intact.

- Reduce tick work/allocation: instrument-level dirty tracking, empty-queue fast path, tick-callback
  indexing, allocation-free stop checks and exact-timestamp funding-day caching. Add an opt-in
  Cargo-locked Rust/Node-API risk batch with canary and differential tests; production-state replay
  selected faster TypeScript as default. Add bounded tick benchmarking and committed-tree native
  build/preflight. See PERFORMANCE.md for measurements and next steps.

- Preserve observed holding-bar counts across restores with different warm-up origins, including
  SDK time stops. Recover old snapshots from observed bars, label incomplete recovery as a lower
  bound, persist that quality flag, and report unknown duration averages for invalid historical counts.
  Existing prices, P&L and raw trade records remain unchanged; normal uninterrupted backtests are unaffected.
- Lifecycle review labels the user's deliberate TimesFM hold as paused rather than an outage.

- Respect the user's persistent heavy-resource hold: stop/resume TimesFM and the nightly lab with
  the video pipeline, block model/lab starts while paused, and suppress their expected watchdog alarms.
  Live trading, recording, archival and dashboard services keep running.
- Add a Graveyard API for decommissioned agents, replaced versions and retired platform cohorts.
  Preserve retirement reasons beyond rolling event retention, archive superseded backtests with their
  trades/equity/logs, and retain pre-leverage results instead of deleting them during startup.
  Ship the shared workspace dependency and preflight exported API imports before replacing a runtime.
- Suppress false missing-account/forecaster alerts during arena warm-up; cover bootstrap and stale
  storage reports with watchdog regression checks.

- Detect the migrated PC arena/UI for storage measurement, watchdog health and manual deployments.
  Keep the retired Hetzner writer/tunnel disabled and install trader.slice overrides for both PC runtimes.
  Invalidate filesystem estimates from the previous deployment location.

- Unify live and historical tick callbacks, tick-built closed bars, delayed bid/ask execution and risk.
  Backtests prefer captured quotes, generate deterministic OHLC-constrained paths lazily, and label
  source/coverage/seed/density. Recorded-only and alternate scenarios have separate windows.
- Keep one losslessly compressed PostgreSQL tick copy with verified acknowledgements and a bounded
  server spool. Add 100 GB whole-project/two-year storage reporting, a 70 GB tick quota and watchdog alerts.
- Preserve all 4,561 forward records and the nine account allocations; freeze recorded replay inputs,
  guard cached forecast context and obsolete async callbacks, and recover tick state across restarts.
- Reconcile the full conversation into PROJECT-CONTEXT.md, including the premature old tick deletion
  and the user's final single-copy storage choice.

- Record every valid received Capital bid/ask quote, including repeats and out-of-order source timestamps,
  in a separate durable server journal with arrival times, sequences and connection gaps. Archive
  to losslessly compressed lab PostgreSQL blocks on a one-minute timer; only acknowledged server copies expire.

- Calibrate `visar-night-trading` to 25–50 annual entry opportunities using only 2024 counts; validate
  25 entries in 2025 and 22 through September 2026. All 72 signals filled in the full backtest; preserve
  its losing result ($10,000 → $2.61) and renew the explicit source-specific special demo admission.
- Add published 2024–2027 FOMC/BOJ decision calendars, skip BOJ decisions during the overnight holding
  day, and reject oversized session ranges, weak directional bodies, neutral and reversal days.
- Verify and document the US500 history boundary: older hourly/daily data exists, but the demo API
  returns no pre-2024 minute data for the probes. Coarse candles cannot reproduce this timed strategy.
- Add Visar's US500 night strategy at 1:200: consistent NY-session path classification, 03:27 overnight pullback entry,
  08:27 timed exit and a stop targeting 50% of the run's entry capital (Europe/Tirane). Record its poor
  backtest honestly and admit it to Capital demo through an explicit source-specific user experiment.
- Add durable entry-validity and scheduled-exit deadlines to the SDK and engine; the Capital mirror
  respects expired entries and requests timed closes even without fresh quotes or bars. Preserve the
  ordinary safety/demotion policy and label special demo admissions on the leaderboard.
- Show newly assigned Capital demo runs before their first trade, with no invented performance metrics.
- Persist/reconstruct actual and virtual hourly request budgets across process restarts.
- Recover silently capped transaction history by time bisection; retain unlinked funding/corporate cashflows at account level and label realized trade rankings accurately. Reduce restart replay CPU by activating restored runs only at their resume point.
- Separate Backtest → Virtual engine → Capital demo leaderboards; gate new virtual admissions on current-code backtests, require mature virtual evidence for new Capital slots, and demote in the reverse direction while preserving records. Existing Capital runs remain a calibration cohort.
- Add fresh-quote delayed execution, synthetic API pacing, refreshed dealing/funding rules, stop-distance and execution-margin checks, durable pending commands, native broker trailing stops and null protection removal. Fix Friday weekend funding timing.
- Reconcile actual broker cashflows, recover missing stopped-deal P&L, reject stale queued opens and strengthen confirmation identity. Add execution parity, CPU, latency and payload telemetry.
- Expand virtual execution comparisons under a measured 5,000-run cap. See EXECUTION.md for contract probes, capacity measurements, and remaining model differences.


### Added

- **Daily history for long lookbacks** — the lab pushes daily bars (from its 1-minute history, 2024-01 on) to the arena (`bun run push-history`, nightly; `POST /api/history/daily`), and the arena seeds every 1d series with them at start, so 200-day and 12-month rules trade from the first live day instead of after months of warm-up.
- **13 agents from the research pass** (`research/report.md`): noise-area-momentum, ibs-dip, lrs-sma200, shannon-demon, tsmom-12m, donchian-ensemble, gold-session, crypto-sunday-asia, vol-managed-hold, and the controls bold-play, martingale-monkey, skew-monkey and constant-leverage.

- **Leverage as a run dimension** — every demo and backtest run trades at an account leverage (1:1 … 1:200; crypto and shares at most 1:20). The engine caps size at 0.9 × equity × leverage, closes positions at half the margin, and charges no overnight funding at 1:1 on crypto and shares. New `marginPct` sizing and `ctx.leverage` for agents that use leverage on purpose; an agent may declare `leverage: [...]`. `agents/roster.json` maps each Arena account to a tier (Arena 01 = 1:1 … Arena 09 = 1:200) and each agent to its tiers; the broker sets each account's leverage and mirrors only runs of its tier. Run ids include the tier (`demo:<agent>:<EPIC>:x<tier>:<hash>`), all demo runs restarted once. `check-agent` reports the leverage an agent uses; `review` shows runs per tier. See `DECISIONS.md` → "Leverage tiers".
- **Leverage ladder control agent** (`agents/leverage-ladder.ts`) — buy-and-hold and 20-day trend on US100, GOLD, EURUSD and BTCUSD at every tier with 10% of equity as margin, to show what leverage alone does.
- **Shares** — NVDA, MSFT, AAPL, AMZN, AVGO, META, GOOGL, TSLA (the largest Nasdaq-100 companies); Buy & Hold holds them on the 1:1 account as a fee-free stand-in for US100.

- **Agent lifecycle and babysitting** — verdicts per demo run (early / keep / leader / retire, `packages/shared/src/lifecycle.ts`), `bun run review` (health, capacity, verdicts, what to retire), `agents/roster.json` to retire single agent × instrument runs without changing code hashes, broker promotion/demotion by demo equity once the 450 slots are full, a 10-minute watchdog with desktop notifications (`src/lab/watchdog.ts`, `ops/lab/trader-watchdog.*`), and `agents/LIFECYCLE.md` + `agents/JOURNAL.md` for the scheduled babysitter visits.
  - *Decision*: Policy in shared code so the dashboard and the babysitter agree; watchdog deterministic and frequent, retire/add decisions by Claude twice a week. See `DECISIONS.md` → "Lifecycle and babysitting".

### Changed

- **Restored runs are priced at start** — after a restart, a run holding a position had no price until its first live candle, so the equity saved at start (and that hour's equity point) was its cash balance: a false dip at every deploy. The last stored candle now prices it.
- **Broker checks that a confirmation is about its own deal** — Capital.com's confirmation endpoint returns the account's latest confirmation for any older reference, so a broker stop filling in between handed one close another deal's price (a EURUSD close stored at 0.70113, −$5,019 instead of −$26.64; record corrected). Confirmations must now match the deal's epic, direction, size and id; otherwise reconcile settles it.
- **No overnight funding at 1:1 except on natural gas** — the engine exempted only crypto and shares at 1:1 (Capital.com's July 2024 announcement), but its fees page exempts 1:1 positions on most markets and Arena 01's transactions confirmed it: from 8 to 12 October only NATURALGAS was charged there. Every 1:1 run on indices, metals, oil and FX was being overcharged about 8%/year (gold 6%); 1:1 backtests re-run.
- **Broker waits out closed markets and checks close confirmations** — an open refused because its market is closed (a weekend, not just the daily break) no longer uses up its 4 retries: the broker checks the market status every 5 minutes and opens once it trades again (monkey-b US500 had stayed unmirrored after Friday's close). A close whose confirmation comes back REJECTED stays open and is retried, instead of being recorded as closed and re-attached by the next reconcile (two GBPUSD deals at Sunday's reopen).

- **Broker retries rejected opens** — an open Capital.com rejects (a market's daily break, or an unexplained rejection like buy-hold AVGO's at 00:00 UTC) is tried again up to 4 times, 5 minutes apart, while the paper position is still open; a 4xx on `POST /positions` is recorded as rejected at once instead of waiting for reconcile. Closes refused because the market is closed are logged once as waiting (they already went through when it reopened) instead of as errors every minute.

- **Leaders are judged against the monkeys' t-statistic** instead of their return, since returns scale with leverage.

- **Capital.com client retries gateway errors on safe requests** (GET, account switch) and strips HTML from error messages; a broker job whose account switch fails is retried once. A 504 on `/session` had dropped one job.

- **Broker mirror fits every run into nine hedging accounts** — accounts are now tracked by accountId (names can change; deals are re-attached by deal id), only "Arena…" accounts are used (`BROKER_ACCOUNTS` is gone; Visi stays the user's), every account is switched to hedging mode so it holds many runs per instrument, and orders are 0.2× the paper size with 50 runs per $100,000 account: all 392 live runs fit in 9 accounts (capacity 450). Top-ups are sized against the deposit cap and retried daily; renaming an account away from the prefix closes the arena's deals there; a run never has two open deals.
  - *Decision*: Capital.com allows 10 demo accounts per login, and netting accounts can mirror only 108 of 392 runs on nine accounts. Hedging mode removes the one-run-per-instrument limit; 0.2 is the smallest scale whose rounding stays negligible (0.7% of backtest trades below minimum size). See `DECISIONS.md`.
- **Broker mirror spans many demo accounts** — the mirror now uses Gerti plus every Capital.com demo account whose name starts with "Arena" (picked up within a minute, topped up once to $100,000, 10 runs each at exactly the paper size), assigns every live run to a free slot (one run per instrument per account, best demo equity first, sticky), and closes deals whose paper position is gone. One session switches between accounts, verified after every switch and re-login. The dashboard's Broker page lists accounts, coverage and how many more accounts are needed, and runs can be excluded by hand. Env: `BROKER_ACCOUNTS` (`Gerti:5`) and `BROKER_ACCOUNT_PREFIX` replace `BROKER_ACCOUNT`/`BROKER_ALLOCATION`.
  - *Decision*: One account nets positions per instrument, so mirroring all 392 runs takes ~40 accounts; finding accounts by name lets the user add capacity without a deploy and keeps their own accounts out of reach. See `DECISIONS.md` → "Broker mirror across many demo accounts" for the request budget.
- **Shared request pacing** — the arena's candle poller and broker share one `RequestPacer` (~6 req/s of the login's 10); lab tools default to ~3.3 req/s; logins are spaced ≥1.1 s (Capital.com allows 1/s per API key). The per-minute order cap (20) is gone: bursts queue instead of being dropped; opens are capped at 600/hour (demo limit 1,000).

- **v2 platform: agent SDK, shared-indicator engine, live demo arena, dashboard** — replaced the v1 blueprint/`AgentRunner` framework with a one-file agent contract (`defineAgent`, see `agents/GUIDE.md`), an engine shared by backtests and live demo (`src/engine`), a Hetzner service that forward-tests every agent × instrument on live Capital.com demo prices (`src/arena`), lab tooling on the PC (`src/lab`), a TimesFM 3 forecaster on the GPU (`apps/forecaster`) and a rebuilt dashboard. 12 USD-quoted instruments, 25 agents (+ variants), two control agents. See `ARCHITECTURE.md`.
  - *Decision*: The demo leaderboard is the ranking and the backtest is context, because backtests can be overfit and live prices cannot — a coin-flip control agent landing near the top of the backtest makes the point on the dashboard itself. Every agent gets a demo run (paper fills at live quotes, $10k each) instead of real orders, because one $1,000 demo account cannot host hundreds of agents (netting, margin, min sizes); a few runs are mirrored as real orders on Gerti to measure execution drift.
  - *Decision*: Agent code is hashed and a changed file starts a fresh demo record, so a track record always belongs to one exact version of the code.
  - *Decision*: Indicators are streaming and cached per (instrument, timeframe), so 300+ agents share one computation; agents call `ctx.ta.ema(20)` instead of maintaining indicator state. Backtests of ~35 agents on 2.75 years of 1-minute data take ~15 s per instrument.
  - *Decision*: Agents use mutable `ctx.state` and imperative `ctx.buy/sell/close` rather than returning orders and new state, because that is the shape LLMs write correctly on the first try; determinism is kept by `ctx.random()` and enforced by `check-agent`.

### Added

- **Overnight funding, margin close-out, trailing stops, intraday session close and per-minute historical spreads** in the simulation, using Capital.com's current funding rates and dealing rules.
- **Multi-instrument ingest from the demo API** (`bun run ingest`), resumable, storing spread and tick volume per minute. The old ingest used the live API URL; no code path reaches the live API anymore.
- **TimesFM 3 forecasts** (`ctx.forecast`): live through the SSH tunnel, precomputed for backtests (`bun run forecasts`).
- **Gerti broker mirror** with rate limits, a kill switch at 50% of the allocation, foreign-position protection and lost-confirmation adoption.
- **Engine tests** (`src/engine/engine.test.ts`) for bar building, indicators, fills, sizing, stops, funding, sessions and determinism.

### Removed

- v1 engine (`src/core`, `src/run`, `src/api`, `src/providers`), blueprints and batch scripts.
- **v1 database and tick recorder** — dropped the v1 PostgreSQL tables (`ticks`, `tick_instrument_stats`, `tick_bench`, `runs`, `fills`, `equity_snapshots`, `agent_states`) and a duplicate candles index (12 GB → 1.7 GB), and removed the Go tick recorder (`cmd/record-ticks`) and `src/data/schema.sql`. `bun run ingest` now creates the only table, `candles`.

## Before v2

### Fixed

- **`tick-stats` no longer pegs PostgreSQL with a full-table aggregate** — the old CLI recomputed `COUNT(*)`, `MIN(timestamp)`, and `MAX(timestamp)` from `ticks` every run, which forced a parallel sequential scan across ~34.6M rows and saturated multiple CPU cores. Added an exact `tick_instrument_stats` summary table, update it incrementally inside the recorder's insert path, and changed `tick-stats` to read that summary instead. The CLI now stays O(number of instruments) after a one-time backfill for existing instruments.
  - *Decision*: Indexing would not make an exact grouped `COUNT(*)` over the whole `ticks` table cheap enough; Postgres still has to touch essentially all rows. A materialized view would only move the same full scan to refresh time. Maintaining exact per-instrument counters and first/last timestamps during insert is the only approach here that removes the repeated scan entirely while preserving exact numbers.

### Changed

- **Tick recorder rewritten from Bun/TypeScript to Go** — the Bun runtime's JavaScriptCore GC spawned 7 HeapHelper threads that consumed ~9% CPU for a workload that's fundamentally "receive WebSocket → batch INSERT to postgres." The Go rewrite does identical work at 0.2% CPU and 7 MB RAM (down from 9.2% CPU and 61 MB RAM). Binary at `cmd/record-ticks/`. Removed `src/data/record-ticks.ts`.
  - *Decision*: Profiled per-thread CPU and found the main bun thread used only 1.9% — the remaining 7.3% was JSC's GC helper threads doing unnecessary work on a tiny heap. `--smol` flag reduced memory but not GC thread count. `CPUQuota` capping was a band-aid. Go's runtime has no equivalent overhead for this pattern (listen → buffer → batch write). Kept the same reconnect logic: exponential backoff on auth failure, 30s watchdog, 60s ping keepalive. The TypeScript version remains as the reference implementation for the agent framework's broader use of CapitalSession, but the long-running daemon is now Go.

### Fixed

- **Leverage had no effect on backtest results** — 20× and 200× leverage produced identical trade outcomes because the framework lacked position-level margin liquidation. The only liquidation check was `equity <= 0` (total account wipeout), which is effectively the same threshold regardless of leverage. Added margin liquidation: when a position opens, the framework computes a liquidation price based on `entry × (1 ± 0.5/leverage)`. At 200× leverage, a 0.25% adverse move triggers liquidation; at 20× it takes 2.5%. This makes leverage a first-class risk factor. Re-running the Donchian sweep now shows 200× leverage producing 1,398 liquidations on 5m (vs 0 at 20×) with dramatically different PnL (-$5,459 vs -$775).
  - *Decision*: Liquidation price is computed once at position open and stored in the runner (not in the Position type, which is agent-facing). PositionMonitor checks it with highest priority (before SL/TP/account-level equity check). The 50% of margin threshold matches Capital.com's close-out rule. Using a pre-computed price level (rather than a per-tick margin calculation) is both simpler and faster — just a price comparison, same as SL/TP.

- **AgentRunner test fixture used obsolete tradingHours format** — test instrument had `{ timezone, open, close }` (old format) instead of `{ timezone, gaps: [...] }` (current format). Updated to use gap-based trading hours.

- **Tick recorder: dead on failed connect** — `ws.onclose` was set inside `ws.onopen`, so if the WebSocket failed to connect (DNS failure, server down, TLS error), `onopen` never fired, `onclose` had no handler, and the process went silent forever with no reconnect. Moved `onclose` outside `onopen`.
  - *Decision*: The WebSocket spec guarantees `onerror` is always followed by `onclose`, so placing the reconnect logic in `onclose` (outside `onopen`) handles both failed-connect and mid-session-disconnect cases in one place. No need for separate `onerror` reconnect logic.

- **Tick recorder: stale tokens on reconnect** — on reconnect, the old code reused cached session tokens that had expired hours ago. The WebSocket would connect but the subscription would silently fail. Now re-authenticates the REST session (`session.connect()`) before every WebSocket connection.
  - *Decision*: Considered refreshing tokens only after a failed subscription, but Capital.com gives no explicit error on stale-token subscriptions — it just silently ignores them. Pre-emptive re-auth on every reconnect is the only reliable approach. `CapitalSession.connect()` is idempotent (stops old keep-alive timer before starting new one), so calling it repeatedly is safe.

- **Tick recorder: no data watchdog** — if the subscription silently failed (server accepts WS but ignores subscribe), nothing detected the absence of ticks. Added a 30-second watchdog that forces reconnect if no ticks arrive.
  - *Decision*: 30 seconds chosen because US100 typically produces multiple ticks per second during market hours. During market closed hours (weekends), the watchdog would trigger repeatedly but that's harmless — it just re-authenticates and reconnects, which is cheap. Considered a market-hours-aware watchdog but the complexity wasn't worth it; reconnecting during closed hours costs nothing.

- **Tick recorder: unhandled rejections crash process** — any async throw (DB hiccup, network blip) would crash bun silently. Added `unhandledRejection` and `uncaughtException` handlers that log but keep the process alive.
  - *Decision*: For a long-running recorder, availability matters more than correctness on any single tick. A DB hiccup losing a few ticks is acceptable; the process dying and losing hours of data is not. The handlers log with timestamps so we can audit what went wrong.

### Added

- **Framework validation document** (`VALIDATION.md`) — documents all verification work: the leverage bug and fix, individual trade trace against raw candle data (5 trades verified with PnL match), Monte Carlo survival analysis, candle aggregation timing analysis, and known limitations (entry candle gap, candle-level precision, fill timestamp lag, static spread).
  - *Decision*: Created a dedicated file rather than adding to DESIGN.md because validation is empirical evidence about correctness, not architecture. Includes the candle timing nuance (fill timestamps use candle start time, position actually opens up to `timeframe - 1 minute` later) which initially appeared to be a liquidation bug but is correct behavior.

- **Donchian Channel Breakout agent** (`agents/donchian-breakout/factory.ts`) — configurable breakout agent with ATR-based stops, risk-reward targeting, and risk-based position sizing (2% equity per trade).
  - *Decision*: Factory pattern (not a static agent file) because the Monte Carlo sweep needs to create 108 variants with different parameters. Risk-based sizing (equity × riskPct / SL distance) chosen over fixed size so the agent adapts to volatility and account equity. ATR period fixed at 14 (standard Wilder's) — not worth sweeping since it's well-established.

- **Donchian Monte Carlo sweep** (`src/run/batch-donchian.ts`) — 108-combination parameter sweep across channel length (20/50/100), ATR stop multiple (1/2/3×), reward ratio (1.5/2/3×), timeframe (1m/5m), and leverage (20/200×). 3 years of US100 data, realistic slippage, no artificial drawdown cap — positions liquidate naturally and agents keep trading until capital depletion.
  - *Decision*: 1m runs use SyntheticTickFeed (600 ticks/candle) for sub-minute SL/TP precision. 5m runs use plain BacktestFeed because the 1m candles already provide 5 real SL/TP checks per 5m period. No `maxDrawdown` set — the natural lifecycle (position liquidation → new position → repeat until capital depleted) plays out fully. Results: all 1m runs depleted to zero. Best 5m run (ch100, ATR×3, RR×3, 20× leverage) nearly broke even at -$399 (-4%) over 3 years with profit factor 1.00 and Sharpe 0.58. Wider stops and longer channels survive longest. Donchian breakout on US100 has near-zero edge — not enough to overcome slippage and spread.

- **Market search CLI** (`src/data/search-markets.ts`, `bun run search-markets <query>`) — searches Capital.com's `GET /markets?searchTerm=` endpoint and prints matching instruments with epic, name, type, and current bid/ask. Use this to discover epic codes before adding them to `RECORDED_EPICS`.
  - *Decision*: Built as a thin CLI wrapper around `CapitalSession.get()` rather than a separate fetch, so it gets free auto-reauth on 401. No caching or local instrument DB — just a live search against the API, which is the simplest approach and always returns current data.

- **Synthetic tick generator** (`src/core/feed/TickGenerator.ts`) — generates realistic tick data at 600 ticks/minute using an Ornstein-Uhlenbeck process with jumps.
  - *Decision*: OU process chosen over pure random walk because real tick data shows slight mean-reversion (autocorrelation -0.023). Jumps added as a separate Bernoulli-triggered component because real US100 data has fat tails (P99 move=1.5 vs σ=0.47, and extremes up to 11pts — far beyond Gaussian). Calibrated from 5,291 real ticks: σ=0.47 at 115 ticks/min, scaled to 600/min via variance-time rule (σ_target = σ_observed × √(observed_rate/target_rate)). Factory method `fromInstrument()` chosen so callers don't need to know the calibration math — just pass instrument info and get sensible defaults. 15 tests.

- **Realistic bidirectional slippage** (`SimulatedExecution`, `type: 'realistic'`) — new slippage mode that simulates 200–500ms execution delay using the tick generator. Price moves naturally during the delay, producing both positive and negative slippage.
  - *Decision*: The existing slippage modes (`none`, `fixed`, `random`) are all adversarial — they always hurt the trader. Real slippage is bidirectional: price can move for or against you during the execution delay. Rather than adding a bias parameter to the existing random mode, we built on the tick generator to simulate actual price movement during a 200–500ms window. This is more physically realistic: the "slippage" isn't a number we add/subtract, it's the natural consequence of price moving while the order executes. 200–500ms delay range chosen to match real broker execution times for CFDs. Take-profit still fills at exact level because TPs are limit orders (broker-side), not market orders. 10 new tests.

- **Synthetic tick feed** (`src/core/feed/SyntheticTickFeed.ts`) — upgrades candle-only backtests to tick-level precision. For each minute candle, generates ~600 ticks using constrained Brownian bridges that respect the candle's OHLC.
  - *Decision*: Constrained Brownian bridge chosen over unconstrained TickGenerator because the ticks must respect known OHLC boundaries — we can't let synthetic ticks wander outside the candle's actual high/low. Algorithm: 4 waypoints (open, high, low, close) placed at index 0, two random interior indices, and N-1; Brownian bridges connect consecutive waypoints with realistic noise clamped to [low, high]. This is better than linear interpolation (which produces unrealistic triangular paths) and better than unconstrained generation (which can't guarantee OHLC). The feed implements `PriceFeed` so it's a drop-in replacement for `BacktestFeed` — same interface, but ticks flow through `onTick→processTick` before each candle, giving per-tick SL/TP precision. 17 tests.

- **Feed comparison script** (`src/run/compare-feeds.ts`) — runs the same agent across candle-only, real tick, and synthetic tick feeds for the same period, then prints side-by-side results. Validates that tick-level SL/TP precision produces meaningfully different outcomes vs candle-only backtesting.
  - *Decision*: Built as a standalone script (not a test) because it requires DB access and produces human-readable output for analysis. Uses the trend-follower 1m agent rather than EMA crossover because EMA needs 150 min warmup (30 × 5m candles) vs trend-follower's 1 candle. Includes a Part 2 with a full week of candle data to get statistically meaningful trade counts. Results confirmed: synthetic tick mode caught stops mid-candle, producing 36 trades vs 61 in candle-only mode — a ~40% reduction in trade count for the same period, validating that tick-level precision materially changes backtest outcomes.

- **Tick data disk usage monitor** (`src/data/tick-stats.ts`, `bun run tick-stats`) — shows per-instrument tick count, date range, days of data, ticks/day growth rate, total table size on disk, bytes per tick, and projected 1-year storage.
  - *Decision*: Built as a standalone CLI script rather than an API endpoint because it's a diagnostic tool for the operator, not something agents or the UI need. Uses `pg_total_relation_size('ticks')` which includes indexes, giving the true disk footprint. Projects 1-year storage using current ticks/day rate, which is useful for capacity planning as we add more instruments.

- **Multi-instrument tick recording** — tick recorder now subscribes to all instruments in `RECORDED_EPICS` (defined in `instruments.ts`) on a single WebSocket connection. Added BTCUSD alongside US100. Includes a 40-instrument guard matching Capital.com's WebSocket subscription limit.
  - *Decision*: The `RECORDED_EPICS` list in `instruments.ts` is the single source of truth for which instruments to record. A top-level guard throws at import time if the list exceeds 40 (Capital.com's per-subscription limit, see `DECISIONS.md`). The quote payload's `epic` field identifies which instrument each tick belongs to, so no separate connections or routing logic is needed — just one subscription with multiple epics. BTCUSD added first alongside US100 because it trades 24/7 (no market hours gaps), making it useful for validating the recorder runs continuously.

### Improved

- **Tick recorder: timestamped logging** — all log output now includes ISO timestamps for debugging outages.
- **Tick recorder: SIGTERM handling** — added `SIGTERM` handler alongside `SIGINT` for clean shutdown when killed by process managers.
- **Tick recorder: reconnect deduplication** — `scheduleReconnect()` guards against multiple concurrent reconnect attempts (e.g. watchdog + onclose firing at the same time).
  - *Decision*: Without dedup, the watchdog and `onclose` can both call `connect()` within the same tick, creating two parallel WebSocket connections competing for the same subscription. A simple boolean flag prevents this.
- **Tick recorder: exponential backoff for auth failures** — auth failures now back off exponentially (3s, 6s, 12s, ... up to 60s) instead of retrying every 3s. Resets on successful auth.
  - *Decision*: Capital.com's POST /session endpoint is limited to 1 req/sec per API key (see `DECISIONS.md`). The old 60-second reconnect loop was hammering auth and triggered a 429 rate limit after 2 days. Fixed 3-second retries could still loop too aggressively during sustained outages. Exponential backoff with a 60s cap balances recovery speed with API courtesy.
- **Added `DECISIONS.md`** — documents Capital.com API limits and their implications for the tick recorder, WebSocket subscriptions, and session management. Referenced from `CLAUDE.md`.
