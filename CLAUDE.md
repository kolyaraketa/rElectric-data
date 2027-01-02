# rElectric Data

This independent Node.js 24 service prepares the twelve GPV schedules and seven emergency classifications for Kyiv Oblast. Snapshot preparation uses Node built-ins and Git. GPV 6.2 and all-group images use the locked WebAssembly renderer. [MODELS.md](MODELS.md) defines the v1 contract consumed by [rElectric](https://github.com/kolyaraketa/rElectric).

## Local commands

```sh
npm ci --ignore-scripts
npm test
npm run test:renderer
node scripts/parity.js ../rElectric
npm run replay -- /path/to/outage-data-ua
node src/prepare.js local /path/to/outage-data-ua a6307a9713492814ac9ad70a6b8cd5b7a5349672 out 2026-12-03T08:03:43Z
```

Use a new output directory. Replay and parity take local reference checkouts and read pinned Git objects. Replay needs the Kyiv Oblast blobs across the entire range. Use a full clone or a prehydrated partial clone. The fixture preserves the provider's Ukrainian text and its commit, blob, and attention hashes.

## Standalone schedule PNGs

```sh
mkdir -p out
node scripts/render-schedule.js test/fixtures/gpv-6-2-current.json out/gpv-6-2.png
node scripts/render-schedule.js test/fixtures/gpv-6-2-current.json out/gpv-6-2-changes.png test/fixtures/gpv-6-2-previous.json
```

The CLI reads local v1 snapshots and creates a GPV 6.2 PNG at a new output path. Compare revisions from the same stream in generation order. The review job runs the separate renderer suite after the preparation tests. The example snapshot was prepared from the Kyiv Oblast data accepted on 4 December 2026 at 08:25 Kyiv time. The previous fixture is synthetic and exercises one added and one cancelled half-hour.

The standalone layout follows the published GPV 6.2 image. The all-groups layout uses the same cell and grid renderer. The bundled Liberation Sans 2.1.5 font and locked WebAssembly rasterizer keep rendering independent of host fonts and browsers. Chromium text antialiasing and upstream palette quantization account for visible pixel differences. The two GPV 6.2 fixture outputs are 1325 × 413 pixels. A second dated row adds 57 pixels. Change swatches use local red and green fills and Ukrainian labels. The upstream frame, chart styles and outage icon were inspected read-only. The outage paths are bundled under the upstream MIT license. [Published GPV 6.2 PNG](https://github.com/uapowerguardkit/outage-data-ua/blob/cbe50f1880e35e45100e6273b6d4a5053c6aa5c1/images/kyiv-region/gpv-6-2-emergency.png) · [Published matrix PNG](https://github.com/uapowerguardkit/outage-data-ua/blob/cbe50f1880e35e45100e6273b6d4a5053c6aa5c1/images/kyiv-region/gpv-all-today.png)

## Processing and publication

1. Pin upstream `main` and read changes to `data/kyiv-region.json` in first-parent order. Deepen the shallow fetch to 512 and then 4,096 commits when needed. A fresh stream starts at the pinned head. When the saved cursor is absent, attempt a verified history bridge. Catch-up aborts if continuity cannot be proven or a required Git object is unreadable. A deleted, malformed, unsupported, or oversized regional document is an unavailable observation and catch-up can continue to later commits.
2. Validate the parser status, observation clocks, dated schedule containers, and announcement evidence separately. Provider-clock regressions are ignored. Proven first-parent descendants can change accepted content at an equal source clock. The snapshot can retain a confirmed emergency state while current evidence is unavailable. Operational transitions come from source observations. Wall-clock evaluation updates evidence availability without producing notification events.
3. Persist the upstream cursor, clocks, stream identity, generation, latest 128 events and their immutable payloads in one tree. Publish on accepted-content or evidence changes, a verification refresh, 96 regional revisions since the saved cursor, or an hourly heartbeat. The heartbeat measures the service's progress even when upstream has stopped updating.
4. Push one root commit to both `prepared-data-v1` and `prepared-data-v1-guard` in one atomic transaction, with exact leases on both refs. A healthy adopted clock joins this transaction on both clock refs. A retry rereads all applicable refs and validates the checkpoint, event chain, and full generated tree before proceeding. After a lost acknowledgement, each ref pair must match the exact attempted transaction. A concurrent writer must recompute from the winning checkpoint. GitHub controls retention of unreachable commits and caches.

The producer prepares and decodes new GPV 6.2 and all-group PNGs before building the transaction. It loads WebAssembly for new inputs or image repair. The guarded commit contains the six standard PNG paths, the additional delivery PNGs that have distinct render inputs, their provenance manifests, and the JSON outputs. Recovery verifies the guarded refs, checkpoint and JSON tree before rebuilding PNGs. See the group and date comparison rules in [MODELS.md](MODELS.md). With delivery diffs enabled, one read of the existing D1 database supplies the actual dated main receipts, the latest dated aggregate receipts, and the viable same-date predecessor jobs. The producer retains the observed prior guarded revision as a potential aggregate predecessor across dispatch races. It renders this bounded set, and the Worker checks receipts again at dispatch. Changes to the comparison plan can produce a fresh generation without a schedule event. Renderer and image repair work stays in this producer.

The write job uploads each distinct validated PNG to the private Standard R2 bucket with conditional creation and verifies its content type, byte count and raw SHA-256 by reading it back. It publishes both guarded refs only after the entire image set passes. The workflow uses the runner's AWS CLI. The producer permits at most fifteen distinct PNG objects of 1 MiB each, one main comparison, and four aggregate predecessors per date. The main manifest is capped at 4 KiB, the one dated pair manifest at 1 KiB, and the aggregate manifest at 16 KiB. The R2 upload and readback share a 90-second deadline with a 12-second cap on each command. Historical Git lookup has a separate 35-second budget with a 10-second cap per command. Set `R2_ACCOUNT_ID` and `R2_IMAGE_BUCKET` as repository variables and put `R2_IMAGE_ACCESS_KEY_ID` and `R2_IMAGE_SECRET_ACCESS_KEY` in Actions secrets. Scope the credential to Object Read & Write for the dedicated image bucket. Only the publish step receives it. Failed attempts leave unreachable sets for the consumer's bounded cleanup. Keep object expiration disabled.

Verification and publication install locked runtime dependencies with lifecycle scripts disabled, including the PNG decoder. Only the optional observation job installs browser tooling. Manual dispatch defaults to read-only preview in its own concurrency group. Publication requires the fully qualified default-branch ref, the intended repository, and `ENABLE_DATA_PUBLICATION=true`. The publish job compares the ref case-sensitively before checkout or credential use. First publication also needs an explicit manual dispatch with both `publish` and `bootstrap` selected. Both generated refs must be absent. The write job uses the standard repository token. Each attempt has 180 seconds, with one retry, a seven-minute step limit and a ten-minute job limit.

Run `node --test test/fallback.test.js` for the December 30, 2026 fallback revisions and primary recovery. Release a compatible Worker first. Keep consumed observations behind the existing checkpoint. The Worker repository's offline `scripts/recover-december-30.mjs` reconstructs historical coverage separately without publishing events or advancing verification clocks.

## Release and configuration

Review the changes against `origin/main` and run the relevant local checks. Pull requests and nonpublishing dispatches use `verify` with read-only contents permission, runtime dependencies, tests and renderer checks. A nonpublishing dispatch also runs a preview. The external scheduler invokes the publishing path on the default branch. A source push requires no additional dispatch. Do not create a second scheduler.

| Scope | Configuration |
| --- | --- |
| Repository variables | `ENABLE_DATA_PUBLICATION=true`, `SCHEDULE_DIFF_DELIVERY_ENABLED=true`, `R2_ACCOUNT_ID`, `R2_IMAGE_BUCKET` and `SCHEDULE_D1_DATABASE_ID` |
| Publisher secrets | `R2_IMAGE_ACCESS_KEY_ID` and `R2_IMAGE_SECRET_ACCESS_KEY` for the image bucket, `SCHEDULE_D1_READ_TOKEN` for read-only delivery receipts |
| Observation secrets | `DTEK_CITY`, `DTEK_STREET` and `DTEK_BUILDING`. Never include their values in reports, files, screenshots or logs. |
| Scheduler | `GITHUB_TOKEN` in Apps Script properties. `SCHEDULER_TRIGGER_UID` identifies the one installed trigger. |

After an authorized change lands, match the next automatic run's commit to `main`. Check the actual lookup step and output transfer separately from workflow success. Confirm the publishing tests, preparation result, equal tips within each pair and valid clock anchor. Compare stream, generation and event high-water with the last known good publication. Unchanged inputs can leave all refs stationary.

### Delivery and rollback

The Worker selects `EMERGENCY_NOTIFICATION_SOURCE=address`. It baselines the first valid projection silently and sends only current activation and recovery notices. The producer keeps preparing both projections. For address delivery rollback, release `district` explicitly through [Worker CI](https://github.com/kolyaraketa/rElectric/blob/main/CLAUDE.md#source-switching). Preserve the guard, clock refs, D1 cursor and delivery claims. A failed lookup never requests a district fallback.

For a producer regression, restore compatible source on `main` through the normal review and release path. Never roll back generated refs, recreate a missing clock from a snapshot or reset the stream. Keep the reader compatible with the retained checkpoint and any queued image references. A downgrade that cannot read the current manifest requires the drain below.

### Restore a legacy-compatible generation

1. Hold normal producer dispatch and let running producer jobs finish. Keep the current variant guard in place. Run the authorized `rElectric` release workflow with `SCHEDULE_RELEASE_MODE=draining`. Check that the compatible Worker has `SCHEDULE_CUTOVER_PAUSED=draining`, with continuation, Queue and receipt webhook paths available for accepted work.
2. Drain variant jobs through the compatible Worker. Use the Worker's drain and retirement procedure for staged unsent variant main intents. Reconcile ambiguous main and aggregate sends from verified Telegram evidence. Once drained, hold continuation, Queue and webhook writers. Require `SCHEDULE_RELEASE_MODE=paused node scripts/verify-schedule-release.mjs before` in `rElectric` to pass and confirm `SELECT COUNT(*) AS n FROM schedule_delivery_images` returns zero.
3. Keep the holds in place, set `SCHEDULE_DIFF_DELIVERY_ENABLED=false`, and authorize one explicit producer run with `publish=true` and `bootstrap=false`. The compatible producer reads the current guard and creates a fresh generation with six legacy PNG paths and legacy-sized manifests. Verify both refs, stream and event continuity, and the R2 references.
4. Downgrade only after the replacement guard is verified and the [Worker downgrade gate](https://github.com/kolyaraketa/rElectric/blob/main/CLAUDE.md#schedule-diff-rollout-and-recovery) passes. Preserve D1 receipts and the monotonic cursor. Resume normal producer dispatch and Worker admission after confirming the receiving Worker accepts the fresh legacy generation.

## Regional announcements

The reader remains optional and disabled unless separately configured. Run `node --test test/regional.test.js test/fallback.test.js` for ambiguous cancellations, including timing on separate lines, and independent emergency observations. A new restriction observation must not advance schedule verification or manufacture a schedule event.

Only enable a channel after its operator authorizes the intended use and admits a dedicated [Telegram bot](https://core.telegram.org/bots/faq#what-messages-will-my-bot-get). Keep the reader exclusive to this workflow, with no webhook or other poller. Never reuse the Worker delivery bot or a personal session. Leave the settings absent to disable acquisition.

- Put the reader token in the Actions secret `REGIONAL_BOT_TOKEN` and set the Actions variable `DTEK_CHANNEL_ID` for `@dtek_ua`, `UKRENERGO_CHANNEL_ID` for `@Ukrenergo`, or both. Use distinct signed decimal [channel IDs](https://core.telegram.org/api/bots/ids) verified with the operators. Only the guarded publication step receives these settings.
- Each publication attempt reads one [getUpdates](https://core.telegram.org/bots/api#getupdates) page independently of the address result. It confirms the consumed page only after guarded success or a validated no-op. A lost acknowledgement permits replay. An empty page cannot verify membership. Check a genuine new operator post and its original clock before relying on coverage.
- There is no preview or mirror fallback. The schedule form can disappear. Its absence provides no recovery evidence. [XOTT69/dtek](https://github.com/XOTT69/dtek/blob/main/src/emergency.mjs) informed the geographic and recovery rules. Its latest status lacks a reliable edit clock and a complete sequence of confirmations. The MIT notice is in `src/regional.js`.

The schedule [fallback](https://github.com/uapowerguardkit/outage-data-ua/issues/55#issuecomment-8212893038) uses the same monitor that publishes `kiivska-oblast`. Counting both flags as corroboration can double-count one observation. The [bulletin selector](https://github.com/uapowerguardkit/outage-data-ua/blob/3f5bf262493bb053fd49918ade0701e275c039f3/plugins/regions/shared/emergency-status.js) can retain an announcement for 24 hours. Repeated Git commits can carry the same regional file. Keep these signals out of the regional reader. A challenge page, missing form or failed directory lookup says nothing about recovery.

Run `node --test test/regional-updates.test.js test/regional.test.js test/git.test.js` offline. For the December incident replay, use the sibling Worker checkout with dependencies installed in both projects and run `RELECTRIC_DATA_REPLAY=1 npm test -- tests/integration/regional-replay.test.js`. The replay uses simulated Telegram updates and building responses.

With the pinned Git object available, run `RELECTRIC_BASELINE_REPLAY=1 node --test test/checkpoint.test.js test/regional.test.js`. The round trip uses the archived `da4404d` modules in a temporary directory. A district change in that version can omit the regional projection. Validate the original tree first. The next advance restores the projection from the retained history. An incomplete legacy history without its projection requires recovery from a verified checkpoint.

## Isolated building lookup

**Five-minute diagnostic handoff (2027-01-02).** On `experiment/address-observer-proxy`, verified `b8a1981f5e1884fbc7aab85952fc736d50ec186d` (77 tests). Fresh UA observations cost 1,774,148 provisional bytes in run 53320242287 and 1,198,842 with images, fonts and media filtered in 53342233756. The document alone used 226,932 bytes. Final billing is pending. Target 800,000,000 bytes per 8,928 checks including failures and startup. Never reuse outage data.

Current investigation only, per user authorization, superseding the earlier per-attempt and hard-cap checks below. Manual nonpublishing experiments, existing CAPTCHA-off zone, experimental commits and pushes only. Stop at 10 sequential sessions, 20,000,000 cumulative reported bytes or untrackable usage. This threshold cannot cap billing. No funding, production changes, scheduling or publication.

Run 53344017950 (`5e4c251`) stopped at connection after 15.38 s, before navigation. The 19:07:51 dashboard row (0 B, no navigation) is plausible but outside the 19:07:45 UTC job end. Billing unconfirmed. Reserve 2 MB for this attempt. Existing CAPTCHA-OFF confirmation and a 4,990-credit reading are on record.

Run 53344787311 (`59053ff`) reached UA record validation at 631,333 B but returned a 10–15 minute old update. Rejected before any repeat. Run 53344972766 (`9056952`) skipped generic UI bundles and explicitly revalidated POSTs. It used 581,739 B and again returned a 10–15 minute old update. Both were rejected. Run 53345354062 (`c227dd3`) stopped at a readiness challenge, 39,179 B. Do not repeat the script suppression configuration. Run 53346008250 (`9730881`, 298 tests) used provider ad filtering. Its first building update was 425,498 ms old. At +5 min the request stage stopped with unknown cause, 695,404 B last reported. Run 53347255495 (`1273ad2`, 298 tests) completed four UA requests with interval HEAD checks, 631,690 + 14,826 + 18,530 + 149,349 = 814,395 B. Provider ages 1,053 / 275 / 575 / 875 seconds. Only one fresh slot, series rejected. Six sessions used, 2,762,050 B provisional plus 2 MB reserved. Next, separate traffic between slots from the actual lookup and measure source timestamp progress over a longer session.

Configure `DTEK_CITY`, `DTEK_STREET` and `DTEK_BUILDING` as private Actions secrets with exact selection values. Each publication dispatch waits for the optional three-minute, read-only `observe` job. After checking the exact default branch, the runner checks only whether secrets are present. Missing configuration skips checkout, Node setup, dependency installation and browser startup. Partial configuration also produces a warning.

Only the lookup step receives the three values. Checkout credentials are not persisted. The job installs the pinned Playwright development dependency and requires sandboxed runner Chrome. The lookup stops on protection challenges and has a 50-second limit plus a five-second termination grace period.

For a nonpublishing diagnostic, use Node 24, sandboxed Chrome and `npm ci --ignore-scripts --include=dev`. Supply the same three private address values to each command. Run each route separately, including when the first exits nonzero.

```sh
umask 077
mkdir -p out
# Leave all DTEK_PROXY_* variables unset for this process.
node scripts/diagnose-address.js direct > out/address-direct.json
# Set only DTEK_PROXY_SERVER for this process.
node scripts/diagnose-address.js proxy > out/address-proxy.json
```

Use one authorized `http://host:port` (CONNECT) or `socks5://host:port` endpoint without embedded credentials, paths, queries or fragments. Authenticated proxy credential isolation remains unresolved. The locked Playwright client can answer origin authentication challenges with proxy credentials. Keep `DTEK_PROXY_USERNAME` and `DTEK_PROXY_PASSWORD` unset throughout this experiment and exclude proxies requiring authentication. Leave origin TLS verification enabled.

The branch-only `diagnose` job runs on a manual dispatch of `experiment/address-observer-proxy` with both publication inputs false. By default it installs the signed Ubuntu package and attempts consumer Free registration with stdin closed. Consent prompts stop setup. Only select `accept_warp_terms` with explicit authorization for Cloudflare's application terms. The job selects proxy mode before connecting and checks the client-owned loopback listener with an unauthenticated SOCKS5 handshake. Setup and cleanup run separately from the address step. Cleanup disconnects, deletes the registration and stops and removes the client.

The [comparison](scripts/compare-address.js) checks Cloudflare trace and neutral HTTPS egress using the observer's Chrome settings. Require WARP off for direct controls, WARP on for the local proxy and distinct exits. Run direct, WARP and direct again in fresh browsers. A validated WARP result triggers one more bracketed comparison approximately five minutes later. A DTEK rate limit stops further building requests. WARP provides no country selection. Neutral measurements cannot prove which IP DTEK saw.

Each command starts the real observer in a fresh process with the same deadline, discards its job output and writes only the sanitized diagnostic to stdout. Only `ok` exits successfully. For a separately authorized Actions diagnostic, reuse the read-only Ubuntu 24.04 job setup with checkout credentials disabled. Bind secrets only in the corresponding diagnostic step and redirect to a private file under `$RUNNER_TEMP`. Skip publication and artifact uploads. The scheduled workflow passes no proxy settings.

**One managed browser session.** The optional Browser API route skips WARP. The provider's browser processes the private address. Before each dispatch, verify the following privately.

1. Use an existing enabled Bright Data **Browser API** zone approved for the address. Confirm [CAPTCHA Solver](https://docs.brightdata.com/products/scraping-browser/features/captcha-solver) is off in that zone's Configuration before selecting `bright_data_free_check`. The diagnostic relies on this confirmation and sends no session solver command. Check recording and retention settings. Keep credentials, session identifiers and raw logs private.
2. Check Billing overview → Free credits or [the read-only credits endpoint](https://docs.brightdata.com/api-reference/account-management-api/Get_free_tier_credits) outside Actions. Confirm the experiment budget and remaining credits. [Exhaustion](https://docs.brightdata.com/general/account/billing-and-pricing/free-tier) permits overage and [zone limits](https://docs.brightdata.com/general/account/billing-and-pricing/faqs) can lag. Without separate authorization for an uncapped diagnostic, require an enforceable bound.
3. In repository Settings → Secrets and variables → Actions, use separate diagnostic secrets `BRIGHT_DATA_BROWSER_USERNAME` (base `brd-customer-…-zone-…` without targeting) and `BRIGHT_DATA_BROWSER_PASSWORD` (zone password). Reuse the existing three address secrets. Never give the workflow an account API key. Verify the reviewed branch SHA before dispatch.

```sh
gh workflow run prepare.yml --repo kolyaraketa/rElectric-data --ref experiment/address-observer-proxy -f publish=false -f bootstrap=false -f accept_warp_terms=false -f bright_data_free_check=true
```

The checkbox confirms manual checks. It cannot enforce a spending limit. Each dispatch runs `node scripts/diagnose-address.js bright-data` once. For an authorized series add `-f bright_data_checks=2` (1–11 checks, default 1). The session has 70 seconds plus 320 per additional check and five seconds for termination. Check [session limits](https://docs.brightdata.com/products/scraping-browser/configuration) before extending this. Match the dedicated zone and UTC step window privately against [Session Logs](https://docs.brightdata.com/products/scraping-browser/bandwidth). Sum final `bandwidth` bytes for all attempts, including failed sessions. Confirm the credit delta. Never retry a challenge.

For a separately authorized bandwidth test, the managed browser skips images, fonts, media and CSS. Use the provider’s [advertising and tracker filter](https://docs.brightdata.com/products/scraping-browser/cdp-functions/custom) and keep the site application scripts. Keep the original document, form, directory and address requests. Require `ok`, UA and `providerAge: fresh` (under five minutes) for a successful comparison. Record timing, remote version, ASN, IP version and both [resource breakdowns](MODELS.md#building-emergency-projection). Compare provisional totals with the unfiltered run and reconcile final billing separately.

Use the inline street directory when present. If it is absent, the exact DTEK page must still provide jQuery, its same-origin AJAX endpoint and a nonempty CSRF token. Request `getStreets` once in that session. Require an exact city and street before `getHomeNum`, then select only the exact building. Both requests must finish before the same twelve-second deadline and each has a one MiB progress limit. Recheck the page identity and protection indicators after the building response. A malformed directory, protection page or access denial stops the lookup, including denials received during browser shutdown.

Only the category, provider minute and observation time cross the job boundary. The job spells the two public clocks with letters to avoid accidental matches with Actions secret masks. Check for a withheld observation output even if the lookup step succeeded. The publisher validates the tuple and treats failures, timeouts and missing output as unavailable evidence. Its retries reuse that observation. No address, raw response or screenshot is published. Explicit workflow cancellation still stops publication.

For diagnostics, match JSON lines with `event: "address"` in the same Actions run. Compare `observe` with each `publish` attempt. A publisher `missing_transfer` after observation `ok` warrants checking for a withheld output. A failed or skipped observation also leaves the input empty. A publisher `stale` after observation `ok` means the sample expired in transit. A shell timeout can produce only `observation_timeout`. Keep browser stdout and stderr discarded. Only the allowlisted diagnostic writer uses descriptor 3 in the lookup step.

Keep diagnostic keys and values digit-free so numeric address masks cannot reveal matching digits or corrupt JSON. Use the [timing buckets and failure stages](MODELS.md#building-emergency-projection). The first DTEK denial stops observation, including a denied dependency. Check `deniedRequest` before diagnosing a blocked address service. HTTP labels are `unauthorized`, `forbidden`, `rate_limited`, `server_error` and `other_http_error`. A malformed directory or building response gives `invalid_response` on a miss. Reserve `address_unresolved` for a valid lookup with no exact match. A `network_failure` requires a recognized transport error from the relevant main-frame request. Each observer POST carries a fresh random `X-Request-ID` to distinguish identical background requests. Keep the ID and form out of diagnostics. After browser shutdown, require one main-frame XHR per requested step with the exact ID, endpoint and form, and its own direct HTTP 200 response. Missing, redirected, failed or duplicate evidence cannot produce a sample.

Initial adoption waits for a required public generation, normally within the hourly heartbeat. Denied clock creation therefore adds no address-only publications or image uploads. After adoption the producer maintains `address-clock-v1` and `address-clock-v1-guard`. A newer provider time for any unchanged state advances only those two refs. Each clock commit reuses the public tree and points directly to the public base. The workflow has no push trigger. With healthy clocks, a public generation incorporates the timestamp and advances all four refs atomically.

An unavailable or inconsistent clock pair, damaged address data or rejected clock write suspends address transitions. Schedule and district updates still publish through the two guarded public refs. Inspect the warning and preserve all refs. Verify the exact clock pair against the retained base before restoring access. Do not recreate a missing clock from the snapshot time. If the address record itself is invalid, reconcile against an independently verified checkpoint before resuming. See [MODELS.md](MODELS.md) for the hold and resumption rules.

Use `node --test test/address-diagnostics.test.js test/address.test.js test/git.test.js` for offline checks. Before enabling delivery on a new installation, verify the sandboxed lookup, a supported baseline on an ordinary generation, paired clocks and silent initialization with a compatible Worker.

## External schedule trigger

The standalone [Apps Script](scheduler/Code.gs) dispatches `prepare.yml` on `main` every five minutes with `publish=true` and `bootstrap=false`. Its trigger is independent of Worker Crons. There is no native Actions schedule. Changing the file in Git does not update the deployed Apps Script.

For authorized scheduler maintenance, use the owning Google account and the existing project. The script property `GITHUB_TOKEN` needs repository-scoped Actions read/write and Metadata read access. `verifyScheduler` checks the workflow without dispatching. Use the logged run ID to correlate a real trigger with Actions.

Before replacing a trigger, run `uninstallScheduler` and confirm removal. Wait for pending executions and in-flight publications to settle. Reconcile ambiguous dispatches in Actions before retrying. If the trigger was removed outside the script, clear a stale `SCHEDULER_TRIGGER_UID` only after this drain. Use `installScheduler` once and verify a single `dispatchScheduledRun` trigger. Never overlap schedulers.

## Operations and recovery

- Keep both generated pairs under publisher control. Normal operation requires atomic updates with exact leases. Restrict other writers and deletion without preventing the authorized publisher from updating all four refs.
- Detect a stall when `publishedAt` is 90 minutes old or the guard ref disagrees. Inspect the workflow conclusion, branch rules, and upstream cursor ancestry. A current heartbeat with an old schedule verification timestamp or expired emergency evidence indicates an upstream problem. Treat a failed push as ambiguous until both refs are reread.
- If fetch fails for the guarded publication commit, verify `origin` and retry from a clean checkout. If it still reports a missing remote object, save the guarded commit ID and Git diagnostic. Keep both publication refs in place. Ask the repository administrator to restore the exact objects from a verified copy or contact GitHub Support, then confirm a clean fetch and checkpoint validation before resuming. A filtered fetch can omit blobs and cannot establish that origin can serve the complete publication.
- Recover from the latest independently recorded, validated generation. Preserve its stream ID, cursor, event digest, and sequence. A single-ref rollback or deletion fails closed while the other ref anchors the current generation. If both refs are lost, use the saved generation or explicitly authorize a new stream and perform a snapshot-only consumer handoff. Moving both refs together out of band can defeat the publisher's mirror check. The consumer must keep its own durable high-water mark.
- The December 4 compact history uses a pinned pair of commits and their shared Kyiv blob. A future upstream squash must be a direct child of the upstream initial commit, name the immutable previous main commit in the upstream squash message, and have an identical full tree. Recovery needs every first-parent replay range and its regional blobs. The shared snapshot is represented by the old history. A cursor at the shared initial commit requires a complete first-parent path through the pinned pre-compaction tip before it can advance. Recovery has one 4,096-commit budget across all replay ranges and replacement commits. If the budget is exceeded or required objects are unavailable, retain the saved checkpoint and restore the exact history or validate a larger replay bound before resuming.
- Replay covers changes committed upstream. A repeated undated banner can stay fresh through successful parses, and unfamiliar wording and mixed geographic scopes can yield `unknown`.

The Bucha notification projection is derived from the same verified `attention.text` observations. It tracks Ukrenergo orders and local network failures independently and retains confirmed restrictions across missing, ambiguous, and expired evidence. It prepares scoped activation text for the confirmed cause. A return to scheduled outages requires affirmative evidence and clearance of the last confirmed restriction. All recovery kinds can carry optional stabilization context with the original DTEK wording, dates, and hours. Transitions retain their original identity and 15-minute window.

## Consumer handoff

Each current PNG manifest entry includes the immutable R2 object key, raw byte length, and SHA-256 digest. Verify the complete R2 set before publishing either guarded ref.

The Worker resolves the two public refs and reads the pinned combined snapshot. It stores its own high-water mark in D1. A public heartbeat or image-only revision does not establish an emergency transition. The separate [reference consumer](src/consumer.js) demonstrates revision-checked event scanning and claims. See [consumer transaction boundaries](MODELS.md#consumer-transaction-boundary) before adapting it.

The [previous guide](https://github.com/kolyaraketa/rElectric-data/blob/dd34504dac720a9b4ae00d352e9880cc392483ba/CLAUDE.md) preserves historical replay sizes, earlier verification counts and the retired scheduler cutover.
