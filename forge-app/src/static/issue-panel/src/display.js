// Pure display helpers for the panel. Kept out of the components so they can be
// tested without React or the Forge bridge.

const PAD = (n) => String(n).padStart(2, '0');

// The countdown is computed server-side from the lease; this only formats it, so
// clock skew between the browser and Jira cannot make a stale lease look live.
export function formatLease(leaseState) {
  if (!leaseState || leaseState.state === 'none') return null;
  if (leaseState.state === 'stale') return { text: 'expired', tone: 'danger' };
  const remaining = Math.max(0, leaseState.remainingMs ?? 0);
  const minutes = Math.floor(remaining / 60_000);
  const seconds = Math.floor((remaining % 60_000) / 1000);
  return { text: `${PAD(minutes)}:${PAD(seconds)}`, tone: 'warn', suffix: 'left of 15m' };
}

export function prettyPr(url) {
  if (!url) return null;
  try {
    const u = new URL(url);
    const match = u.pathname.match(/pull-requests\/(\d+)/);
    if (match) return `pull request #${match[1]}`;
    return `${u.hostname}${u.pathname}`;
  } catch {
    return url;
  }
}

// Status role -> semantic tone for the status pill. The names themselves are
// configurable, but the meaning of a role is not: an active claim is a warning,
// a failure is danger, and so on. Every tone needs a `.fleet-pill--<tone>` rule
// in panel.css, which test/panel-styles.test.js enforces.
const ROLE_TONE = {
  backlog: 'neutral',
  triaged: 'information',
  ready: 'information',
  inBuild: 'warning',
  inReview: 'discovery',
  done: 'success',
  failed: 'danger',
};

const DEFAULT_STATUSES = {
  backlog: 'Backlog',
  triaged: 'Triaged',
  ready: 'Ready for Build',
  inBuild: 'In Build',
  inReview: 'In Review',
  done: 'Done',
  failed: 'Failed',
};

export function statusTone(status, statuses = DEFAULT_STATUSES) {
  for (const [role, name] of Object.entries(statuses || DEFAULT_STATUSES)) {
    if (name === status) return ROLE_TONE[role] || 'neutral';
  }
  return 'neutral';
}

export function shortStamp(iso) {
  if (!iso) return '';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '';
  return `${PAD(d.getHours())}:${PAD(d.getMinutes())}:${PAD(d.getSeconds())}  `;
}

export function oneLine(text) {
  return String(text || '')
    .split('\n')
    .filter(Boolean)
    .join(' · ');
}

// The backend decides which actions exist; the panel must not second-guess it,
// but it does need a single sentence when there is nothing to do.
export function actionHint(actions, readyStatus = 'Ready for Build') {
  if (actions.canDispatch && actions.canRequeue) return null;
  if (actions.canDispatch) return null;
  if (actions.canRequeue) return null;
  return `No fleet action available at this status. Workers claim only from “${readyStatus}”.`;
}
