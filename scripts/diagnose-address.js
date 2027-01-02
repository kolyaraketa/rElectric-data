import { spawn } from 'node:child_process';
import { devNull } from 'node:os';
import { fileURLToPath } from 'node:url';
import { reportAddress } from '../src/address-diagnostics.js';
import { checkCount } from './bright-data.js';

function fail(status) {
  process.exitCode = 1;
  reportAddress('observe', { status }, (_, line) => process.stdout.write(line));
}

const { DTEK_PROXY_SERVER, DTEK_PROXY_USERNAME, DTEK_PROXY_PASSWORD } = process.env;
const brightData = process.argv[2] === 'bright-data';
const route = DTEK_PROXY_SERVER || DTEK_PROXY_USERNAME || DTEK_PROXY_PASSWORD ? 'proxy' : brightData ? 'bright-data' : 'direct';
if (process.argv.length !== 3 || process.argv[2] !== route) {
  fail('invalid_route');
} else if (brightData && !checkCount(process.env)) {
  fail('invalid_browser_api');
} else {
  // Match the read-only job. Discard the transfer even when Actions supplies GITHUB_OUTPUT.
  const observer = fileURLToPath(new URL('./observe-address.js', import.meta.url));
  const child = spawn(process.execPath, brightData ? [observer, route] : [observer], {
    env: { ...process.env, GITHUB_OUTPUT: devNull }, stdio: ['ignore', 'ignore', 'ignore', 'pipe'],
  });
  let grace, line = '';
  child.stdio[3].setEncoding('utf8').on('data', chunk => { line += chunk; });
  const deadline = setTimeout(() => {
    child.kill('SIGTERM');
    grace = setTimeout(() => child.kill('SIGKILL'), 5000);
  }, brightData ? 70_000 + (checkCount(process.env) - 1) * 320_000 : 50_000);
  child.on('error', () => fail('internal_error'));
  child.on('close', code => {
    clearTimeout(deadline);
    clearTimeout(grace);
    if (process.exitCode) return;
    if (grace) {
      // Preserve any metering collected during shutdown, never a late success.
      if (!brightData) return fail('observation_timeout');
      try {
        const entry = JSON.parse(line);
        entry.status = 'observation_timeout';
        process.stdout.write(JSON.stringify(entry) + '\n');
        process.exitCode = 1;
        return;
      } catch { return fail('observation_timeout'); }
    }
    if (!line) return fail('internal_error');
    process.stdout.write(line);
    process.exitCode = code === 0 ? 0 : 1;
  });
}
