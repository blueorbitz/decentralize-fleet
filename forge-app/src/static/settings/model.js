// The settings page's view model, kept out of the JSX.
//
// src/static/settings/index.jsx renders these; @forge/react refuses to load
// outside a Forge host, so anything worth asserting lives here instead. The
// components are then thin: they map this model to UI Kit components.
import { normalizeStatusFlow } from '../../config.js';

// The editable inputs, in the order the page renders them. `path` is the value
// path inside a record, so one form maps to the record shape the service saves.
export const CONNECTION_INPUTS = [
  { name: 'projectKey', label: 'Project key', hint: 'The Jira project the fleet builds from, e.g. FLT.' },
  { name: 'fields.worker', label: 'Fleet Worker field id', hint: 'customfield_XXXXX holding the claiming worker.' },
  { name: 'fields.lease', label: 'Fleet Lease field id', hint: 'customfield_XXXXX holding the last heartbeat.' },
  { name: 'fields.branch', label: 'Fleet Branch field id', hint: 'customfield_XXXXX holding the pushed branch.' },
  { name: 'fields.pr', label: 'Fleet PR field id', hint: 'customfield_XXXXX holding the pull request URL.' },
  { name: 'fields.retry', label: 'Fleet Retry field id', hint: 'customfield_XXXXX holding the retry budget used.' },
];

export const TIMING_INPUTS = [
  {
    name: 'worker.leaseRefreshMs',
    label: 'Lease refresh (ms)',
    hint: 'How often a worker renews its lease. Worker-only; the app does not read it.',
  },
  {
    name: 'timings.leaseStaleMs',
    label: 'Lease stale after (ms)',
    hint: 'When the reaper treats a claim as dead. The app and the worker both use it.',
  },
  {
    name: 'worker.retryBudget',
    label: 'Retry budget',
    hint: 'How many requeues a ticket gets before it moves to Failed. Worker-only.',
  },
];

// Jira workflow names, keyed by the role the fleet needs. These used to be a
// fixed protocol; now they are ordinary per-project settings. The matching
// transition names are what the worker resolves against the issue's available
// Jira transitions.
export const STATUS_INPUTS = [
  { name: 'statusFlow.statuses.backlog', label: 'Backlog status', hint: 'Initial backlog status on the board.' },
  { name: 'statusFlow.statuses.triaged', label: 'Triaged status', hint: 'A ticket ready to be dispatched to the fleet.' },
  { name: 'statusFlow.statuses.ready', label: 'Ready status', hint: 'The queue workers poll for claimable tickets.' },
  { name: 'statusFlow.statuses.inBuild', label: 'In Build status', hint: 'A worker has claimed the ticket and is building it.' },
  { name: 'statusFlow.statuses.inReview', label: 'In Review status', hint: 'The worker opened a PR; a human reviews it.' },
  { name: 'statusFlow.statuses.done', label: 'Done status', hint: 'The work is complete.' },
  { name: 'statusFlow.statuses.failed', label: 'Failed status', hint: 'The retry budget is spent; a human must decide.' },
];

export const TRANSITION_INPUTS = [
  { name: 'statusFlow.transitions.markReady', label: 'Mark Ready transition', hint: 'Triaged → Ready.' },
  { name: 'statusFlow.transitions.claim', label: 'Claim transition', hint: 'Ready → In Build. This is the atomic claim.' },
  { name: 'statusFlow.transitions.report', label: 'Report PR transition', hint: 'In Build → In Review.' },
  { name: 'statusFlow.transitions.requeue', label: 'Requeue transition', hint: 'In Build → Ready (also used to recover Failed).' },
  { name: 'statusFlow.transitions.reject', label: 'Reject transition', hint: 'In Build → Failed.' },
];

export const STATUS_FLOW_INPUTS = [...STATUS_INPUTS, ...TRANSITION_INPUTS];
// A concise alias for callers that render the whole flow as one section.
export const FLOW_INPUTS = STATUS_FLOW_INPUTS;

// UI Kit's `useForm` uses dot syntax for nested fields (`register('fields.worker')`
// submits `{ fields: { worker } }`), so the form values are the record shape with
// numbers kept as strings. `formValues` seeds `defaultValues`; `formToRecord`
// turns a submission back into what the service saves.
export function formValues(record) {
  const statusFlow = normalizeStatusFlow(record.statusFlow);
  return {
    projectKey: record.projectKey,
    fields: { ...record.fields },
    statusFlow: {
      statuses: { ...statusFlow.statuses },
      transitions: { ...statusFlow.transitions },
    },
    timings: { leaseStaleMs: record.timings.leaseStaleMs },
    worker: { leaseRefreshMs: record.worker.leaseRefreshMs, retryBudget: record.worker.retryBudget },
  };
}

// Apply a form's values back onto the record shape the service expects.
export function formToRecord(values, { record, projectKey }) {
  // The UI keeps dotted keys (statusFlow.statuses.ready) in state, while tests
  // and callers may pass the equivalent nested record. Read both shapes.
  const flowInput = values?.statusFlow || flatFlow(values) || record.statusFlow;
  return {
    projectKey: readPath(values, 'projectKey') ?? record.projectKey ?? projectKey,
    fields: {
      worker: readPath(values, 'fields.worker'),
      lease: readPath(values, 'fields.lease'),
      branch: readPath(values, 'fields.branch'),
      pr: readPath(values, 'fields.pr'),
      retry: readPath(values, 'fields.retry'),
    },
    // An old caller may submit a record from before status flow was editable.
    // Preserve that shape; a current form always includes the flow.
    ...(flowInput ? { statusFlow: normalizeStatusFlow(flowInput) } : {}),
    timings: {
      leaseStaleMs: numberOr(readPath(values, 'timings.leaseStaleMs'), record.timings.leaseStaleMs),
    },
    worker: {
      leaseRefreshMs: numberOr(readPath(values, 'worker.leaseRefreshMs'), record.worker.leaseRefreshMs),
      retryBudget: numberOr(readPath(values, 'worker.retryBudget'), record.worker.retryBudget),
    },
  };
}

// Rebuild a nested flow from the form's flat `statusFlow.statuses.*` and
// `statusFlow.transitions.*` keys. Return null when the caller did not submit
// a flow at all, so an old record keeps its previous shape.
function flatFlow(values) {
  if (!values) return null;
  const present = STATUS_FLOW_INPUTS.some((input) => readPath(values, input.name) !== undefined);
  if (!present) return null;
  const statuses = {};
  const transitions = {};
  for (const input of STATUS_INPUTS) {
    statuses[input.name.split('.').pop()] = readPath(values, input.name);
  }
  for (const input of TRANSITION_INPUTS) {
    transitions[input.name.split('.').pop()] = readPath(values, input.name);
  }
  return { statuses, transitions };
}

function readPath(values, path) {
  if (!values) return undefined;
  if (values[path] !== undefined) return values[path];
  return path.split('.').reduce((acc, key) => acc?.[key], values);
}

/**
 * Everything the page derives from one fleet.settings.get response.
 *
 * @returns {{
 *   project: { id: string, key: string|null },
 *   canEdit: boolean,
 *   configured: boolean,
 *   provenance: 'record'|'env',
 *   showConfigureCta: boolean,
 *   updatedAt: string|null,
 *   values: object,
 *   envBlock: string|null,
 *   notice: string|null,
 *   tokens: Array<{ id: string, name: string, createdAt: string|null }>,
 * }}
 */
export function buildPageState(payload) {
  const record = payload?.record;
  if (!record) throw new Error('the settings page needs a record');

  const canEdit = Boolean(payload.canEdit);
  const configured = Boolean(payload.configured);

  return {
    project: payload.project,
    canEdit,
    configured,
    provenance: payload.provenance || 'env',
    // Zero configured -> the page leads with a CTA rather than an empty form.
    showConfigureCta: !configured,
    updatedAt: record.updatedAt || null,
    values: formValues(record),
    // The worker block is a copy-paste artefact; a non-admin sees read-only
    // content, so it is rendered but not offered as an action.
    envBlock: payload.workerEnv || null,
    notice: canEdit
      ? null
      : 'You can view these settings, but only a project administrator can change them.',
    tokens: record.tokens || [],
  };
}

// The validation payload from fleet.settings.validate, flattened for display.
export function validationView(result) {
  const checks = result?.checks || [];
  return {
    ok: Boolean(result?.ok),
    failing: checks.filter((c) => !c.ok).map((c) => c.id),
    lines: result?.lines || [],
  };
}

// `updatedAt` as something an operator reads, or null so the caller can hide it.
export function formatTimestamp(iso) {
  if (!iso) return null;
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return null;
  return date.toISOString().replace('T', ' ').replace(/\..*$/, ' UTC');
}

function numberOr(value, fallback) {
  const n = Number.parseInt(value, 10);
  return Number.isFinite(n) ? n : fallback;
}
