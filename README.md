# rElectric-data

This Node.js 24 producer prepares Kyiv Oblast schedules, emergency projections and PNGs for [rElectric](https://github.com/kolyaraketa/rElectric). It has no Telegram delivery role. The Worker uses D1 heartbeat and power state for ESP32-based physical status.

## Production flow

1. A single external [Apps Script trigger](scheduler/Code.gs) dispatches [prepare.yml](.github/workflows/prepare.yml) on `main` every five minutes with `publish=true` and `bootstrap=false`.
2. The read-only `observe` job runs a sandboxed browser for the configured building. Only a category and two clocks can reach `publish`. A missing, failed or invalid lookup supplies no evidence. Ordinary preparation waits for the job but can continue after failure.
3. The publisher tests the checkout, reads the guarded checkpoint and upstream history, and independently updates the schedule, Bucha district projection, building projection and [optional authorized regional announcements](CLAUDE.md#regional-announcements). It uses read-only D1 receipt data for chart comparisons. It uploads distinct PNGs to private R2 and verifies them before committing public changes.
4. The Worker reads a pinned snapshot and selects `address` for GPV6.2. GPV1.2 alone does not qualify. The Worker can explicitly switch to `district` for rollback. Never infer physical restoration from an emergency recovery.

| Operational branches | Purpose |
| --- | --- |
| `main` | Source and the externally dispatched workflow |
| `prepared-data-v1` and `prepared-data-v1-guard` | Identical public commit with the checkpoint, snapshot, event history and image manifests |
| `address-clock-v1` and `address-clock-v1-guard` | Identical provider watermark anchored to the public commit during normal operation |

Preserve both pairs. An advancing provider timestamp with unchanged evidence can update only the clock pair, reusing the public tree and image set. The two pairs can legitimately have different tips.

## Development and release

```sh
npm ci --ignore-scripts
npm test
npm run test:renderer
```

Pull requests run verification. A manual dispatch defaults to a read-only preview. A push to `main` alone does not publish data. Verify a release on the next automatic dispatch by matching the run SHA, checking both jobs and validating the guarded refs. Do not bootstrap an existing stream or force a generation to test a release.

See [operations and recovery](CLAUDE.md), [snapshot and clock contracts](MODELS.md) and the [Worker release guide](https://github.com/kolyaraketa/rElectric/blob/main/CLAUDE.md). Keep address values, credentials, browser output and private diagnostics outside Git, workflow logs and artifacts.
