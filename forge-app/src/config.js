// Fleet constants, the default status flow and Jira field ids for the Forge app.
//
// The defaults deliberately mirror fleet-worker/src/config.js: the worker and the
// app must agree on the status names, the transition names and the custom fields,
// because every fleet state change is a Jira write made by whichever process
// gets there first. test/contract.test.js fails if the two defaults drift apart.
// A project can override the flow in settings; the defaults are what an
// unconfigured project and an old settings record use.

export const CONSTANTS = {
  LEASE_REFRESH_MS: 5 * 60_000,
  LEASE_STALE_MS: 15 * 60_000,
  RUN_TIMEOUT_MS: 2 * 60 * 60_000,
  RETRY_BUDGET: 1,
  COMMENT_TAIL: 8,
};

// The two knobs the app does not consume. They are stored centrally so the
// settings page can emit them into the worker's .env, and nothing else.
export const WORKER_DEFAULTS = {
  leaseRefreshMs: CONSTANTS.LEASE_REFRESH_MS,
  retryBudget: CONSTANTS.RETRY_BUDGET,
};

// A status flow names the Jira statuses and transitions that implement the
// fleet protocol. The keys are semantic roles; the values are whatever the
// project's workflow calls them. Keeping roles separate from names is what lets
// a team say "Development" instead of "In Build" without touching code.
export const DEFAULT_STATUS_FLOW = {
  statuses: {
    backlog: 'Backlog',
    triaged: 'Triaged',
    ready: 'Ready for Build',
    inBuild: 'In Build',
    inReview: 'In Review',
    done: 'Done',
    failed: 'Failed',
  },
  transitions: {
    markReady: 'Mark Ready',
    claim: 'Claim',
    report: 'Report PR',
    requeue: 'Requeue',
    reject: 'Reject',
  },
};

// Backwards-compatible views of the default flow. Runtime code should use the
// configured flow passed to it; these remain for defaults and contract tests.
export const STATUS = {
  BACKLOG: DEFAULT_STATUS_FLOW.statuses.backlog,
  TRIAGED: DEFAULT_STATUS_FLOW.statuses.triaged,
  READY: DEFAULT_STATUS_FLOW.statuses.ready,
  IN_BUILD: DEFAULT_STATUS_FLOW.statuses.inBuild,
  IN_REVIEW: DEFAULT_STATUS_FLOW.statuses.inReview,
  DONE: DEFAULT_STATUS_FLOW.statuses.done,
  FAILED: DEFAULT_STATUS_FLOW.statuses.failed,
};

export const TRANSITION = {
  MARK_READY: DEFAULT_STATUS_FLOW.transitions.markReady,
  CLAIM: DEFAULT_STATUS_FLOW.transitions.claim,
  REPORT: DEFAULT_STATUS_FLOW.transitions.report,
  REQUEUE: DEFAULT_STATUS_FLOW.transitions.requeue,
  REJECT: DEFAULT_STATUS_FLOW.transitions.reject,
};

export const STATUS_KEYS = Object.keys(DEFAULT_STATUS_FLOW.statuses);
export const TRANSITION_KEYS = Object.keys(DEFAULT_STATUS_FLOW.transitions);

// Accept both the record's lower-camel role keys and the legacy upper-case
// constant keys. Partial flows are normal: an old KVS record only has the
// defaults to fill in, and a custom one may configure just the roles it uses.
export function normalizeStatusFlow(raw = {}) {
  const statuses = raw?.statuses || raw?.status || {};
  const transitions = raw?.transitions || {};
  return {
    statuses: {
      backlog: text(statuses.backlog ?? statuses.BACKLOG, DEFAULT_STATUS_FLOW.statuses.backlog),
      triaged: text(statuses.triaged ?? statuses.TRIAGED, DEFAULT_STATUS_FLOW.statuses.triaged),
      ready: text(statuses.ready ?? statuses.READY ?? statuses.readyForBuild, DEFAULT_STATUS_FLOW.statuses.ready),
      inBuild: text(statuses.inBuild ?? statuses.IN_BUILD ?? statuses.in_build, DEFAULT_STATUS_FLOW.statuses.inBuild),
      inReview: text(statuses.inReview ?? statuses.IN_REVIEW ?? statuses.in_review, DEFAULT_STATUS_FLOW.statuses.inReview),
      done: text(statuses.done ?? statuses.DONE, DEFAULT_STATUS_FLOW.statuses.done),
      failed: text(statuses.failed ?? statuses.FAILED, DEFAULT_STATUS_FLOW.statuses.failed),
    },
    transitions: {
      markReady: text(transitions.markReady ?? transitions.MARK_READY ?? transitions.mark_ready, DEFAULT_STATUS_FLOW.transitions.markReady),
      claim: text(transitions.claim ?? transitions.CLAIM, DEFAULT_STATUS_FLOW.transitions.claim),
      report: text(transitions.report ?? transitions.REPORT, DEFAULT_STATUS_FLOW.transitions.report),
      requeue: text(transitions.requeue ?? transitions.REQUEUE, DEFAULT_STATUS_FLOW.transitions.requeue),
      reject: text(transitions.reject ?? transitions.REJECT, DEFAULT_STATUS_FLOW.transitions.reject),
    },
  };
}

export function statusFlowFromEnv(env = process.env) {
  return normalizeStatusFlow({
    statuses: {
      backlog: env.FLEET_STATUS_BACKLOG,
      triaged: env.FLEET_STATUS_TRIAGED,
      ready: env.FLEET_STATUS_READY,
      inBuild: env.FLEET_STATUS_IN_BUILD,
      inReview: env.FLEET_STATUS_IN_REVIEW,
      done: env.FLEET_STATUS_DONE,
      failed: env.FLEET_STATUS_FAILED,
    },
    transitions: {
      markReady: env.FLEET_TRANSITION_MARK_READY,
      claim: env.FLEET_TRANSITION_CLAIM,
      report: env.FLEET_TRANSITION_REPORT,
      requeue: env.FLEET_TRANSITION_REQUEUE,
      reject: env.FLEET_TRANSITION_REJECT,
    },
  });
}

// Resolve a status flow from the effective-config shapes callers may hold.
export function statusFlowFor(cfg = {}) {
  return normalizeStatusFlow(
    cfg.statusFlow ||
      cfg.jira?.statusFlow || {
        statuses: cfg.jira?.statuses,
        transitions: cfg.jira?.transitions,
      },
  );
}

function text(value, fallback) {
  if (value === undefined || value === null) return fallback;
  const str = String(value).trim();
  return str || fallback;
}

// On a real Jira tenant these are customfield_XXXXX ids, not display names.
// scripts/provision.mjs prints the ids; the settings page is where an
// installation admin enters them.
export const DEFAULT_FIELDS = {
  worker: 'Fleet Worker',
  lease: 'Fleet Lease',
  branch: 'Fleet Branch',
  pr: 'Fleet PR',
  retry: 'Fleet Retry',
};

export const READY_LABEL = 'fleet-ready';

export const DEFAULT_PROJECT = 'FLT';

// The configuration an installation can supply, in one place. This is the
// "env" tier of the resolution order: KVS record -> env vars -> code defaults.
export function envConfig(env = process.env) {
  const statusFlow = statusFlowFromEnv(env);
  return {
    statusFlow,
    jira: {
      project: env.FLEET_PROJECT || DEFAULT_PROJECT,
      fields: {
        worker: env.FLEET_FIELD_WORKER || DEFAULT_FIELDS.worker,
        lease: env.FLEET_FIELD_LEASE || DEFAULT_FIELDS.lease,
        branch: env.FLEET_FIELD_BRANCH || DEFAULT_FIELDS.branch,
        pr: env.FLEET_FIELD_PR || DEFAULT_FIELDS.pr,
        retry: env.FLEET_FIELD_RETRY || DEFAULT_FIELDS.retry,
      },
      // Convenience aliases for callers that keep Jira-specific config together.
      statusFlow,
      statuses: statusFlow.statuses,
      transitions: statusFlow.transitions,
    },
    timings: {
      leaseStaleMs: intOr(env.FLEET_LEASE_STALE_MS, CONSTANTS.LEASE_STALE_MS),
    },
    worker: {
      leaseRefreshMs: intOr(env.FLEET_LEASE_REFRESH_MS, WORKER_DEFAULTS.leaseRefreshMs),
      retryBudget: intOr(env.FLEET_RETRY_BUDGET, WORKER_DEFAULTS.retryBudget),
    },
    mcp: {
      defaultWorker: env.FLEET_MCP_WORKER || 'mcp-client',
    },
  };
}

// Backwards-compatible entry point: every caller that only needs the effective
// app configuration keeps working. The settings-aware callers use
// loadEffectiveConfig in src/settings/service.js instead.
export function loadConfig(env = process.env) {
  const cfg = envConfig(env);
  return { ...cfg, mcp: { ...cfg.mcp, token: env.FLEET_MCP_TOKEN || '' } };
}

function intOr(value, fallback) {
  const n = Number.parseInt(value, 10);
  return Number.isFinite(n) ? n : fallback;
}

export function jqlFor(status, project) {
  return `project = ${project} AND status = "${jqlText(status)}" ORDER BY priority DESC, created ASC`;
}

export function jqlText(value) {
  return String(value).replace(/\\/g, '\\\\').replace(/"/g, '\\"');
}
