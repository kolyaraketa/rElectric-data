# Prepared data contract

The Apps Script scheduler logs the workflow run ID after GitHub accepts a dispatch. Consumers use the committed snapshot and its `publishedAt` to observe publication. [Trigger setup](CLAUDE.md#external-schedule-trigger)

The candidate's v1 JSON files use compact UTF-8. Each top-level snapshot, group, emergency, and event file carries `version: 1`, `region: "kyiv-region"`, a durable UUID `streamId`, monotonically increasing `generation`, and UTC `publishedAt`. Use the same full Git commit SHA for multi-file reads. The combined snapshot gives a coherent single read. `checkpoint.json` is internal publisher state. This candidate replaces the unpublished review candidate's v1 checkpoint and wire contract.

After a verified upstream history rewrite, the publisher replays regional observations from the saved cursor across the bridge in first-parent order. The shared boundary snapshot is represented once, on the old history. The 4,096-commit recovery limit counts all first-parent commits after the saved cursor across the replay ranges, plus one replacement commit per bridge. When the saved cursor is the initial commit shared by successive histories, replay requires the original first-parent range through the pinned pre-compaction tip. A bridge by itself leaves the cursor at the last processed upstream revision. Replayed observations use their original revisions and clocks, continuing the saved stream, event IDs, digest chain, and schedule comparison inputs.

| Path | Contents |
| --- | --- |
| `v1/snapshot.json` | `timezone`, accepted `schedule`, `scheduleVerification`, `emergency`, `lastEventId`, and `eventDigest` |
| `v1/groups/GPV6.2.json` | Group schedule, shared `dates`, `any`, `scheduleHash`, `source`, `verification`, and `timezone` |
| `v1/emergency.json` | Current evidence and last confirmed status by district |
| `v1/events.json` | Inclusive `firstId` and `lastId`, boundary digests, and events in sequence |
| `v1/payloads/<sha256>.json` | Exact UTF-8 payload bytes for one retained transition, including the final newline |
| `v1/images/GPV6.2.json` | Accepted upstream `revision`, regional `scheduleHash`, regional `previousRevision`, per-date `comparisons`, renderer fingerprint, and PNG paths, Git blob IDs, byte lengths and raw SHA-256 digests |
| `v1/images/GPV6.2.png` | Plain GPV 6.2 chart |
| `v1/images/GPV6.2-changes.png` | GPV 6.2 chart with confirmed changes from the latest material update to each Kyiv date |
| `v1/images/gpv-all.json` | Aggregate provenance, with `comparisons[group][date]` and a Kyiv date, path, Git blob ID, byte length and raw SHA-256 digest for each variant |
| `v1/images/gpv-all-today.png`, `v1/images/gpv-all-today-changes.png` | Plain and change charts for all twelve groups on `schedule.dates[0]` |
| `v1/images/gpv-all-tomorrow.png`, `v1/images/gpv-all-tomorrow-changes.png` | Plain and change charts for all twelve groups on `schedule.dates[1]` |

## Schedule

`schedule` is initially `null`. An accepted schedule has a regional `hash`, two explicit Kyiv dates, a parallel `any` array, `source`, and `groups` keyed by GPV group. `source` identifies the exact Git commit and blob that supplied the accepted content, the upstream schedule hash, the provider's Kyiv wall clock `updateKyiv`, and the successful parse instant `observedAt`. `scheduleVerification` cites a later valid observation even if normalized content stayed identical. Unchanged verification is published at most every 45 minutes. A heartbeat carries no upstream freshness guarantee. The publisher validates its recovered schedule ordering clock with the same canonical Kyiv wall-time checks as a live observation.

Each group has a SHA-256 `hash`, display `intervals`, parallel `complete` flags, `forecastValid`, and `forecast`. A missing group on a dated source snapshot uses `null`. A present group with no recognized outage half-hours uses `[]`. Incomplete hours can still supply display intervals. Require complete data for each date used for forecasting. The regional `any` entry is `null` for an absent source day.

Malformed regional, day, and GPV containers leave the accepted schedule in place. A structurally valid source with at least one dated day map may withdraw a previously supplied date and group by omitting that group or day. A schedule event lists these omissions as `withdrawals: [[group, date], ...]`. Normal calendar rollover and a present all-on plan have their own meanings. Consumers apply withdrawals by the explicit date, as in the pinned rElectric dated withdrawal behavior.

Display intervals are half-open pairs of civil minutes from 0 to 1440. Forecast intervals are UTC millisecond pairs with a third `restorationKnown` flag. Adjacent windows merge across midnight. At midnight, only an explicitly powered first half-hour of the following date confirms restoration. An adjacent known outage extends the window. Ambiguous or nonexistent DST boundaries omit the affected UTC interval and set `forecastValid` to false.

The group digest covers the compact JSON encoding of `[dates, { intervals, complete, forecastValid, forecast }]`. The regional digest covers `[dates, any, groupHashes]` in GPV order. Provenance, verification clocks, and emergency evidence are outside the schedule digest.

The standalone PNG model projects each accepted group and Kyiv date into 48 ordered civil half-hours. A covered half-hour is off. An uncovered half-hour is on for a complete day and unknown for an incomplete day. A missing group or day has a separate missing row. The accepted source clocks supply the chart metadata.

`prepareScheduleChart(schedule, { previous, group, date })` defaults to GPV 6.2 and its available dated rows. Pass a different GPV group or use `group: null` with a Kyiv date for the all-groups matrix. Its rows carry parallel slot and change arrays. Changes compare the same group, date, and half-hour across accepted schedules. On to off is `added` and off to on is `cancelled`. Unchanged, unknown, and missing comparisons yield no overlay. `renderSchedulePng(chart)` consumes this projection.

Publication includes both manifests and all six PNG paths once a schedule is accepted. The guarded snapshot and checkpoint include `imageSet`, a publication millisecond timestamp and a unique attempt UUID. Each public manifest entry includes the exact `objectKey` under `schedule/v1/<imageSet>/<sha256>.png`. A new guarded generation verifies all its distinct R2 objects before ref advancement. The Worker retains the latest guarded set and pending or ambiguous deliveries and sweeps previously unreferenced sets after the publication freshness window. Each current image reference supplies `size` in raw bytes and `sha256` over the exact PNG bytes. Older checkpoints continue to reproduce their original manifests. Their images are rendered and validated once to publish the new metadata without emitting a schedule event. Read them at the same pinned commit as the snapshot and match the manifest revision and hash to the accepted schedule. Each comparison records the latest accepted revision that changed that group's display inputs on that date and the preceding material revision as `previousRevision`. Polls and updates to other groups or dates retain the comparison. When an accepted schedule rolls forward, tomorrow's comparison follows its Kyiv date into the today chart. The filenames follow the accepted schedule's dates during upstream silence. Catch-up applies each accepted revision in order. A date with no known baseline has no highlight. A missing aggregate date displays a dated unavailable chart, and a missing group on a supplied date displays an unavailable row. Identical images can share a Git blob.

The checkpoint keeps each group's comparison inputs for the two active dates, render input hashes, and PNG blob IDs. Legacy checkpoints retain saved GPV 6.2 comparisons and reconstruct other groups from available retained schedule history. The publisher checks every chunk CRC and decodes new PNGs. It reuses content-verified blobs for identical inputs. After a successful fetch, it can repair missing or damaged PNGs in the next atomic generation if both refs agree and the checkpoint and JSON tree validate. Adding the aggregate charts, renderer updates, and image repairs can add a generation without creating an event. A fetch, validation, or render failure leaves both refs at the prior generation.

## Emergency

The district order is `bila_tserkva`, `boryspil`, `brovary`, `bucha`, `fastiv`, `obukhiv`, and `vyshhorod`. `districts` contains current evidence as `active`, `partial`, `normal`, or `unknown`. `confirmed` retains the last affirmative operational state. `normal` requires current evidence of stabilization or an explicit cancellation or district-wide exclusion. A local failure, speculative or future wording, a city-only report, and an ambiguous scope can leave a district unknown. An outside location without exhaustive coverage leaves district-wide status unresolved. A regional order that explicitly excepts part of a district leaves that district partial and preserves the order elsewhere.

`evidence` describes availability as `available`, `ambiguous`, `expired`, `missing`, `invalid`, or `failed`. The SHA-256 `hash` covers the ordered current `districts` values. `source` identifies the upstream commit, blob, observation instant, and verified hash of the announcement when available. Treat current evidence as unknown at or after its UTC `validUntil`. A qualified observation is fresh for at most two hours. Explicit Kyiv dates and stated hours can shorten that time. Relative times use the Kyiv date of the first verified parse, including a notice that is already expired when its source commit is evaluated. The checkpoint retains up to 64 recently actionable time-scoped anchors. A confirmed cancellation can retire an anchor for a closed episode.

Evidence loss and restoration change the snapshot. Operational events require affirmative source evidence for a new confirmed transition. A district's first known normal state establishes a silent baseline. A repeated activation after a confirmed cancellation is a new episode even when the announcement hash matches the earlier one. A late-visible source commit is evaluated in source order. Timer-driven display changes do not manufacture operational events.

## Transition integrity and resynchronization

Event IDs are positive and contiguous within a stream. An event contains its source `revision`, ordered UTC `at`, resulting content `hash`, immutable `payload` digest and chain `digest`. Schedule events carry changed group IDs and any withdrawals. Emergency events carry `[district, from, to]` triples. An emergency event's content hash and archived payload describe the full confirmed district state. Schedule events at the same source observation come first. The chain starts at SHA-256 of the stream UUID and hashes the compact JSON array `[priorDigest, eventWithoutDigest]` in published field order. The ring provides `firstPreviousDigest` and `lastDigest`, and retains at most 128 events and their payloads.

1. Authenticate the publication source, require both generated refs to identify the same commit, and fetch the pinned snapshot. Fetch one pinned event ring at bootstrap or when the event high-water increases. A snapshot alone suffices when its stream ID, event ID, and event digest match the durable cursor. If a ring is supplied, validate it even when the cursor has caught up. Reject malformed, inconsistent, or oversized responses. A consumer can cap decoded snapshots and archived payloads at 32 KiB each and the event ring at 128 KiB. Keep archives out of the schedule-poll path.
2. Persist `streamId`, `generation`, `publishedAt`, `lastEventId`, `eventDigest`, and the pinned commit as the scan cursor. Bootstrap establishes a snapshot baseline without historical notifications. A changed stream ID requires explicit authorization and a new baseline. Halt on a regressing clock, generation, or event ID, a different commit at the same generation, or a broken retained digest link. A generation older than 90 minutes is stalled. On a retention gap adopt the verified snapshot as a baseline and clear pending eligibility and coalescing baselines. Never refill the gap with notification history.
3. Persist the cursor, accepted snapshot, `pending`, and a durable `consumerRevision` in one consumer record. The cursor's `baselines` map holds the state before each district's undelivered series. A newer change replaces that district's pending `{event, change}`. Returning to the baseline clears both records. Pending eligibility lasts less than 15 minutes from the event time and requires agreement with the confirmed state. Expiration removes the pending entry and preserves the baseline. A polling decision reports each observed expiration as `{eventId, district, at}` in `expired`, with `at` set to the cutoff. A change that supersedes an event before the cutoff produces no expiration. These diagnostics carry no notification intent.
4. Revalidate against the latest authenticated snapshot before dispatch. Fetch and scan the ring first if the high-water increased. A pending event is eligible with current, fresh evidence agreeing with its confirmed target. When claiming a currently eligible event, insert the unique delivery intent for `(streamId, eventId, district)` and clear its pending entry and district baseline in the same transaction. A later transition then starts from the claimed state.

### Consumer transaction boundary

Initialize the consumer record once with `consumerRevision: 0`, a null cursor, and empty pending records. Read one consistent record before computing a scan or claim. Both operations must compare the exact revision read with the durable revision and commit the updated record with `consumerRevision + 1`. Keep this counter monotonic across rebaselines. It advances on successful mutations at the same publication generation too.

The Node reference in `src/consumer.js` exposes `scanConsumer(store, state, publication, now)` and `claimDelivery(store, state, publication, now, {eventId, district})`. Both call `store.commit(expectedRevision, nextState, intent?)`. The storage adapter must perform the revision comparison, state replacement, and optional unique intent insertion in one transaction. It returns `committed` after durable success, `stale` on a revision mismatch, or `duplicate` on an existing intent key. The latter two outcomes leave both state and intents untouched. On conflict, reload the record and recompute against the latest authenticated publication. `cursorDecision` is a pure projection. Its output does not authorize a direct write or a send.

Only the caller that receives `claimed` may attempt the Telegram request once for that intent. A send with an ambiguous outcome, a restart, or a lost claim acknowledgement leaves the durable intent as a fence. A recovered fence does not authorize another attempt. Scans and rebaselines preserve existing fences, and an ambiguous outcome never restores pending eligibility. Hosted storage, delivery, and reconciliation remain integration work.

## Sample

For the pinned December 3 replay, Bucha and Vyshhorod are active. GPV6.2 has three December 3 windows and a missing December 4 group day.

```json
{
  "dates": ["2026-12-03", "2026-12-04"],
  "intervals": [[[0,90],[420,690],[1020,1260]],null],
  "complete": [true,false],
  "forecastValid": true
}
```
