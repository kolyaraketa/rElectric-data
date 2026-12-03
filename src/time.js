const format = new Intl.DateTimeFormat('sv-SE', {
  timeZone: 'Europe/Kyiv', year: 'numeric', month: '2-digit', day: '2-digit',
  hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23',
});

export const kyivWall = ms => format.format(ms).replace(' ', 'T');
export const kyivDate = ms => kyivWall(ms).slice(0, 10);
export const nextDay = date => new Date(Date.parse(date) + 86_400_000).toISOString().slice(0, 10);

export function dateFromEpoch(seconds) {
  if (!['number', 'string'].includes(typeof seconds) || !/^\d+$/.test(String(seconds))) return null;
  const ms = Number(seconds) * 1000;
  return ms >= Date.UTC(1999, 11, 31, 22) && ms < Date.UTC(2099, 11, 31, 22) ? kyivDate(ms) : null;
}

export function isoMillis(value) {
  if (typeof value !== 'string' || !/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d{3})?Z$/.test(value)) return null;
  const ms = Date.parse(value);
  return Number.isFinite(ms) && [new Date(ms).toISOString(), new Date(ms).toISOString().replace('.000Z', 'Z')].includes(value)
    ? ms : null;
}

export function boundaryResolver() {
  const cache = new Map();
  const walls = new Map();
  function wall(ms) {
    if (!walls.has(ms)) walls.set(ms, kyivWall(ms));
    return walls.get(ms);
  }
  return (date, minute) => {
    const civil = Date.parse(date) + minute * 60_000;
    if (!cache.has(civil)) {
      const target = new Date(civil).toISOString().slice(0, 19);
      const offsets = new Set([-1, 0, 1].map(day => {
        const probe = civil + day * 86_400_000;
        return Date.parse(wall(probe) + 'Z') - probe;
      }));
      const matches = [...offsets].map(offset => civil - offset).filter(ms => wall(ms) === target);
      cache.set(civil, matches.length === 1 ? matches[0] : null);
    }
    return cache.get(civil);
  };
}
