import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { MockJira, DEFAULT_FIELDS } from './helpers/mock-jira.js';
import { makeGitWorkspace } from './helpers/git-fixture.js';
import { JiraClient } from '../src/jira.js';
import { loadConfig, jqlFor } from '../src/config.js';
import { Worker, reap } from '../src/worker.js';
import { createMcpServer } from '../src/mcp.js';
import { LocalGitHost } from '../src/git-host.js';
import { Logger } from '../src/logger.js';

// No value here is a default. If a code path still uses STATUS or TRANSITION
// directly, one of these custom names will fail to resolve.
const statusFlow = {
  statuses: {
    backlog: 'Ideas',
    triaged: 'Refined',
    ready: 'Queued for Robot',
    inBuild: 'Implementing',
    inReview: 'Human Review',
    done: 'Released',
    failed: 'Blocked',
  },
  transitions: {
    markReady: 'Approve Idea',
    claim: 'Start Implementing',
    report: 'Submit for Review',
    requeue: 'Return to Queue',
    reject: 'Block',
  },
};

const jiraFlow = {
  Ideas: [{ id: 'c1', name: 'Refine', to: 'Refined' }],
  Refined: [{ id: 'c2', name: 'Approve Idea', to: 'Queued for Robot' }],
  'Queued for Robot': [{ id: 'c3', name: 'Start Implementing', to: 'Implementing' }],
  Implementing: [
    { id: 'c4', name: 'Return to Queue', to: 'Queued for Robot' },
    { id: 'c5', name: 'Block', to: 'Blocked' },
    { id: 'c6', name: 'Submit for Review', to: 'Human Review' },
  ],
  'Human Review': [{ id: 'c7', name: 'Release', to: 'Released' }],
  Blocked: [{ id: 'c4', name: 'Return to Queue', to: 'Queued for Robot' }],
};

const quiet = { info() {}, warn() {}, error() {} };
const baseEnv = {
  FLEET_JIRA_URL: 'https://example.atlassian.net',
  FLEET_JIRA_EMAIL: 'bot@example.com',
  FLEET_JIRA_TOKEN: 'token',
  FLEET_REPO: '/tmp/repo',
};

function customClient(baseUrl) {
  return new JiraClient({
    baseUrl,
    email: 'bot@example.com',
    token: 'token',
    project: 'FLT',
    fields: DEFAULT_FIELDS,
    statusFlow,
  });
}

function customCfg(baseUrl, repoPath, tmp) {
  return {
    command: 'run',
    verbose: false,
    statusFlow,
    jira: {
      baseUrl,
      email: 'bot@example.com',
      token: 'token',
      project: 'FLT',
      fields: DEFAULT_FIELDS,
      statusFlow,
      statuses: statusFlow.statuses,
      transitions: statusFlow.transitions,
    },
    repo: { path: repoPath, remote: null, baseBranch: 'main' },
    worker: { id: 'worker-custom', adapter: 'script', adapterPath: null, once: true, pollMinMs: 1, pollMaxMs: 2 },
    timings: { leaseRefreshMs: 60_000, leaseStaleMs: 60_000, runTimeoutMs: 30_000 },
    retryBudget: 1,
    gitHost: { kind: 'local' },
    logFile: path.join(tmp, 'worker.log'),
  };
}

test('worker env and CLI configure the status flow and poll query', () => {
  const cfg = loadConfig([], {
    ...baseEnv,
    FLEET_STATUS_READY: 'Queued for Robot',
    FLEET_STATUS_IN_BUILD: 'Implementing',
    FLEET_TRANSITION_CLAIM: 'Start Implementing',
  });
  assert.equal(cfg.statusFlow.statuses.ready, 'Queued for Robot');
  assert.equal(cfg.statusFlow.statuses.inBuild, 'Implementing');
  assert.equal(cfg.statusFlow.transitions.claim, 'Start Implementing');
  assert.equal(cfg.jira.statuses.inReview, 'In Review', 'unset roles keep their defaults');
  assert.equal(
    jqlFor(cfg),
    'project = FLT AND status = "Queued for Robot" ORDER BY priority DESC, created ASC',
  );

  const flagged = loadConfig(
    ['--status-ready', 'Ready Custom', '--status-in-review', 'Review Custom', '--transition-requeue', 'Return'],
    { ...baseEnv },
  );
  assert.equal(flagged.statusFlow.statuses.ready, 'Ready Custom');
  assert.equal(flagged.statusFlow.statuses.inReview, 'Review Custom');
  assert.equal(flagged.statusFlow.transitions.requeue, 'Return');
});

test('worker Jira claim, report, requeue and reject resolve custom names', async () => {
  const mock = new MockJira({ flow: jiraFlow });
  const baseUrl = await mock.start();
  try {
    const jira = customClient(baseUrl);

    mock.addTicket({ key: 'FLT-1', status: 'Queued for Robot' });
    await jira.claim('FLT-1', { workerId: 'worker-custom', now: new Date('2026-01-01T00:00:00Z') });
    assert.equal(mock.plain('FLT-1').status, 'Implementing');
    assert.equal(mock.plain('FLT-1').worker, 'worker-custom');

    const active = await jira.findInBuild();
    assert.deepEqual(active.map((t) => t.key), ['FLT-1']);

    await jira.report('FLT-1', { branch: 'FLT-1-custom', prUrl: 'https://example.test/pr/1' });
    assert.equal(mock.plain('FLT-1').status, 'Human Review');
    assert.equal(mock.plain('FLT-1').branch, 'FLT-1-custom');

    mock.addTicket({
      key: 'FLT-2',
      status: 'Implementing',
      fields: {
        [DEFAULT_FIELDS.worker]: 'worker-custom',
        [DEFAULT_FIELDS.lease]: '2026-01-01T00:00:00.000Z',
      },
    });
    await jira.requeue('FLT-2', { reason: 'custom requeue' });
    assert.equal(mock.plain('FLT-2').status, 'Queued for Robot');
    assert.equal(mock.plain('FLT-2').worker, null);
    assert.equal(mock.plain('FLT-2').lease, null);

    mock.addTicket({ key: 'FLT-3', status: 'Queued for Robot' });
    await jira.claim('FLT-3', { workerId: 'worker-custom' });
    await jira.reject('FLT-3', { reason: 'custom reject' });
    assert.equal(mock.plain('FLT-3').status, 'Blocked');
  } finally {
    await mock.stop();
  }
});

test('a full worker poll runs through a renamed status flow', async () => {
  const mock = new MockJira({ flow: jiraFlow });
  const baseUrl = await mock.start();
  const ws = makeGitWorkspace();
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'fleet-custom-flow-'));
  const saved = {
    file: process.env.FLEET_SCRIPT_FILE,
    content: process.env.FLEET_SCRIPT_CONTENT,
  };
  try {
    process.env.FLEET_SCRIPT_FILE = 'CUSTOM_OUTPUT.md';
    process.env.FLEET_SCRIPT_CONTENT = 'custom workflow\n';
    mock.addTicket({
      key: 'FLT-10',
      summary: 'Prove custom statuses',
      status: 'Queued for Robot',
      description: 'A custom workflow.\n\nAcceptance criteria:\n- uses configured names',
    });
    const cfg = customCfg(baseUrl, ws.workspace, tmp);
    const worker = new Worker({ cfg, logger: new Logger({ file: cfg.logFile }), gitHost: new LocalGitHost() });

    const summary = await worker.pollOnce();

    assert.equal(summary.completed, 1);
    assert.equal(mock.plain('FLT-10').status, 'Human Review');
    assert.equal(mock.plain('FLT-10').worker, 'worker-custom');
    assert.match(mock.plain('FLT-10').branch, /^FLT-10-prove-custom-statuses$/);
  } finally {
    if (saved.file === undefined) delete process.env.FLEET_SCRIPT_FILE;
    else process.env.FLEET_SCRIPT_FILE = saved.file;
    if (saved.content === undefined) delete process.env.FLEET_SCRIPT_CONTENT;
    else process.env.FLEET_SCRIPT_CONTENT = saved.content;
    await mock.stop();
    ws.cleanup();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('worker MCP uses the custom flow for queue, claim, report and reset', async () => {
  const mock = new MockJira({ flow: jiraFlow });
  const baseUrl = await mock.start();
  try {
    const cfg = {
      statusFlow,
      jira: { project: 'FLT', fields: DEFAULT_FIELDS },
      timings: { leaseStaleMs: 15 * 60_000 },
      worker: { id: 'mcp-custom' },
    };
    const server = createMcpServer({ jira: customClient(baseUrl), cfg, logger: quiet });
    const call = async (name, args = {}) => {
      const response = await server.handle({
        jsonrpc: '2.0',
        id: 1,
        method: 'tools/call',
        params: { name, arguments: args },
      });
      return JSON.parse(response.result.content[0].text);
    };

    mock.addTicket({ key: 'FLT-20', status: 'Queued for Robot', summary: 'custom MCP' });
    assert.deepEqual((await call('list_claimable_tickets')).map((t) => t.key), ['FLT-20']);
    assert.equal((await call('claim_ticket', { key: 'FLT-20' })).status, 'Implementing');
    assert.equal(mock.plain('FLT-20').status, 'Implementing');

    const reported = await call('report_run_result', {
      key: 'FLT-20',
      branch: 'FLT-20-custom',
      pr_url: 'https://example.test/pr/20',
    });
    assert.equal(reported.status, 'Human Review');
    assert.equal(mock.plain('FLT-20').status, 'Human Review');

    mock.addTicket({ key: 'FLT-21', status: 'Implementing' });
    const reset = await call('reset_claim', { key: 'FLT-21', force: true });
    assert.equal(reset.status, 'Queued for Robot');
    assert.equal(mock.plain('FLT-21').status, 'Queued for Robot');
  } finally {
    await mock.stop();
  }
});

test('the worker reaper scans and requeues the configured active status', async () => {
  const mock = new MockJira({ flow: jiraFlow });
  const baseUrl = await mock.start();
  try {
    // Deliberately leave the client on defaults: reap() must bind it to cfg's
    // configured flow rather than relying on the caller to pass both.
    const jira = new JiraClient({
      baseUrl,
      email: 'bot@example.com',
      token: 'token',
      project: 'FLT',
      fields: DEFAULT_FIELDS,
    });
    const cfg = {
      statusFlow,
      jira: { project: 'FLT', fields: DEFAULT_FIELDS },
      timings: { leaseStaleMs: 15 * 60_000 },
    };
    mock.addTicket({
      key: 'FLT-30',
      status: 'Implementing',
      fields: {
        [DEFAULT_FIELDS.worker]: 'dead-worker',
        [DEFAULT_FIELDS.lease]: '2026-01-01T00:00:00.000Z',
      },
    });
    mock.addTicket({ key: 'FLT-31', status: 'Queued for Robot' });

    const summary = await reap({
      cfg,
      jira,
      logger: quiet,
      now: () => Date.parse('2026-01-01T01:00:00Z'),
    });

    assert.equal(summary.requeued, 1);
    assert.deepEqual(summary.keys, ['FLT-30']);
    assert.equal(mock.plain('FLT-30').status, 'Queued for Robot');
    assert.equal(mock.plain('FLT-30').worker, null);
    assert.equal(mock.plain('FLT-31').status, 'Queued for Robot');
  } finally {
    await mock.stop();
  }
});