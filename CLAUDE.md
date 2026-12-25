# rElectric Data

This independent Node.js 24 service prepares the twelve GPV schedules and seven emergency classifications for Kyiv Oblast. Snapshot preparation uses Node built-ins and Git. GPV 6.2 and all-group images use the locked WebAssembly renderer. [MODELS.md](MODELS.md) defines the candidate v1 contract. The read-only references are upstream PR [#16](https://github.com/uapowerguardkit/outage-data-ua/pull/16), the unmerged emergency proposal [#17](https://github.com/uapowerguardkit/outage-data-ua/pull/17), and rElectric production [8ef4be5](https://github.com/kolyaraketa/rElectric/tree/8ef4be5fbe31964abb4b76aea5222a1d785f3b7e).

## Local commands

```sh
npm ci --ignore-scripts
npm test
node scripts/parity.js ../rElectric
npm run replay -- /path/to/outage-data-ua
node src/prepare.js local /path/to/outage-data-ua a6307a9713492814ac9ad70a6b8cd5b7a5349672 out 2026-12-03T08:03:43Z
```

Use a new output directory. Replay and parity take local reference checkouts and read pinned Git objects. Replay needs the Kyiv Oblast blobs across the entire range. Use a full clone or a prehydrated partial clone. The fixture preserves the provider's Ukrainian text and its commit, blob, and attention hashes.

## Standalone schedule PNGs

```sh
npm ci --ignore-scripts
npm run test:renderer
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
4. Push one root commit to both `prepared-data-v1` and `prepared-data-v1-guard` in one atomic transaction, with exact leases on both refs. A retry rereads all applicable refs and validates the checkpoint, event chain, and full generated tree before proceeding. After a lost acknowledgement, each ref pair must match the exact attempted transaction. A concurrent writer must recompute from the winning checkpoint. GitHub controls retention of unreachable commits and caches.

The producer prepares and decodes new GPV 6.2 and all-group PNGs before building the transaction. It loads WebAssembly for new inputs or image repair. The guarded commit contains the six standard PNG paths, the additional delivery PNGs that have distinct render inputs, their provenance manifests, and the JSON outputs. Recovery verifies the guarded refs, checkpoint and JSON tree before rebuilding PNGs. See the group and date comparison rules in [MODELS.md](MODELS.md). With delivery diffs enabled, one read of the existing D1 database supplies the actual dated main receipts, the latest dated aggregate receipts, and the viable same-date predecessor jobs. The producer retains the observed prior guarded revision as a potential aggregate predecessor across dispatch races. It renders this bounded set, and the Worker checks receipts again at dispatch. Changes to the comparison plan can produce a fresh generation without a schedule event. Renderer and image repair work stays in this producer.

The write job uploads each distinct validated PNG to the private Standard R2 bucket with conditional creation and verifies its content type, byte count and raw SHA-256 by reading it back. It publishes both guarded refs only after the entire image set passes. The workflow uses the runner's AWS CLI. The producer permits at most fifteen distinct PNG objects of 1 MiB each, one main comparison, and four aggregate predecessors per date. The main manifest is capped at 4 KiB, the one dated pair manifest at 1 KiB, and the aggregate manifest at 16 KiB. The R2 upload and readback share a 90-second deadline with a 12-second cap on each command. Historical Git lookup has a separate 35-second budget with a 10-second cap per command. Set `R2_ACCOUNT_ID` and `R2_IMAGE_BUCKET` as repository variables and put `R2_IMAGE_ACCESS_KEY_ID` and `R2_IMAGE_SECRET_ACCESS_KEY` in Actions secrets. Scope the credential to Object Read & Write for the dedicated image bucket. Only the publish step receives it. Failed attempts leave unreachable sets for the consumer's bounded cleanup. Keep object expiration disabled.

Verification and publication install locked runtime dependencies with lifecycle scripts disabled, including the PNG decoder. Only the optional observation job installs browser tooling. Manual dispatch defaults to read-only preview in its own concurrency group. Publication requires the fully qualified default-branch ref, the intended repository, and `ENABLE_DATA_PUBLICATION=true`. The publish job compares the ref case-sensitively before checkout or credential use. First publication also needs an explicit manual dispatch with both `publish` and `bootstrap` selected. Both generated refs must be absent. The write job uses the standard repository token. Each attempt has 180 seconds, with one retry, a seven-minute step limit and a ten-minute job limit.

### Enable delivery diffs

1. Complete the authorized compatible Worker rollout first. Use its delivery reconciliation procedure to settle ambiguous attempts and verify the active dated receipts and pending jobs. Keep variant delivery disabled until the producer preflight succeeds.
2. Set the `SCHEDULE_D1_DATABASE_ID` repository variable to the existing delivery database UUID. Put an account-scoped Cloudflare token with **D1 Read** in the `SCHEDULE_D1_READ_TOKEN` Actions secret. The producer uses the same account ID as `R2_ACCOUNT_ID`, sends one parameterized SELECT to the [D1 query API](https://developers.cloudflare.com/api/resources/d1/subresources/database/methods/query/), and receives only receipt source identities. Tokens are supplied to the existing publish step.
3. On an approved checkout with read-only credentials supplied in the environment, run `SCHEDULE_DIFF_DELIVERY_ENABLED=true node src/prepare.js preview`. Inspect any coverage or capacity error before enabling the workflow variable. A pruned input is recovered from the receipt's immutable prepared commit or a matching pinned upstream snapshot. Upstream fallback carries the latest first-parent regional observation clock through the pinned revision and preserves the provider's observation timestamp. It requires complete pinned first-parent ancestry within 4,096 commits and the existing lookup deadline. Incomplete history or a mismatched identity, date, or schedule digest aborts preparation. Restore missing archive objects or settle the affected receipts and retry. If viable aggregate jobs exceed capacity, drain or reconcile them while the compatible Worker uses the last guarded generation.
4. Set `SCHEDULE_DIFF_DELIVERY_ENABLED=true` for the writer and authorize a normal publication. Check that the new generation retains the stream and event high-water, both refs point to the same commit, and selected R2 images match their manifests. Confirm hosted D1 authorization and Workers Free budgets before automatic delivery resumes.

### Restore a legacy-compatible generation

1. Hold normal producer dispatch and let running producer jobs finish. Keep the current variant guard in place. Run the authorized `rElectric` release workflow with `SCHEDULE_RELEASE_MODE=draining`. Check that the compatible Worker has `SCHEDULE_CUTOVER_PAUSED=draining`, with continuation, Queue and receipt webhook paths available for accepted work.
2. Drain variant jobs through the compatible Worker. Use the Worker's drain and retirement procedure for staged unsent variant main intents. Reconcile ambiguous main and aggregate sends from verified Telegram evidence. Once drained, hold continuation, Queue and webhook writers. Require `SCHEDULE_RELEASE_MODE=paused node scripts/verify-schedule-release.mjs before` in `rElectric` to pass and confirm `SELECT COUNT(*) AS n FROM schedule_delivery_images` returns zero.
3. Keep the holds in place, set `SCHEDULE_DIFF_DELIVERY_ENABLED=false`, and authorize one explicit producer run with `publish=true` and `bootstrap=false`. The compatible producer reads the current guard and creates a fresh generation with six legacy PNG paths and legacy-sized manifests. Verify both refs, stream and event continuity, and the R2 references.
4. Downgrade only after the replacement guard is verified and the downgrade gate in `rElectric/CLAUDE.md` passes. Preserve D1 receipts and the monotonic cursor. Resume normal producer dispatch and Worker admission after confirming the receiving Worker accepts the fresh legacy generation.

## Optional building lookup

Configure `DTEK_CITY`, `DTEK_STREET` and `DTEK_BUILDING` as private Actions secrets with exact selection values. Each publication dispatch waits for the optional three-minute, read-only `observe` job. After checking the exact default branch, the runner checks only whether secrets are present. Missing configuration skips checkout, Node setup, dependency installation and browser startup. Partial configuration also produces a warning.

Only the lookup step receives the three values. Checkout credentials are not persisted. The job installs the pinned Playwright development dependency and requires sandboxed runner Chrome. The lookup stops on protection challenges and has a 50-second limit plus a five-second termination grace period.

Only the category, provider minute and observation time cross the job boundary. The job spells the two public clocks with letters to avoid accidental matches with Actions secret masks. Check for a withheld observation output even if the lookup step succeeded. The publisher validates the tuple and treats failures, timeouts and missing output as unavailable evidence. Its retries reuse that observation. No address, raw response or screenshot is published. Explicit workflow cancellation still stops publication.

Initial adoption waits for a required public generation, normally within the hourly heartbeat. Denied clock creation therefore adds no address-only publications or image uploads. After adoption the producer maintains `address-clock-v1` and `address-clock-v1-guard`. A newer provider time for any unchanged state advances only those two refs. Each clock commit reuses the public tree and points directly to the public base. The workflow has no push trigger. With healthy clocks, a public generation incorporates the timestamp and advances all four refs atomically.

An unavailable or inconsistent clock pair, damaged address data or rejected clock write suspends address transitions. Schedule and district updates still publish through the two guarded public refs. Inspect the warning and preserve all refs. Verify the exact clock pair against the retained base before restoring access. Do not recreate a missing clock from the snapshot time. If the address record itself is invalid, reconcile against an independently verified checkpoint before resuming. See [MODELS.md](MODELS.md) for the hold and resumption rules.

Use `node --test test/address.test.js test/git.test.js` for offline fixtures. Release the compatible Worker in district mode first. Verify the producer's clock pair and address projection before switching. Once separately authorized, `address` selects only the building. Set `district` for rollback without reverting the producer or resetting any clocks. A change silently adopts the selected baseline. Neither record presence nor disappearance establishes physical supply. The ESP32 and district processing remain independent.

## External schedule trigger

The standalone [Apps Script](scheduler/Code.gs) dispatches `prepare.yml` on `main` every five minutes with `publish=true` and `bootstrap=false`. It logs the workflow run ID after GitHub accepts the dispatch. Publication still requires `ENABLE_DATA_PUBLICATION=true`. [GitHub dispatch contract](https://docs.github.com/en/rest/actions/workflows?apiVersion=2026-03-10#create-a-workflow-dispatch-event)

### Install and verify

1. With the owning Google account, open the [Apps Script dashboard](https://script.google.com/home) and select **New project**. In **Editor**, replace the contents of `Code.gs` with the complete [scheduler source](scheduler/Code.gs) and save. Keep the project private. [Installable trigger ownership](https://developers.google.com/apps-script/guides/triggers/installable#restrictions)
2. In **Project Settings → Script properties → Add script property**, enter `GITHUB_TOKEN` and the existing fine-grained PAT scoped to `kolyaraketa/rElectric-data` with **Actions read and write** and **Metadata read-only**. Select **Save script properties**. Leave `SCHEDULER_TRIGGER_UID` unset on a new installation. The installer manages it. [Script Properties](https://developers.google.com/apps-script/guides/properties#manage_script_properties_manually) · [GitHub token permissions](https://docs.github.com/en/rest/actions/workflows?apiVersion=2026-03-10#create-a-workflow-dispatch-event)
3. In **Editor**, select `verifyScheduler` and click **Run**. If prompted, select **Review permissions**, choose the owning Google account, and grant the external request and trigger management permissions when prompted. This read-only check logs `GitHub workflow is active.` Confirm **Triggers** is empty before activation. Run `node --test test/scheduler.test.js` locally to check the dispatch and trigger behavior with mocked services. [Apps Script authorization](https://developers.google.com/apps-script/guides/services/authorization)

### Switch schedulers

1. After cutover is authorized, land the release on `main` and confirm `prepare.yml` has no native cron. Check for delayed native schedule runs and wait for all pending, queued, and running native runs to finish or reach terminal cancellation. Keep `ENABLE_DATA_PUBLICATION` unset or false. [GitHub schedule behavior](https://docs.github.com/en/actions/reference/workflows-and-actions/events-that-trigger-workflows#schedule)
2. In the editor, run `installScheduler` from the owning Google account. Grant trigger management permission if prompted. Confirm one five-minute `dispatchScheduledRun` trigger in **Triggers**. After an actual trigger execution, match the logged workflow run ID in **Executions** to the `workflow_dispatch` run on `main` in GitHub Actions and confirm its publication job was skipped. Keep publication disabled until this check passes and publication is separately authorized. If a dispatch response is ambiguous, check GitHub Actions before retrying. If **Executions** reports an unsafe numeric trigger ID, uninstall the scheduler and use the native restoration steps.

### Replace a trigger

Run `uninstallScheduler` from the owning account and confirm the old trigger is gone in **Triggers**. Before running `installScheduler` again, wait for all pending and running scheduler executions to finish, reconcile ambiguous dispatches, and wait for the old trigger's GitHub runs to finish or reach terminal cancellation. If the old trigger was deleted in the Google UI, clear `SCHEDULER_TRIGGER_UID` only after this drain, then install again.

### Restore native scheduling

Uninstall and drain the Apps Script trigger as described above. On `main`, restore `on.schedule` with `3-58/5 * * * *` and restore the `github.event_name == 'schedule'` alternative in the publication job's event condition. Both handoffs preserve manual dispatch.

## Operations and recovery

- Keep publication disabled during review. Before release, verify in GitHub that the workflow actor can create the generated refs, including the clock pair for address monitoring, and perform atomic, force-with-lease updates. Use rules scoped to these refs to block deletion and direct writes by other actors. Keep the normal source-branch rules. Verify the ruleset and minimum token access in a separately authorized hosted run.
- Detect a stall when `publishedAt` is 90 minutes old or the guard ref disagrees. Inspect the workflow conclusion, branch rules, and upstream cursor ancestry. A current heartbeat with an old schedule verification timestamp or expired emergency evidence indicates an upstream problem. Treat a failed push as ambiguous until both refs are reread.
- If fetch fails for the guarded publication commit, verify `origin` and retry from a clean checkout. If it still reports a missing remote object, save the guarded commit ID and Git diagnostic. Keep both publication refs in place. Ask the repository administrator to restore the exact objects from a verified copy or contact GitHub Support, then confirm a clean fetch and checkpoint validation before resuming. A filtered fetch can omit blobs and cannot establish that origin can serve the complete publication.
- Recover from the latest independently recorded, validated generation. Preserve its stream ID, cursor, event digest, and sequence. A single-ref rollback or deletion fails closed while the other ref anchors the current generation. If both refs are lost, use the saved generation or explicitly authorize a new stream and perform a snapshot-only consumer handoff. Moving both refs together out of band can defeat the publisher's mirror check. The consumer must keep its own durable high-water mark.
- The December 4 compact history uses a pinned pair of commits and their shared Kyiv blob. A future upstream squash must be a direct child of the upstream initial commit, name the immutable previous main commit in the upstream squash message, and have an identical full tree. Recovery needs every first-parent replay range and its regional blobs. The shared snapshot is represented by the old history. A cursor at the shared initial commit requires a complete first-parent path through the pinned pre-compaction tip before it can advance. Recovery has one 4,096-commit budget across all replay ranges and replacement commits. If the budget is exceeded or required objects are unavailable, retain the saved checkpoint and restore the exact history or validate a larger replay bound before resuming.
- Replay covers changes committed upstream. A repeated undated banner can stay fresh through successful parses, and unfamiliar wording and mixed geographic scopes can yield `unknown`.

The Bucha notification projection is derived from the same verified `attention.text` observations. It tracks Ukrenergo orders and local network failures independently and retains confirmed restrictions across missing, ambiguous, and expired evidence. It prepares scoped activation text for the confirmed cause. A return to scheduled outages requires affirmative evidence and clearance of the last confirmed restriction. All recovery kinds can carry optional stabilization context with the original DTEK wording, dates, and hours. Transitions retain their original identity and 15-minute window.

## Consumer handoff

Each current PNG manifest entry includes the immutable R2 object key, raw byte length, and SHA-256 digest. Verify the complete R2 set before publishing either guarded ref.

Fetch the combined snapshot for the ordinary poll. Resolve both generated refs to the same immutable generation before adopting event-driven behavior. After bootstrap, reuse the stored event high-water and digest for snapshot-only polls. Use the reference consumer's revision-checked scan and claim operations. Persist the durable consumer revision, scan cursor and its coalescing baselines, accepted snapshot, and pending eligibility atomically. Claimants also insert the unique delivery fence in that transaction. Expiration removes eligibility after 15 minutes while retaining the baseline for later transitions. Before a dispatch claim, recheck the latest authenticated snapshot and scan the ring if the event high-water increased. Archive lookups are suitable for historical reconstruction off the latency-sensitive path. Verify hosted publication and compare end-to-end consumer CPU and delivery outcomes against the deployed baseline on equivalent Workers Free workloads. Treat 10 ms per invocation as an optimization target.

For Bucha Telegram delivery, verify a new guarded generation with the optional `emergency.bucha` projection on the existing stream before releasing the compatible Worker. The Worker baselines its first valid projection silently and stores the notice fence in the existing prepared poll cursor. If rolling back the producer, pause Bucha-capable polling or roll back the Worker first so older producer code cannot carry forward an unrefreshed projection.

## Candidate verification

Node 24.13.1 passed 92 tests. The parity check passed 168 group comparisons across 11 historical fixtures and three edge fixtures, plus six source-ordering comparisons against `8ef4be5fbe31964abb4b76aea5222a1d785f3b7e`. Actionlint 1.7.12 reported zero workflow errors. The full suite includes isolated Git tests for bootstrap refusal, interrupted publication, lost acknowledgement, stale leases, single-ref rollback, and a corrupt generated tree. The consumer concurrency tests cover the paused scan, competing scans and claims, and fence recovery after an ambiguous outcome. The coalescing regressions cover both expiry polling sequences, restart persistence, the exact cutoff, and cancellation after a claimed activation. Earlier checks cover territorial exceptions, the first expired midnight anchor, snapshot-only reads, and recovered schedule ordering clocks.

Two replay passes over the same 3,875 observations through `a6307a9713492814ac9ad70a6b8cd5b7a5349672` produced identical files. The corpus contains 38 distinct announcement hashes, 365 missing hashes, and five reported parse errors. The follow-up replay preserves the previously verified 131 schedule and 13 emergency transitions. Evidence-only changes and first normal baselines no longer consume operational IDs. Independent assertions cover the original December 1 activation, failure, identical recovery, and later affirmative cancellation. The original activation at event 181 survives, while the old 182–183 failure/recovery pair emits no transition.

| Replay payload | Raw bytes | Gzip bytes |
| --- | ---: | ---: |
| Combined snapshot | 4,966 | 1,619 |
| Single GPV group | 1,009–1,100 | — |
| Emergency status | 822 | 425 |
| 128 transitions | 52,950 | 19,773 |
| 128 individually addressed event payloads, combined | 441,364 | — |
