import { readFile } from 'node:fs/promises';
import { initWasm, Resvg } from '@resvg/resvg-wasm';

const asset = name => new URL(`chart-assets/${name}`, import.meta.url);
const [wasm, regular, bold, outage] = await Promise.all([
  readFile(new URL(import.meta.resolve('@resvg/resvg-wasm/index_bg.wasm'))),
  readFile(asset('LiberationSans-Regular.ttf')),
  readFile(asset('LiberationSans-Bold.ttf')),
  readFile(asset('outage.svg'), 'utf8'),
]);
await initWasm(wasm);

// Chart coordinates are measured at the 1.5× scale of the published PNGs.
const WIDTH = 1325;
const LEFT = 36.5;
const LABEL = 171;
const HOUR = 45;
const HEADER = 81.5;
const ROW = 57;
const TABLE = LABEL + 24 * HOUR;
const HOURS_LEFT = LEFT + LABEL;
const palette = {
  bg: '#f6f8fb', panel: '#fff', ink: '#0e1624', muted: '#6b7785', header: '#f1f5f9',
  grid: '#e2e8f0', edge: '#cbd5e1', off: '#e2e3e5', swatchOff: '#d7dbe1', amber: '#f2b200',
  added: '#FFDEDC', cancelled: '#D6F5DD', unknown: 'url(#unknown)',
};

const rect = (x, y, w, h, fill, edge = '') =>
  `<rect x="${x}" y="${y}" width="${w}" height="${h}" fill="${fill}" ${edge}/>`;
const rule = (path, color = palette.grid) => `<path d="${path}" fill="none" stroke="${color}" stroke-width="1.5"/>`;
const escape = value => value.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;');
const text = (x, y, value, size, style = '') =>
  `<text x="${x}" y="${y}" font-size="${size}" ${style}>${escape(value)}</text>`;

const question = (x, y, size) =>
  text(x, y + size / 3, '?', size, `text-anchor="middle" font-weight="700" fill="${palette.muted}"`);
const bolt = (fill, half = '') => `<use href="#outage" fill="${fill}" ${half ? `clip-path="url(#${half}-half)"` : ''}/>`;

function icon(x, y, first, second) {
  if (first === 'on' && second === 'on') return '';
  if (first === 'unknown' && second === 'unknown') return question(x, y, 24);

  const unknown = first === 'unknown' || second === 'unknown';
  const firstOff = first === 'off';
  // A single split fill keeps the yellow edges free of a black underlayer.
  const content = unknown ? bolt('#000', firstOff ? 'left' : 'right')
    : first === second ? bolt('#000') : bolt(`url(#yellow-${firstOff ? 'right' : 'left'})`);
  return `<g transform="translate(${x - 15} ${y - 15}) scale(1.5)">${content}</g>`
    + (unknown ? question(x + (firstOff ? 11 : -11), y, 18) : '');
}

function cell(x, y, w, h, first, second, changes = [], swatch = false) {
  const off = swatch ? palette.swatchOff : palette.off;
  const fill = (state, change) => change ? palette[change]
    : state === 'off' ? off : state === 'unknown' ? palette.unknown : palette.panel;
  const left = fill(first, changes[0]);
  const right = fill(second, changes[1]);
  const half = w / 2;
  return rect(x, y, left === right ? w : half, h, left)
    + (left === right ? '' : rect(x + half, y, half, h, right))
    + icon(x + half + (swatch ? 0 : 1), y + h / 2 + (swatch ? 0 : 0.5), first, second);
}

function table(rows, top, isMatrix) {
  const rowTop = top + HEADER;
  const height = HEADER + rows.length * ROW;
  const bold = 'font-weight="700"';
  const out = [`<g clip-path="url(#table)">`,
    rect(LEFT, top, TABLE, HEADER, palette.header)];
  if (isMatrix) {
    out.push(`<path d="M${LEFT + 8} ${top + 1} L${HOURS_LEFT - 8} ${rowTop - 1}" stroke="${palette.edge}" stroke-width=".75"/>`,
      text(HOURS_LEFT - 16, top + 27, 'Час', 18, `${bold} text-anchor="end"`),
      text(52.5, rowTop - 14, 'Група', 18, bold));
  } else {
    out.push(text(52.5, top + 37.5, 'Часові', 18, bold), text(52.5, top + 58.5, 'проміжки', 18, bold));
  }
  for (let hour = 0; hour < 24; hour++) {
    const x = HOURS_LEFT + hour * HOUR + 16.5;
    const range = [hour, hour + 1].map(n => String(n).padStart(2, '0')).join('-');
    out.push(text(0, 0, range, 18, `${bold} letter-spacing=".45" transform="translate(${x} ${top + 16}) rotate(90)"`));
  }
  for (const [i, row] of rows.entries()) {
    const y = rowTop + i * ROW;
    if (row.label) {
      out.push(rect(LEFT, y, LABEL, ROW, 'url(#label)'), text(52.5, y + 35, row.label, 18, bold));
    }
    if (row.slots === null) {
      const x = row.label ? HOURS_LEFT : LEFT;
      const width = row.label ? TABLE - LABEL : TABLE;
      out.push(rect(x, y, width, ROW, palette.header),
        text(x + width / 2, y + 35, 'Дані графіка відсутні', 18,
          `${bold} text-anchor="middle" fill="${palette.muted}"`));
    } else {
      for (let hour = 0; hour < 24; hour++) {
        const slot = hour * 2;
        const x = HOURS_LEFT + hour * HOUR;
        out.push(cell(x, y, HOUR, ROW, row.slots[slot], row.slots[slot + 1], row.changes.slice(slot, slot + 2)));
      }
      for (let hour = 1; hour < 24; hour++) out.push(rule(`M${HOURS_LEFT + hour * HOUR + 0.25} ${y}v${ROW}`));
    }
    if (row.label) out.push(rule(`M${HOURS_LEFT + 0.25} ${y}v${ROW}`));
    out.push(rule(`M${LEFT} ${y - 0.25}h${TABLE}`));
  }
  for (let hour = 0; hour < 24; hour++) out.push(rule(`M${HOURS_LEFT + hour * HOUR + 0.25} ${top}v${HEADER}`));
  out.push('</g>', rect(LEFT + 0.25, top + 0.25, TABLE - 0.25, height - 0.5, 'none',
    `rx="15" stroke="${palette.edge}" stroke-width="1.5"`));
  return out.join('');
}

function legend(top, hasChanges, hasUnknown) {
  const items = [
    [36, top, 'Світло є', 'on', 'on', null, -0.25],
    [187.5, top, 'Світла нема', 'off', 'off', null, -0.75],
    [364.5, top, 'Перші 30 хв.', 'off', 'on', null, 0.5],
    [546, top, 'Другі 30 хв.', 'on', 'off', null, -0.5],
  ];
  if (hasChanges) items.push(
    [721, top, 'Додано відключення', 'off', 'off', 'added'],
    [938, top, 'Скасовано відключення', 'on', 'on', 'cancelled'],
  );
  if (hasUnknown) {
    items.push([hasChanges ? 36 : 721, hasChanges ? top + 72 : top, 'Дані відсутні', 'unknown', 'unknown']);
  }
  return items.map(([x, y, label, first, second, change, labelOffset = 0]) =>
    cell(x + 0.75, y + 0.75, 43.5, 55.5, first, second, [change, change], true)
    + rect(x + 0.75, y + 0.75, 43.5, 55.5, 'none', `stroke="${palette.grid}" stroke-width="1.5"`)
    + text(x + 57 + labelOffset, y + 33.5, label, 15, 'fill="#000"')).join('');
}

export function renderSchedulePng({ group, title, metadata, rows }) {
  const isMatrix = group === null;
  const top = isMatrix ? 126.5 : 144.5;
  const tableHeight = HEADER + rows.length * ROW;
  const legendTop = top + tableHeight + 36.5;
  const hasChanges = rows.some(row => row.changes.some(Boolean));
  const hasUnknown = rows.some(row => row.slots?.includes('unknown'));
  const height = Math.ceil(legendTop + ROW + 36 + (hasChanges && hasUnknown ? 72 : 0));
  const badge = isMatrix ? '' :
    rect(1086.75, 36.75, 200.75, 51, '#ffd666', `rx="25.5" stroke="#e3b617" stroke-width="1.5"`)
    + text(1187.125, 74, group.replace('GPV', 'Група: '), 33, 'fill="#000" text-anchor="middle"');
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="${WIDTH}" height="${height}"
      font-family="Liberation Sans" fill="${palette.ink}">
    <defs>
      ${outage}
      <linearGradient id="yellow-left" x2="20" gradientUnits="userSpaceOnUse">
        <stop offset=".5" stop-color="${palette.amber}"/><stop offset=".5" stop-color="#000"/>
      </linearGradient>
      <linearGradient id="yellow-right" x2="20" gradientUnits="userSpaceOnUse">
        <stop offset=".5" stop-color="#000"/><stop offset=".5" stop-color="${palette.amber}"/>
      </linearGradient>
      <clipPath id="left-half"><rect width="10" height="20"/></clipPath>
      <clipPath id="right-half"><rect x="10" width="10" height="20"/></clipPath>
      <clipPath id="table"><rect x="${LEFT}" y="${top}" width="${TABLE}" height="${tableHeight}" rx="15"/></clipPath>
      <linearGradient id="label"><stop stop-color="${palette.header}"/><stop offset="1" stop-color="#fff"/></linearGradient>
      <pattern id="unknown" width="15" height="15" patternUnits="userSpaceOnUse" patternTransform="rotate(45)">
        <rect width="15" height="15" fill="#fff"/><rect width="7.5" height="15" fill="${palette.header}"/>
      </pattern>
    </defs>
    ${rect(0, 0, WIDTH, height, palette.bg)}
    ${text(36, isMatrix ? 62 : 71, title, 30, 'font-weight="700" letter-spacing=".3"')}
    ${badge}
    ${text(36, isMatrix ? 107 : 125, metadata, 15, `fill="${palette.muted}"`)}
    ${table(rows, top, isMatrix)}
    ${legend(legendTop, hasChanges, hasUnknown)}
  </svg>`;
  const rasterizer = new Resvg(svg, { font: { fontBuffers: [regular, bold] } });
  try {
    const image = rasterizer.render();
    try {
      return Buffer.from(image.asPng());
    } finally {
      image.free();
    }
  } finally {
    rasterizer.free();
  }
}
