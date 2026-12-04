import { readFile, writeFile } from 'node:fs/promises';
import { prepareScheduleChart } from '../src/schedule-chart.js';
import { renderSchedulePng } from '../src/schedule-png.js';

async function loadSnapshot(path) {
  const snapshot = JSON.parse(await readFile(path, 'utf8'));
  if (snapshot?.version !== 1 || snapshot.region !== 'kyiv-region' || !Object.hasOwn(snapshot, 'schedule')
    || typeof snapshot.streamId !== 'string' || !Number.isSafeInteger(snapshot.generation) || snapshot.generation < 1) {
    throw new Error(`Expected a v1 Kyiv Oblast snapshot in ${path}`);
  }
  return snapshot;
}

try {
  const [input, output, baseline, ...extra] = process.argv.slice(2);
  if (!input || !output || extra.length) {
    throw new Error('Usage: node scripts/render-schedule.js SNAPSHOT.json OUTPUT.png [PREVIOUS-SNAPSHOT.json]');
  }
  const [current, previous] = await Promise.all([loadSnapshot(input), baseline ? loadSnapshot(baseline) : null]);
  if (previous && (previous.streamId !== current.streamId || previous.generation > current.generation
    || previous.generation === current.generation && previous.schedule?.hash !== current.schedule?.hash)) {
    throw new Error('Expected an earlier snapshot from the same stream');
  }
  const png = renderSchedulePng(prepareScheduleChart(current.schedule, { previous: previous?.schedule }));
  await writeFile(output, png, { flag: 'wx' });
} catch (error) {
  console.error(error.message);
  process.exitCode = 1;
}
