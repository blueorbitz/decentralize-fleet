import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  DEFAULT_FIELDS,
  STATUS,
  TRANSITION,
  envConfig,
  normalizeStatusFlow,
} from '../src/config.js';
import { MockJira, FIELDS } from './helpers/mock-jira.js';
import { JiraClient } from '../src/jira.js';
import { basicTransport } from '../src/transports.js';
import { createMcpServer } from '../src/mcp.js';
import { findStale, reap } from '../src/reaper.js';
import { validateConfig, requiredTransitionsFor } from '../src/setup-check.js';
import { buildPanelModel } from '../src/panel-model.js';
import { statusTone, actionHint } from '../src/static/issue-panel/src/display.js';
import {
  defaultRecord,
  normalizeRecord,
  recordFromInput,
  toEffectiveConfig,
} from '../src/settings/schema.js';
import { createSettingsService, renderWorkerEnv } from '../src/settings/service.js';
import { memoryStore } from '../src/settings/store.js';
import {
  STATUS_FLOW_INPUTS,
  formToRecord,
  formValues,
} from '../src/static/settings/model.js';

// Deliberately none of these names or transitions match the defaults. A test
// that passes here cannot be accidentally reading the hard-coded workflow.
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

const knownStatuses = [...Object.values(statusFlow.statuses), 'Released'];
const quiet = { info() {}, warn() {}, error() {} };
const now = Date.parse('2026-01-01T12:00:00Z');

async function withCustomJira(fn, options = {}) {
  const mock = new MockJira({
    flow: jiraFlow,
    knownStatuses,
    ...options,
  });
  const baseUrl = await mock.start();
  try {
    const jira = new JiraClient({
      transport: basicTransport({ baseUrl, email: 'fleet@example.com', token: 'x' }),
      project: 'FLT',
      fields: FIELDS,
      statusFlow,
    });
    return await fn({ mock, jira });
  } finally {
    await mock.stop();
  }
}

test('environment config uses custom status and transition names with default fallback', () => {
  const cfg = envConfig({
    FLEET_STATUS_READY: 'Queued for Robot',
    FLEET_STATUS_IN_BUILD: 'Implementing',
    FLEET_TRANSITION_CLAIM: 'Start Implementing',
  });

  assert.equal(cfg.statusFlow.statuses.ready, 'Queued for Robot');
  assert.equal(cfg.statusFlow.statuses.inBuild, 'Implementing');
  assert.equal(cfg.statusFlow.statuses.done, STATUS.DONE, 'unset roles keep their defaults');
  assert.equal(cfg.statusFlow.transitions.claim, 'Start Implementing');
  assert.equal(cfg.statusFlow.transitions.report, TRANSITION.REPORT);
  assert.equal(cfg.jira.statuses.ready, 'Queued for Robot', 'the Jira config exposes the same flow');
});

test('a settings record round-trips a custom flow into effective config and worker env', () => {
  const input = {
    projectKey: 'FLT',
    fields: { ...DEFAULT_FIELDS },
    statusFlow,
    timings: { leaseStaleMs: 123456 },
    worker: { leaseRefreshMs: 4567, retryBudget: 3 },
  };
  const record = recordFromInput(input, { projectId: '10001', projectKey: 'FLT' });
  assert.deepEqual(record.statusFlow, statusFlow);

  const reread = normalizeRecord(JSON.parse(JSON.stringify(record)), { projectId: '10001' });
  assert.deepEqual(reread.statusFlow, statusFlow, 'KVS normalization must not restore the defaults');

  const cfg = toEffectiveConfig(reread);
  assert.deepEqual(cfg.statusFlow, statusFlow);
  assert.deepEqual(cfg.jira.statuses, statusFlow.statuses);
  assert.deepEqual(cfg.jira.transitions, statusFlow.transitions);

  const env = renderWorkerEnv(reread);
  assert.match(env, /^FLEET_STATUS_READY=Queued for Robot$/m);
  assert.match(env, /^FLEET_STATUS_IN_BUILD=Implementing$/m);
  assert.match(env, /^FLEET_STATUS_IN_REVIEW=Human Review$/m);
  assert.match(env, /^FLEET_TRANSITION_CLAIM=Start Implementing$/m);
  assert.match(env, /^FLEET_TRANSITION_REPORT=Submit for Review$/m);
});

test('old records gain the default flow, and a partial flow fills the gaps', () => {
  const old = normalizeRecord({ projectKey: 'FLT' }, { projectId: '1' });
  assert.deepEqual(old.statusFlow, normalizeStatusFlow());

  const partial = normalizeRecord(
    { projectKey: 'FLT', statusFlow: { statuses: { inBuild: 'Implementing' } } },
    { projectId: '1' },
  );
  assert.equal(partial.statusFlow.statuses.inBuild, 'Implementing');
  assert.equal(partial.statusFlow.statuses.ready, STATUS.READY);
  assert.equal(partial.statusFlow.transitions.claim, TRANSITION.CLAIM);
});

test('saving a custom flow makes it the effective config for that project', async () => {
  const store = memoryStore();
  const service = createSettingsService({ store, env: {} });
  await service.save(
    '10001',
    {
      projectKey: 'FLT',
      fields: { ...DEFAULT_FIELDS },
      statusFlow,
      timings: { leaseStaleMs: 60000 },
      worker: { leaseRefreshMs: 30000, retryBudget: 2 },
    },
    { projectKey: 'FLT', validate: false },
  );

  const cfg = await service.loadEffectiveConfig({ projectId: '10001' });
  assert.deepEqual(cfg.statusFlow, statusFlow);
  assert.deepEqual(cfg.jira.statuses, statusFlow.statuses);
});

test('the settings form exposes every configurable status and transition', () => {
  const record = normalizeRecord(
    { projectKey: 'FLT', fields: DEFAULT_FIELDS, statusFlow },
    { projectId: '10001' },
  );
  const values = formValues(record);
  assert.equal(values.statusFlow.statuses.ready, 'Queued for Robot');
  assert.equal(values.statusFlow.transitions.reject, 'Block');

  for (const input of STATUS_FLOW_INPUTS) {
    const value = input.name.split('.').reduce((acc, key) => acc?.[key], values);
    assert.ok(value, `${input.name} has a value in the form`);
    assert.ok(input.label && input.hint, `${input.name} has a label and hint`);
  }

  const submitted = {
    projectKey: 'FLT',
    fields: record.fields,
    statusFlow: {
      statuses: { ...statusFlow.statuses, inBuild: 'Building' },
      transitions: { ...statusFlow.transitions, claim: 'Begin' },
    },
    timings: { leaseStaleMs: String(record.timings.leaseStaleMs) },
    worker: {
      leaseRefreshMs: String(record.worker.leaseRefreshMs),
      retryBudget: String(record.worker.retryBudget),
    },
  };
  const out = formToRecord(submitted, { record, projectKey: 'FLT' });
  assert.equal(out.statusFlow.statuses.inBuild, 'Building');
  assert.equal(out.statusFlow.transitions.claim, 'Begin');
  assert.equal(out.statusFlow.statuses.ready, 'Queued for Robot');

  // The JSX keeps dotted keys in state. Feed that exact shape back in, so a
  // status edit cannot be silently replaced by the last saved value.
  const flat = {};
  for (const [key, value] of Object.entries(submitted)) {
    if (value && typeof value === 'object') {
      for (const [inner, innerValue] of Object.entries(value)) {
        if (innerValue && typeof innerValue === 'object') {
          for (const [leaf, leafValue] of Object.entries(innerValue)) flat[`${key}.${inner}.${leaf}`] = leafValue;
        } else {
          flat[`${key}.${inner}`] = innerValue;
        }
      }
    } else {
      flat[key] = value;
    }
  }
  flat['statusFlow.statuses.inBuild'] = 'Flat Building';
  flat['statusFlow.transitions.claim'] = 'Flat Begin';
  const fromFlat = formToRecord(flat, { record, projectKey: 'FLT' });
  assert.equal(fromFlat.statusFlow.statuses.inBuild, 'Flat Building');
  assert.equal(fromFlat.statusFlow.transitions.claim, 'Flat Begin');
  assert.equal(fromFlat.statusFlow.statuses.ready, 'Queued for Robot');
  assert.equal(fromFlat.fields.worker, record.fields.worker);
});

test('readiness checks follow the configured workflow', async () => {
  await withCustomJira(async ({ mock, jira }) => {
    mock.addTicket({ key: 'FLT-1', status: 'Queued for Robot' });
    const result = await validateConfig({
      jira,
      record: { projectKey: 'FLT', fields: { ...DEFAULT_FIELDS }, statusFlow },
    });

    assert.equal(result.ok, true, result.lines.join('\n'));
    const transitions = result.checks.find((c) => c.id === 'transitions');
    assert.ok(transitions.lines.some((line) => line.includes('Queued for Robot -> Start Implementing -> Implementing')));
    assert.ok(transitions.lines.some((line) => line.includes('Implementing -> Submit for Review -> Human Review')));
  });
});

test('the required transition graph uses the configured names', () => {
  const edges = requiredTransitionsFor(statusFlow);
  assert.deepEqual(edges, [
    ['Refined', 'Approve Idea', 'Queued for Robot'],
    ['Queued for Robot', 'Start Implementing', 'Implementing'],
    ['Implementing', 'Return to Queue', 'Queued for Robot'],
    ['Implementing', 'Block', 'Blocked'],
    ['Implementing', 'Submit for Review', 'Human Review'],
  ]);
});

test('Forge Jira reads and writes with custom statuses and transitions', async () => {
  await withCustomJira(async ({ mock, jira }) => {
    mock.addTicket({ key: 'FLT-10', status: 'Refined', labels: [] });
    const dispatched = await jira.markReady('FLT-10');
    assert.equal(dispatched.status, 'Queued for Robot');
    assert.equal(mock.plain('FLT-10').status, 'Queued for Robot');

    const claimable = await jira.findClaimable();
    assert.deepEqual(claimable.map((t) => t.key), ['FLT-10']);

    await jira.claim('FLT-10', { workerId: 'worker-custom', now: new Date(now) });
    assert.equal(mock.plain('FLT-10').status, 'Implementing');
    assert.equal(mock.plain('FLT-10').worker, 'worker-custom');

    const active = await jira.findInBuild();
    assert.deepEqual(active.map((t) => t.key), ['FLT-10']);

    await jira.report('FLT-10', { branch: 'FLT-10-custom', prUrl: 'https://example.test/pr/1' });
    assert.equal(mock.plain('FLT-10').status, 'Human Review');
    assert.equal(mock.plain('FLT-10').branch, 'FLT-10-custom');

    mock.addTicket({ key: 'FLT-11', status: 'Queued for Robot' });
    await jira.claim('FLT-11', { workerId: 'worker-custom' });
    await jira.requeue('FLT-11', { reason: 'custom requeue' });
    assert.equal(mock.plain('FLT-11').status, 'Queued for Robot');
    assert.equal(mock.plain('FLT-11').worker, null);

    mock.addTicket({ key: 'FLT-12', status: 'Queued for Robot' });
    await jira.claim('FLT-12', { workerId: 'worker-custom' });
    await jira.reject('FLT-12', { reason: 'custom reject' });
    assert.equal(mock.plain('FLT-12').status, 'Blocked');

    // Failed/Blocked can be recovered through the configured requeue edge.
    await jira.requeue('FLT-12', { reason: 'retry after block' });
    assert.equal(mock.plain('FLT-12').status, 'Queued for Robot');
  });
});

test('Forge MCP reports and acts on the configured flow', async () => {
  await withCustomJira(async ({ mock, jira }) => {
    const cfg = {
      statusFlow,
      jira: { project: 'FLT', fields: FIELDS },
      timings: { leaseStaleMs: 15 * 60_000 },
      mcp: { defaultWorker: 'mcp-custom' },
    };
    const server = createMcpServer({ jira, cfg, logger: quiet });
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

    const claimed = await call('claim_ticket', { key: 'FLT-20' });
    assert.equal(claimed.status, 'Implementing');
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

    const status = await call('fleet_status');
    assert.equal(status.queued, 1);
    assert.equal(status.failed, 0);
    assert.equal(status.active, 0);
  });
});

test('the Forge reaper finds and requeues only the configured active status', async () => {
  await withCustomJira(async ({ mock }) => {
    // The reaper must bind the client to the flow passed in its config, just
    // like the production backend does through makeJiraClient.
    const jira = new JiraClient({
      transport: basicTransport({ baseUrl: mock.baseUrl, email: 'fleet@example.com', token: 'x' }),
      project: 'FLT',
      fields: FIELDS,
    });
    const staleLease = new Date(now - 30 * 60_000).toISOString();
    mock.addTicket({
      key: 'FLT-30',
      status: 'Implementing',
      fields: {
        [FIELDS.worker]: 'dead-worker',
        [FIELDS.lease]: staleLease,
        [FIELDS.retry]: 0,
      },
    });
    mock.addTicket({
      key: 'FLT-31',
      status: 'Queued for Robot',
      fields: { [FIELDS.lease]: staleLease },
    });

    jira.useStatusFlow(statusFlow);
    const [active] = await jira.findInBuild();
    const stale = findStale([active], { now, staleMs: 15 * 60_000, statusFlow });
    assert.deepEqual(stale.map((t) => t.key), ['FLT-30']);

    const summary = await reap({
      jira,
      fields: FIELDS,
      statusFlow,
      staleMs: 15 * 60_000,
      now,
      logger: quiet,
    });
    assert.equal(summary.requeued, 1);
    assert.deepEqual(summary.keys, ['FLT-30']);
    assert.equal(mock.plain('FLT-30').status, 'Queued for Robot');
    assert.equal(mock.plain('FLT-30').worker, null);
    assert.equal(mock.plain('FLT-31').status, 'Queued for Robot');
  });
});

test('the issue panel derives actions, completion, tones and hints from custom roles', () => {
  const active = buildPanelModel({
    ticket: {
      key: 'FLT-40',
      summary: 'custom panel',
      status: 'Implementing',
      labels: [],
      worker: 'worker-custom',
      lease: new Date(now).toISOString(),
      acceptanceCriteria: '',
    },
    now,
    statusFlow,
  });
  assert.equal(active.statusRole, 'inBuild');
  assert.equal(active.actions.canRequeue, true);
  assert.equal(active.actions.canDispatch, false);
  assert.deepEqual(active.statuses, statusFlow.statuses);
  assert.equal(active.isDone, false);

  const done = buildPanelModel({
    ticket: { key: 'FLT-41', summary: 'done', status: 'Released', labels: [], acceptanceCriteria: '' },
    now,
    statusFlow,
  });
  assert.equal(done.isDone, true);
  assert.equal(done.statusRole, 'done');

  assert.equal(statusTone('Implementing', statusFlow.statuses), 'warning');
  assert.equal(statusTone('Released', statusFlow.statuses), 'success');
  assert.equal(statusTone('Blocked', statusFlow.statuses), 'danger');
  assert.match(actionHint({ canDispatch: false, canRequeue: false }, statusFlow.statuses.ready), /Queued for Robot/);
});

test('default record remains the original protocol for an unconfigured project', () => {
  const record = defaultRecord({ projectId: '1', projectKey: 'FLT', env: {} });
  assert.equal(record.statusFlow.statuses.ready, STATUS.READY);
  assert.equal(record.statusFlow.statuses.inBuild, STATUS.IN_BUILD);
  assert.equal(record.statusFlow.transitions.claim, TRANSITION.CLAIM);
  assert.equal(record.statusFlow.transitions.requeue, TRANSITION.REQUEUE);
});