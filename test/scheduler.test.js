import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { runInNewContext } from 'node:vm';

const source = readFileSync(new URL('../scheduler/Code.gs', import.meta.url), 'utf8');
const workflow = 'https://api.github.com/repos/kolyaraketa/rElectric-data/actions/workflows/prepare.yml';
const response = (status, body) => ({ getResponseCode: () => status, getContentText: () => body });

function mockAppsScript(fetch = () => response(200, '{"workflow_run_id":123}')) {
  const properties = new Map([['GITHUB_TOKEN', 'test-github-token']]);
  const triggers = [];
  const requests = [];
  const messages = [];
  let owner = 'owner';
  let nextId = 4034124084959907503n;
  let locked = false;
  const lock = {
    tryLock() {
      if (locked) return false;
      locked = true;
      return true;
    },
    waitLock() { assert.ok(this.tryLock()); },
    releaseLock() { locked = false; },
  };
  const context = {
    PropertiesService: { getScriptProperties: () => ({
      getProperty: key => properties.get(key) ?? null,
      setProperty: (key, value) => properties.set(key, value),
      deleteProperty: key => properties.delete(key),
    }) },
    LockService: { getScriptLock: () => lock },
    ScriptApp: {
      getProjectTriggers: () => triggers.filter(trigger => trigger.owner === owner),
      newTrigger: handler => ({
        timeBased() { return this; },
        everyMinutes(minutes) { assert.equal(minutes, 5); return this; },
        create() {
          const id = String(nextId++);
          const trigger = { owner, getUniqueId: () => id, getHandlerFunction: () => handler };
          triggers.push(trigger);
          return trigger;
        },
      }),
      deleteTrigger(trigger) { triggers.splice(triggers.indexOf(trigger), 1); },
    },
    UrlFetchApp: { fetch(url, options) {
      requests.push({ url, options });
      return fetch(url, options);
    } },
    console: { log: message => messages.push(message) },
  };
  runInNewContext(source, context, { filename: 'Code.gs' });
  return { context, properties, triggers, requests, messages, useAccount: account => { owner = account; } };
}

test('verification reads the active workflow without installing a trigger or dispatching', () => {
  const { context, requests, triggers } = mockAppsScript(() => response(200, '{"state":"active","path":".github/workflows/prepare.yml"}'));
  context.verifyScheduler();
  assert.equal(triggers.length, 0);
  assert.equal(requests.length, 1);
  assert.equal(requests[0].url, workflow);
  assert.equal(requests[0].options.method, 'get');
  assert.equal(requests[0].options.payload, undefined);
  assert.equal(requests[0].options.validateHttpsCertificates, true);
  assert.equal(requests[0].options.followRedirects, false);
});

test('installation is idempotent and removal rejects stale events', () => {
  const { context, requests, triggers, useAccount } = mockAppsScript();
  context.installScheduler();
  context.installScheduler();
  assert.equal(triggers.length, 1);
  const stale = { triggerUid: triggers[0].getUniqueId() };
  useAccount('another-editor');
  assert.throws(() => context.installScheduler(), /Google account that installed/);
  assert.throws(() => context.uninstallScheduler(), /Google account that installed/);

  useAccount('owner');
  context.uninstallScheduler();
  assert.equal(triggers.length, 0);
  context.dispatchScheduledRun(stale);
  context.installScheduler();
  context.dispatchScheduledRun(stale);
  context.dispatchScheduledRun();
  assert.equal(requests.length, 0);
});

test('rejects a stale numeric event that rounds to the replacement trigger ID', () => {
  const { context, triggers, requests } = mockAppsScript();
  context.installScheduler();
  const staleId = triggers[0].getUniqueId();
  context.uninstallScheduler();
  context.installScheduler();
  const installedId = triggers[0].getUniqueId();
  assert.notEqual(staleId, installedId);
  assert.equal(Number(staleId), Number(installedId));

  assert.throws(() => context.dispatchScheduledRun({ triggerUid: Number(staleId) }), /unsafe numeric trigger ID/i);
  assert.equal(requests.length, 0);
  context.dispatchScheduledRun({ triggerUid: installedId });
  assert.equal(requests.length, 1);
});

test('a missing token blocks installation and dispatch while still allowing removal', () => {
  const { context, properties, triggers, requests } = mockAppsScript();
  properties.delete('GITHUB_TOKEN');
  assert.throws(() => context.installScheduler(), /Set GITHUB_TOKEN/);
  assert.equal(triggers.length, 0);
  properties.set('GITHUB_TOKEN', 'test-github-token');
  context.installScheduler();
  properties.delete('GITHUB_TOKEN');
  assert.throws(() => context.dispatchScheduledRun({ triggerUid: triggers[0].getUniqueId() }), /Set GITHUB_TOKEN/);
  context.uninstallScheduler();
  assert.equal(triggers.length, 0);
  assert.equal(requests.length, 0);
});

test('serializes dispatch and sends the fixed workflow request for the active trigger', () => {
  const { context, requests, triggers, messages } = mockAppsScript(() => {
    context.dispatchScheduledRun({ triggerUid: triggers[0].getUniqueId() });
    return response(200, '{"workflow_run_id":123}');
  });
  context.installScheduler();
  context.dispatchScheduledRun({ triggerUid: triggers[0].getUniqueId() });
  assert.equal(requests.length, 1);
  const [{ url, options }] = requests;
  assert.equal(url, `${workflow}/dispatches`);
  assert.equal(options.method, 'post');
  assert.equal(options.validateHttpsCertificates, true);
  assert.equal(options.followRedirects, false);
  assert.equal(options.headers.Authorization, 'Bearer test-github-token');
  assert.equal(options.headers['X-GitHub-Api-Version'], '2026-03-10');
  assert.deepEqual(JSON.parse(options.payload), { ref: 'main', inputs: { publish: true, bootstrap: false } });
  assert.deepEqual(messages, ['GitHub accepted workflow run 123.']);
});

test('rejects GitHub errors and unusable acknowledgements without logging secrets', () => {
  for (const [fetch, error] of [
    [() => response(302, 'test-github-token'), /HTTP 302/],
    [() => response(403, 'test-github-token'), /HTTP 403/],
    [() => response(200, 'test-github-token'), /invalid JSON/],
    [() => response(200, '{}'), /invalid workflow run ID/],
    [() => { throw new Error('test-github-token'); }, /request failed/],
  ]) {
    const { context, triggers, requests, messages } = mockAppsScript(fetch);
    context.installScheduler();
    const event = { triggerUid: triggers[0].getUniqueId() };
    assert.throws(() => context.dispatchScheduledRun(event), actual => {
      assert.match(actual.message, error);
      assert.doesNotMatch(actual.message, /test-github-token/);
      return true;
    });
    assert.equal(requests.length, 1);
    assert.deepEqual(messages, []);
    context.uninstallScheduler();
  }
});
