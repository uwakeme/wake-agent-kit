/**
 * Hot-reloadable shape adapters for @local/workspace-pet.
 *
 * Every function takes one raw Host value and returns a normalized partial
 * record, or null. Keep this file pure (no side effects, no imports):
 * index.js re-imports it whenever its mtime changes.
 *
 * Shapes confirmed against the live Host (debug.json "discoveries"):
 *  - workspaceRegistry.list(): { id, record: { path, title, sessionIds[] }, ... }
 *  - agents.list():            { id: <sessionId>, phase: { kind: 'running' | ... }, ... }
 *  - sessionQuery.readTitleSnapshots(): { sessionId, status, value: { title: <obj|str> } }
 *  - workspaceController.follow frames: { type: 'baseline', value: { items: [...] } }
 */

const S = (v) => {
  if (typeof v === 'string') return v;
  if (v == null) return '';
  try { return String(v); } catch { return ''; }
};
const N = (v) => (typeof v === 'number' && isFinite(v) ? v : 0);

const RUNNING = new Set(['running', 'working', 'busy', 'streaming', 'active', 'in_progress', 'started']);
const ERROR = new Set(['error', 'errored', 'failed', 'failure', 'crashed']);
const WAITING = new Set(['waiting', 'waiting_user', 'needs_input', 'attention', 'blocked', 'awaiting']);

export function normStatus(v) {
  const s = S(v).toLowerCase();
  if (RUNNING.has(s)) return 'running';
  if (ERROR.has(s)) return 'error';
  if (WAITING.has(s)) return 'waiting';
  return 'idle';
}

const shortPath = (p) => {
  const s = S(p);
  const i = Math.max(s.lastIndexOf('/'), s.lastIndexOf('\\'));
  return i >= 0 ? s.slice(i + 1) : s;
};

/** Titles may arrive as plain strings or as projection snapshot objects. */
const deepTitle = (v, depth = 0) => {
  if (typeof v === 'string') return v;
  if (!v || typeof v !== 'object' || depth > 3) return '';
  for (const k of ['value', 'title', 'text', 'current', 'name']) {
    if (typeof v[k] === 'string' && v[k]) return v[k];
  }
  for (const k of ['value', 'title', 'snapshot']) {
    const r = deepTitle(v[k], depth + 1);
    if (r) return r;
  }
  return '';
};

/** Raw workspaceRegistry.list() element -> { id, title, path, sessionIds }. */
export function fromWorkspace(w) {
  if (!w || typeof w !== 'object') return null;
  const rec = (w.record && typeof w.record === 'object') ? w.record : w;
  const id = S(w.id != null ? w.id : rec.id != null ? rec.id : rec.workspaceId);
  if (!id) return null;
  const pathValue = S(rec.path != null ? rec.path : rec.directory != null ? rec.directory : w.path);
  const title = deepTitle(rec.title != null ? rec.title : rec.name != null ? rec.name : w.title) || shortPath(pathValue);
  let sessionIds = [];
  for (const k of ['sessionIds', 'sessions', 'items']) {
    const arr = rec[k] != null ? rec[k] : w[k];
    if (Array.isArray(arr)) {
      sessionIds = arr
        .map((x) => (typeof x === 'string' ? x : S(x && (x.id != null ? x.id : x.sessionId))))
        .filter(Boolean);
      break;
    }
  }
  return { id, title, path: pathValue, sessionIds };
}

/** Raw api-session/added SessionSummary -> { id, title?, workspaceId?, status? }. */
export function fromSummary(sum) {
  if (!sum || typeof sum !== 'object') return null;
  const id = S(sum.id != null ? sum.id : sum.sessionId);
  if (!id) return null;
  const out = { id };
  const title = deepTitle(sum.title != null ? sum.title : sum.name);
  if (title) out.title = title;
  const wid = S(sum.workspaceId != null ? sum.workspaceId : sum.workspace && typeof sum.workspace === 'object' ? sum.workspace.id : sum.workspace);
  if (wid) out.workspaceId = wid;
  if (typeof sum.running === 'boolean') out.status = sum.running ? 'running' : 'idle';
  else if (sum.status != null) out.status = normStatus(sum.status);
  const ua = N(sum.updatedAt != null ? sum.updatedAt : sum.activityAt);
  if (ua) out.updatedAt = ua;
  return out;
}

/** Raw agents.list() element (live Agent) -> { id, status? }. */
export function fromAgent(a) {
  try {
    if (!a || typeof a !== 'object') return null;
    let id = S(a.id != null ? a.id : a.sessionId);
    if (!id && a.session && typeof a.session === 'object') id = S(a.session.id);
    if (!id) return null;
    const out = { id };
    const kind = a.phase && typeof a.phase === 'object' ? S(a.phase.kind) : '';
    if (kind) out.status = normStatus(kind);
    else if (typeof a.status === 'string') out.status = normStatus(a.status);
    return out;
  } catch { return null; }
}

/** Raw sessionQuery.readTitleSnapshots element -> { id, title }. */
export function fromTitleSnap(t) {
  try {
    if (!t || typeof t !== 'object') return null;
    const id = S(t.sessionId != null ? t.sessionId : t.id);
    if (!id) return null;
    const raw = t.title != null ? t.title : t.value && t.value.title != null ? t.value.title : t.snapshot ? t.snapshot.title : undefined;
    const title = deepTitle(raw);
    if (!title) return null;
    return { id, title };
  } catch { return null; }
}

const isPlain = (o) => o && typeof o === 'object' && !Array.isArray(o);

const sessionLike = (o) =>
  isPlain(o) &&
  (S(o.sessionId != null ? o.sessionId : o.id) !== '') &&
  (o.title !== undefined || o.status !== undefined || o.running !== undefined) &&
  !Array.isArray(o.sessions);

const workspaceLike = (o) =>
  isPlain(o) &&
  S(o.workspaceId != null ? o.workspaceId : o.id) !== '' &&
  (Array.isArray(o.sessions) || Array.isArray(o.sessionIds) || o.title !== undefined || o.path !== undefined);

/**
 * Raw workspaceController.follow frame -> { workspaces, sessions }.
 * Generic bounded walk: baseline frames are { type, value: { items: [...] } }.
 */
export function scanFrame(frame) {
  const workspaces = [];
  const sessions = [];
  let budget = 4000;

  const takeSession = (o) => {
    const id = S(o.sessionId != null ? o.sessionId : o.id);
    if (!id) return;
    const s = { id };
    const title = deepTitle(o.title != null ? o.title : o.name);
    if (title) s.title = title;
    if (typeof o.running === 'boolean') s.status = o.running ? 'running' : 'idle';
    else if (o.status != null) s.status = normStatus(o.status);
    const wid = S(o.workspaceId != null ? o.workspaceId : isPlain(o.workspace) ? o.workspace.id : o.workspace);
    if (wid) s.workspaceId = wid;
    const ua = N(o.updatedAt != null ? o.updatedAt : o.activityAt);
    if (ua) s.updatedAt = ua;
    sessions.push(s);
  };

  const takeWorkspace = (o) => {
    const id = S(o.workspaceId != null ? o.workspaceId : o.id);
    if (!id) return;
    const w = { id };
    const title = deepTitle(o.title != null ? o.title : o.name);
    if (title) w.title = title;
    const p = S(o.path != null ? o.path : o.directory != null ? o.directory : o.root);
    if (p) w.path = p;
    const arr = Array.isArray(o.sessions) ? o.sessions : Array.isArray(o.sessionIds) ? o.sessionIds : null;
    if (arr) {
      w.sessionIds = [];
      for (const x of arr) {
        if (typeof x === 'string') w.sessionIds.push(x);
        else if (sessionLike(x)) { takeSession(x); w.sessionIds.push(S(x.sessionId != null ? x.sessionId : x.id)); }
      }
    }
    workspaces.push(w);
  };

  const walk = (v, depth) => {
    if (budget-- <= 0 || depth > 10 || v == null) return;
    if (Array.isArray(v)) { for (const x of v) walk(x, depth + 1); return; }
    if (typeof v !== 'object') return;
    if (workspaceLike(v) && (Array.isArray(v.sessions) || Array.isArray(v.sessionIds) || v.title !== undefined || v.path !== undefined)) {
      takeWorkspace(v);
      return;
    }
    if (sessionLike(v)) { takeSession(v); return; }
    for (const k of Object.keys(v)) {
      try { walk(v[k], depth + 1); } catch { /* ignore */ }
    }
  };

  try { walk(frame, 0); } catch { /* ignore */ }

  const wSeen = new Set();
  const ws = [];
  for (const w of workspaces) { if (w.id && !wSeen.has(w.id)) { wSeen.add(w.id); ws.push(w); } }
  const sSeen = new Set();
  const ss = [];
  for (const s of sessions) { if (s.id && !sSeen.has(s.id)) { sSeen.add(s.id); ss.push(s); } }
  return { workspaces: ws, sessions: ss };
}
