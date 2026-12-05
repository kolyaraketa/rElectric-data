const WORKFLOW_URL = 'https://api.github.com/repos/kolyaraketa/rElectric-data/actions/workflows/prepare.yml';
const SCHEDULER_HANDLER = 'dispatchScheduledRun';
const TRIGGER_UID_PROPERTY = 'SCHEDULER_TRIGGER_UID';

function verifyScheduler() {
  const properties = PropertiesService.getScriptProperties();
  const workflow = requestWorkflow_(githubToken_(properties), false);
  if (workflow?.state !== 'active' || workflow.path !== '.github/workflows/prepare.yml') {
    throw new Error('GitHub did not return the active prepare.yml workflow.');
  }
  console.log('GitHub workflow is active.');
}

function installScheduler() {
  setSchedulerEnabled_(true);
}

function uninstallScheduler() {
  setSchedulerEnabled_(false);
}

function setSchedulerEnabled_(enabled) {
  const lock = LockService.getScriptLock();
  lock.waitLock(30_000);
  try {
    const properties = PropertiesService.getScriptProperties();
    const installed = properties.getProperty(TRIGGER_UID_PROPERTY);
    const triggers = ScriptApp.getProjectTriggers().filter(trigger => trigger.getHandlerFunction() === SCHEDULER_HANDLER);
    if (installed && !triggers.some(trigger => trigger.getUniqueId() === installed)) {
      throw new Error('Use the Google account that installed the scheduler.');
    }

    if (enabled) githubToken_(properties);
    else properties.deleteProperty(TRIGGER_UID_PROPERTY);
    for (const trigger of triggers) {
      if (!enabled || trigger.getUniqueId() !== installed) ScriptApp.deleteTrigger(trigger);
    }
    if (!enabled || installed) return;

    const trigger = ScriptApp.newTrigger(SCHEDULER_HANDLER).timeBased().everyMinutes(5).create();
    try {
      properties.setProperty(TRIGGER_UID_PROPERTY, trigger.getUniqueId());
    } catch {
      ScriptApp.deleteTrigger(trigger);
      throw new Error('Could not record the scheduler trigger.');
    }
  } finally {
    lock.releaseLock();
  }
}

function dispatchScheduledRun(event) {
  const lock = LockService.getScriptLock();
  if (!lock.tryLock(0)) return;
  try {
    const properties = PropertiesService.getScriptProperties();
    const installed = properties.getProperty(TRIGGER_UID_PROPERTY);
    const uid = event?.triggerUid;
    if (!installed) return;
    // An unsafe number can represent more than one trigger ID.
    if (typeof uid === 'number' && !Number.isSafeInteger(uid)) throw new Error('Unsafe numeric trigger ID from Apps Script.');
    if ((typeof uid === 'number' ? String(uid) : uid) !== installed) return;

    const result = requestWorkflow_(githubToken_(properties), true);
    const runId = result?.workflow_run_id;
    if (!Number.isSafeInteger(runId) || runId <= 0) throw new Error('GitHub returned an invalid workflow run ID.');
    console.log(`GitHub accepted workflow run ${runId}.`);
  } finally {
    lock.releaseLock();
  }
}

function githubToken_(properties) {
  const token = properties.getProperty('GITHUB_TOKEN');
  if (!token || /[\s\x00-\x1f\x7f]/.test(token)) throw new Error('Set GITHUB_TOKEN in Script Properties.');
  return token;
}

function requestWorkflow_(token, dispatch) {
  const options = {
    method: dispatch ? 'post' : 'get',
    validateHttpsCertificates: true,
    followRedirects: false,
    muteHttpExceptions: true,
    timeoutSeconds: 10,
    headers: {
      Accept: 'application/vnd.github+json',
      Authorization: `Bearer ${token}`,
      'User-Agent': 'relectric-data-scheduler',
      'X-GitHub-Api-Version': '2026-03-10',
    },
  };
  if (dispatch) {
    options.contentType = 'application/json';
    options.payload = JSON.stringify({ ref: 'main', inputs: { publish: true, bootstrap: false } });
  }

  let response;
  try {
    response = UrlFetchApp.fetch(dispatch ? `${WORKFLOW_URL}/dispatches` : WORKFLOW_URL, options);
  } catch {
    throw new Error('GitHub request failed before a response was received.');
  }
  const status = response.getResponseCode();
  if (status !== 200) throw new Error(`GitHub returned HTTP ${status}.`);
  try {
    return JSON.parse(response.getContentText());
  } catch {
    throw new Error('GitHub returned invalid JSON.');
  }
}
