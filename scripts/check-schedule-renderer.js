import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { PNG } from 'pngjs';
import { prepareScheduleChart } from '../src/schedule-chart.js';
import { validSchedulePng } from '../src/schedule-images.js';
import { renderSchedulePng } from '../src/schedule-png.js';

const fixturePath = name => new URL(`../test/fixtures/gpv-6-2-${name}`, import.meta.url);
const fixture = name => readFileSync(fixturePath(name));
const current = JSON.parse(fixture('current.json')).schedule;
const previous = JSON.parse(fixture('previous.json')).schedule;
const pixel = ({ data, width }, x, y, channels = 3) => [...data.subarray((y * width + x) * 4, (y * width + x) * 4 + channels)];
const added = [243, 214, 216, 255];
const cancelled = [210, 235, 221];
const changed = row => row.changes.flatMap((change, slot) => change ? [[slot * 30, change]] : []);

function withDays(intervals, complete, dates = current.dates) {
  return { ...current, dates,
    any: intervals.map(day => day == null ? null : day.length > 0),
    groups: { ...current.groups, 'GPV6.2': { intervals, complete } } };
}

test('compares accepted revisions per civil half-hour and matches the date across rollover', () => {
  const prior = { ...previous, dates: ['2026-12-03', '2026-12-04'],
    groups: { 'GPV6.2': { intervals: [null, previous.groups['GPV6.2'].intervals[0]], complete: [false, true] } } };
  for (const baseline of [previous, prior]) {
    const { rows } = prepareScheduleChart(current, { previous: baseline });
    assert.deepEqual(changed(rows[0]), [[180, 'cancelled'], [240, 'added']]);
  }
  assert.deepEqual(changed(prepareScheduleChart(current, { previous: current }).rows[0]), []);
});

test('keeps unknown time, unavailable dates, and withdrawals distinct from confirmed changes', () => {
  const partial = withDays([[[30, 60]], []], [false, true]);
  const prior = withDays([[[0, 30]], null], [false, false]);
  const { rows } = prepareScheduleChart(partial, { previous: prior });
  assert.deepEqual(rows[0].slots.slice(0, 3), ['unknown', 'off', 'unknown']);
  assert.deepEqual(rows[1].slots, Array(48).fill('on'));
  assert.deepEqual(rows.flatMap(changed), []);
  const withdrawn = withDays([null, []], [false, true]);
  assert.equal(prepareScheduleChart(withdrawn, { previous: partial }).rows[0].slots, null);
  const nextDate = withDays([[], null], [true, false], ['2026-12-06', '2026-12-07']);
  assert.deepEqual(prepareScheduleChart(nextDate, { previous: current }).rows.flatMap(changed), []);
});

test('rejects invalid prepared dates, time intervals and unknown groups', () => {
  assert.throws(() => prepareScheduleChart(null), /accepted Kyiv schedule/i);
  assert.throws(() => prepareScheduleChart(withDays([[[15, 30]], null], [true, false])), /interval/i);
  assert.throws(() => prepareScheduleChart(current, { group: 'GPV9.9' }), /group/i);
  assert.throws(() => prepareScheduleChart(current, { group: null, date: '2026-12-06' }), /date/i);
});

test('reproduces the published GPV 6.2 chart from prepared data', () => {
  const chart = prepareScheduleChart(current);
  assert.equal(chart.metadata, 'Оновлення розкладу в джерелі: 04.12.2026 07:48 · Дані отримано: 04.12.2026, 08:25');
  const rendered = renderSchedulePng(chart);
  const actual = PNG.sync.read(rendered);
  const reference = PNG.sync.read(fixture('upstream.png'));
  assert.deepEqual([actual.width, actual.height], [1325, 413]);
  assert.deepEqual([actual.width, actual.height], [reference.width, reference.height]);
  assert.deepEqual(rendered, fixture('main.golden.png'));
  assert.deepEqual(renderSchedulePng(chart), rendered);
  assert.deepEqual(renderSchedulePng(prepareScheduleChart(current, { previous: current })), rendered);

  // The upstream image uses a quantized palette and Chromium glyph rasterization.
  let close = 0;
  for (let i = 0; i < actual.data.length; i += 4) {
    if ([0, 1, 2].every(ch => Math.abs(actual.data[i + ch] - reference.data[i + ch]) <= 8)) close++;
  }
  assert.ok(close / (actual.width * actual.height) > 0.95, `Reference agreement: ${close / (actual.width * actual.height)}`);
});

test('renders the four cell states at the reference dimensions, with split icons and fills', () => {
  const status = withDays([[[60, 90], [150, 240]], null], [true, false]);
  const png = PNG.sync.read(renderSchedulePng(prepareScheduleChart(status)));
  const on = [255, 255, 255];
  const off = [226, 227, 229];
  const fills = [[on, on], [off, on], [on, off], [off, off]];
  for (const [hour, expected] of fills.entries()) {
    const x = 208 + 45 * hour;
    assert.deepEqual([pixel(png, x + 10, 235), pixel(png, x + 34, 235)], expected);
    assert.deepEqual(pixel(png, x + 10, 150), [241, 245, 249]);
  }
  const icons = fills.map((_, hour) => {
    const colors = [new Set(), new Set()];
    for (let x = 216 + hour * 45; x < 244 + hour * 45; x++) {
      for (let y = 240; y < 269; y++) colors[Number(x >= 231 + hour * 45)].add(pixel(png, x, y).join(','));
    }
    return colors.map(side => [side.has('0,0,0'), side.has('242,178,0')]);
  });
  assert.deepEqual(icons, [
    [[false, false], [false, false]],
    [[true, false], [false, true]],
    [[false, true], [true, false]],
    [[true, false], [true, false]],
  ]);
});

test('antialiases yellow icon edges against the background in cells and legend', () => {
  const status = withDays([[[60, 90], [150, 180]], null], [true, false]);
  const png = PNG.sync.read(renderSchedulePng(prepareScheduleChart(status)));
  const yellow = [242, 178, 0];
  for (const [left, right, top] of [[276, 291, 240], [306, 321, 240], [387, 402, 333], [554, 568, 333]]) {
    let antialiased = false;
    for (let x = left; x < right; x++) {
      const background = pixel(png, x, top - 1);
      for (let y = top; y < top + 30; y++) {
        const color = pixel(png, x, y);
        const coverage = 1 - color[2] / background[2];
        const blendsWithYellow = color.every((value, channel) =>
          Math.abs(value - (background[channel] + (yellow[channel] - background[channel]) * coverage)) <= 1);
        assert.ok(blendsWithYellow, `Unexpected yellow-half pixel at (${x}, ${y}): ${color}`);
        antialiased ||= coverage > 0 && coverage < 1;
      }
    }
    assert.ok(antialiased);
  }
});

test('limits red and green overlays to changed halves and retains the grid geometry', () => {
  const rendered = renderSchedulePng(prepareScheduleChart(current, { previous }));
  const png = PNG.sync.read(rendered);
  assert.deepEqual([png.width, png.height], [1325, 413]);
  assert.deepEqual(rendered, fixture('changes.golden.png'));
  assert.deepEqual(pixel(png, 353, 235), cancelled);
  assert.deepEqual(pixel(png, 375, 235), [255, 255, 255]);
  assert.deepEqual(pixel(png, 398, 235, 4), added);
  assert.deepEqual(pixel(png, 725, 330, 4), added);
  assert.deepEqual(pixel(png, 942, 330), cancelled);
  assert.deepEqual(pixel(png, 420, 235), [226, 227, 229]);

  const firstHalf = withDays([[[0, 30]], null], [true, false]);
  const secondHalf = withDays([[[30, 60]], null], [true, false]);
  const flipped = prepareScheduleChart(secondHalf, { previous: firstHalf });
  assert.deepEqual(changed(flipped.rows[0]), [[0, 'cancelled'], [30, 'added']]);
  const flipPng = PNG.sync.read(renderSchedulePng(flipped));
  assert.deepEqual(pixel(flipPng, 218, 235), cancelled);
  assert.deepEqual(pixel(flipPng, 242, 235, 4), added);
});

test('marks unknown halves without showing a full-hour outage symbol', () => {
  const partial = withDays([[[0, 30], [90, 120]], null], [false, false]);
  const png = PNG.sync.read(renderSchedulePng(prepareScheduleChart(partial)));
  for (const [x, unknownHalf] of [[208, 1], [253, 0]]) {
    for (const half of [0, 1]) {
      let black = false;
      const left = x + half * 22.5;
      for (let i = Math.ceil(left) + 2; i < left + 20; i++) {
        for (let y = 240; y < 269; y++) black ||= pixel(png, i, y).every(channel => channel === 0);
      }
      assert.equal(black, half !== unknownHalf);
    }
  }
});

test('reuses the same grid for a second date, a different group and the all-groups chart', () => {
  const twoDays = prepareScheduleChart(withDays([[], []], [true, true]));
  const alternate = prepareScheduleChart(current, { group: 'GPV1.1' });
  const matrix = prepareScheduleChart(current, { group: null });
  assert.deepEqual(twoDays.rows.map(row => row.label), ['4 грудня', '5 грудня']);
  assert.equal(alternate.group, 'GPV1.1');
  assert.equal(matrix.rows.length, 12);
  assert.equal(matrix.rows[11].label, 'Група 6.2');
  for (const [chart, height] of [[twoDays, 470], [alternate, 413], [matrix, 1022]]) {
    const png = PNG.sync.read(renderSchedulePng(chart));
    assert.deepEqual([png.width, png.height], [1325, height]);
  }
});

test('renders a full matrix with red and green half-hours alongside unknown cells', () => {
  const partial = { ...current, groups: { ...current.groups, 'GPV1.1': {
    ...current.groups['GPV1.1'], complete: [false, false],
  } } };
  const chart = prepareScheduleChart(partial, { group: null, previous });
  const bytes = renderSchedulePng(chart);
  assert.ok(validSchedulePng(bytes));
  const png = PNG.sync.read(bytes);
  assert.deepEqual([png.width, png.height], [1325, 1094]);
  const y = 208 + 11 * 57 + 8;
  assert.deepEqual([353, 375, 420].map(x => pixel(png, x, y)),
    [cancelled, [255, 255, 255], [226, 227, 229]]);
  assert.deepEqual(pixel(png, 398, y, 4), added);
  assert.deepEqual(pixel(png, 725, 940, 4), added);
  assert.deepEqual(pixel(png, 942, 940), cancelled);
  assert.deepEqual(pixel(png, 398, 216 + 57), [255, 255, 255]);
});

test('renders from snapshot files and rejects a newer baseline or an existing output', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'relectric-chart-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const output = join(dir, 'chart.png');
  const cli = fileURLToPath(new URL('render-schedule.js', import.meta.url));
  const [currentPath, previousPath] = ['current.json', 'previous.json'].map(name => fileURLToPath(fixturePath(name)));
  const render = (current, previous) => spawnSync(process.execPath, [cli, current, output, previous], { encoding: 'utf8' });

  const reversed = render(previousPath, currentPath);
  assert.equal(reversed.status, 1);
  assert.match(reversed.stderr, /earlier snapshot/);
  const valid = render(currentPath, previousPath);
  assert.equal(valid.status, 0, valid.stderr);
  assert.deepEqual(await readFile(output), fixture('changes.golden.png'));
  const existing = render(currentPath, previousPath);
  assert.equal(existing.status, 1);
  assert.match(existing.stderr, /EEXIST/);
});
