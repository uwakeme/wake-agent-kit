/**
 * Host half of @local/workspace-pet.
 *
 * Aggregates workspace/session working status from Host events and services and
 * publishes it through a small file bridge for the OS-level desktop pet process
 * (pet.ps1, a hidden PowerShell/WPF window):
 *
 *   <tmp>/dsh-workspace-pet/state.json          host -> pet : snapshot / heartbeat / bye
 *   <tmp>/dsh-workspace-pet/pet-alive.json      pet -> host : liveness heartbeat (watchdog)
 *   <tmp>/dsh-workspace-pet/debug.json          host self-diagnostics (development aid)
 *   <tmp>/dsh-workspace-pet/pet-exit-requested  pet -> host : user asked the pet to quit
 *
 * The pet process is spawned through wscript.exe + run-hidden.vbs so that no
 * console window flashes; the bridge is therefore file-based, not stdio.
 *
 * Shape-dependent normalization lives in extract.js next to this file; it is
 * re-imported whenever its mtime changes, so field mappings can be refined
 * after installation without reinstalling the bundle.
 */
import { fileURLToPath, pathToFileURL } from 'node:url';
import path from 'node:path';
import fs from 'node:fs';
import os from 'node:os';
import process from 'node:process';

export const inject = ['subprocess', 'workspaceRegistry', 'workspaceController', 'agents', 'sessionQuery'];

const HERE = path.dirname(fileURLToPath(import.meta.url));
const STATE_DIR = path.join(os.tmpdir(), 'dsh-workspace-pet');
const STATE_FILE = path.join(STATE_DIR, 'state.json');
const DEBUG_FILE = path.join(STATE_DIR, 'debug.json');
const ALIVE_FILE = path.join(STATE_DIR, 'pet-alive.json');
const EXIT_REQUEST = path.join(STATE_DIR, 'pet-exit-requested');
const EXTRACT_FILE = path.join(HERE, 'extract.js');
const SPAWN_CONFIG_FILE = path.join(HERE, 'spawn-spec.json');
const PET_SCRIPT = path.join(HERE, 'pet.ps1');
const HIDDEN_LAUNCHER = path.join(HERE, 'run-hidden.vbs');

const SYSTEM_ROOT = process.env.SystemRoot || 'C:\\Windows';
const WSCRIPT_EXE = path.join(SYSTEM_ROOT, 'System32', 'wscript.exe');
const POWERSHELL_EXE = path.join(SYSTEM_ROOT, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');

const str = (v) => {
  if (typeof v === 'string') return v;
  if (v == null) return '';
  try { return String(v); } catch { return ''; }
};
const num = (v) => (typeof v === 'number' && isFinite(v) ? v : 0);

/** Cycle-safe shallow dump for debug discovery of unknown API shapes. */
function probe(value, depth = 0) {
  try {
    if (value == null) return value === undefined ? 'undefined' : null;
    const t = typeof value;
    if (t === 'string') return value.length > 160 ? value.slice(0, 160) + '…' : value;
    if (t === 'function') return 'fn';
    if (t !== 'object') return value;
    if (depth >= 2) return '[' + t + ']';
    if (Array.isArray(value)) {
      return { '#array': value.length, first: value.length ? probe(value[0], depth + 1) : undefined };
    }
    const out = {};
    for (const k of Object.keys(value).slice(0, 40)) {
      try { out[k] = probe(value[k], depth + 1); } catch { out[k] = '[throws]'; }
    }
    const proto = Object.getPrototypeOf(value);
    if (proto && proto !== Object.prototype) {
      try {
        out['#methods'] = Object.getOwnPropertyNames(proto)
          .filter((n) => n !== 'constructor' && typeof value[n] === 'function')
          .slice(0, 40);
      } catch { /* ignore */ }
    }
    return out;
  } catch {
    return '[unprobeable]';
  }
}

export function apply(ctx, config) {
  ctx.effect(() => setup(ctx, config || {}));
}

function setup(ctx, config) {
  fs.mkdirSync(STATE_DIR, { recursive: true });
  try { fs.rmSync(EXIT_REQUEST, { force: true }); } catch { /* ignore */ }

  // ------------------------------------------------------------------ debug
  const D = {
    startedAt: Date.now(),
    hostPid: process.pid,
    stateDir: STATE_DIR,
    services: {},
    eventCounts: {},
    discoveries: {},
    spawn: { attempts: [], note: '' },
    extract: { mtime: 0, loadError: null },
    errors: [],
    snapshotSummary: null,
  };
  let debugDirty = true;
  let lastDebugWrite = 0;
  const touchDebug = () => { debugDirty = true; };
  const writeDebug = () => {
    try {
      const tmp = DEBUG_FILE + '.tmp';
      fs.writeFileSync(tmp, JSON.stringify(D, null, 1));
      fs.renameSync(tmp, DEBUG_FILE);
    } catch { /* ignore */ }
    debugDirty = false;
    lastDebugWrite = Date.now();
  };
  const err = (where, e) => {
    D.errors.push({ where, message: str(e && e.message ? e.message : e).slice(0, 400), at: Date.now() });
    if (D.errors.length > 30) D.errors.splice(0, D.errors.length - 30);
    touchDebug();
  };
  const discover = (key, value) => {
    if (D.discoveries[key] === undefined) {
      D.discoveries[key] = probe(value);
      touchDebug();
    }
  };

  // --------------------------------------------------------------- services
  const svc = (name) => {
    let v;
    try { if (typeof ctx.get === 'function') v = ctx.get(name); } catch { /* ignore */ }
    if (v === undefined) { try { v = ctx[name]; } catch { /* ignore */ } }
    D.services[name] = v ? typeof v : 'missing';
    touchDebug();
    return v;
  };
  const subprocess = svc('subprocess');
  const workspaceRegistry = svc('workspaceRegistry');
  const workspaceController = svc('workspaceController');
  const agents = svc('agents');
  const sessionQuery = svc('sessionQuery');

  // ----------------------------------------------------------- extract (hot)
  let ext = null;
  let extMtime = -1;
  const loadExtract = async () => {
    try {
      const st = fs.statSync(EXTRACT_FILE);
      if (ext && st.mtimeMs === extMtime) return;
      ext = await import(pathToFileURL(EXTRACT_FILE).href + '?v=' + Date.now());
      extMtime = st.mtimeMs;
      D.extract = { mtime: st.mtimeMs, loadError: null };
      touchDebug();
    } catch (e) {
      D.extract.loadError = str(e && e.message ? e.message : e).slice(0, 400);
      touchDebug();
    }
  };
  const extCall = (name, arg) => {
    if (!ext || typeof ext[name] !== 'function') return null;
    try { return ext[name](arg); } catch (e) { err('extract.' + name, e); return null; }
  };

  // ------------------------------------------------------------------ state
  const workspaces = new Map();   // id -> { id, title, path }
  const wsSessions = new Map();   // workspaceId -> Set<sessionId>
  const sessions = new Map();     // sessionId -> { id, title, workspaceId, status, detail, updatedAt }
  let dirty = true;
  const markDirty = () => { dirty = true; };

  const upsertSession = (patch) => {
    const id = patch && str(patch.id);
    if (!id) return;
    const cur = sessions.get(id) || { id, title: '', status: 'idle', updatedAt: Date.now() };
    const next = { ...cur, ...patch, id };
    // sanitize titles polluted by an earlier adapter bug so seeding can repair them
    if (next.title === '[object Object]') next.title = '';
    const curTitle = cur.title === '[object Object]' ? '' : cur.title;
    if (!next.title) next.title = curTitle || '';
    if (!next.workspaceId) next.workspaceId = cur.workspaceId || '';
    if (patch.status && patch.status !== cur.status) next.updatedAt = Date.now();
    else if (!next.updatedAt) next.updatedAt = Date.now();
    sessions.set(id, next);
    markDirty();
  };
  const upsertWorkspace = (w) => {
    const id = w && str(w.id);
    if (!id) return;
    const cur = workspaces.get(id) || {};
    workspaces.set(id, {
      id,
      title: (w.title && str(w.title)) || cur.title || (w.path && str(w.path)) || id,
      path: (w.path && str(w.path)) || cur.path || '',
    });
    markDirty();
  };
  const assign = (wid, sid) => {
    if (!wid || !sid) return;
    let set = wsSessions.get(wid);
    if (!set) { set = new Set(); wsSessions.set(wid, set); }
    set.add(sid);
    const s = sessions.get(sid);
    if (s) { if (!s.workspaceId) { s.workspaceId = wid; markDirty(); } }
    else { sessions.set(sid, { id: sid, title: '', workspaceId: wid, status: 'idle', updatedAt: Date.now() }); markDirty(); }
  };

  // ----------------------------------------------------------------- events
  const disposers = [];
  const on = (name, handler) => {
    try {
      const off = ctx.on(name, (...args) => {
        D.eventCounts[name] = (D.eventCounts[name] || 0) + 1;
        try { handler(...args); } catch (e) { err('event:' + name, e); }
      });
      if (typeof off === 'function') disposers.push(off);
    } catch (e) { err('listen:' + name, e); }
  };
  on('api-session/added', (summary) => {
    discover('firstSummary', summary);
    const n = extCall('fromSummary', summary);
    if (n && n.id) { upsertSession(n); if (n.workspaceId) assign(n.workspaceId, n.id); }
  });
  on('api-session/status', (sessionId, running) => {
    upsertSession({ id: str(sessionId), status: running ? 'running' : 'idle' });
  });
  on('api-session/error', (sessionId, message) => {
    upsertSession({ id: str(sessionId), status: 'error', detail: str(message).slice(0, 140) });
  });
  on('api-session/activity', (sessionId, updatedAt) => {
    const id = str(sessionId);
    const cur = sessions.get(id);
    if (cur) { cur.updatedAt = num(updatedAt) || Date.now(); markDirty(); }
  });
  on('api-session/removed', (sessionId) => {
    const id = str(sessionId);
    sessions.delete(id);
    for (const set of wsSessions.values()) set.delete(id);
    markDirty();
  });

  // ------------------------------------------------- workspace follow stream
  let followAbort = null;
  const applyFrame = (frame) => {
    const r = extCall('scanFrame', frame);
    if (!r) return;
    for (const w of r.workspaces || []) upsertWorkspace(w);
    for (const s of r.sessions || []) { upsertSession(s); if (s.workspaceId) assign(s.workspaceId, s.id); }
    for (const w of r.workspaces || []) {
      for (const sid of w.sessionIds || []) { assign(w.id, sid); upsertSession({ id: sid, workspaceId: w.id }); }
    }
  };
  const startFollow = () => {
    if (!workspaceController || typeof workspaceController.follow !== 'function') return;
    try {
      followAbort = new AbortController();
      const it = workspaceController.follow(followAbort.signal);
      (async () => {
        for await (const frame of it) {
          discover('firstFrame', frame);
          applyFrame(frame);
        }
      })().catch((e) => { if (!followAbort || !followAbort.signal.aborted) err('follow', e); });
    } catch (e) { err('follow-start', e); }
  };

  // ------------------------------------------------------------ seeding
  const reseed = () => {
    try {
      if (workspaceRegistry && typeof workspaceRegistry.list === 'function') {
        const list = workspaceRegistry.list() || [];
        if (list.length) discover('firstWorkspace', list[0]);
        for (const raw of list) {
          const w = extCall('fromWorkspace', raw);
          if (!w || !w.id) continue;
          upsertWorkspace(w);
          for (const sid of w.sessionIds || []) { assign(w.id, sid); upsertSession({ id: sid, workspaceId: w.id }); }
        }
      }
    } catch (e) { err('reseed.workspaces', e); }
    try {
      if (agents && typeof agents.list === 'function') {
        const list = agents.list() || [];
        if (list.length) discover('firstAgent', list[0]);
        for (const a of list) {
          const n = extCall('fromAgent', a);
          if (n && n.id) upsertSession(n);
        }
      }
    } catch (e) { err('reseed.agents', e); }
  };
  const seedTitles = async () => {
    try {
      if (!sessionQuery || typeof sessionQuery.readTitleSnapshots !== 'function') return;
      const ids = [];
      for (const s of sessions.values()) { if (!s.title || s.title === '[object Object]') ids.push(s.id); if (ids.length >= 60) break; }
      if (!ids.length) return;
      const snaps = await sessionQuery.readTitleSnapshots(ids);
      if (Array.isArray(snaps) && snaps.length) discover('firstTitleSnap', snaps[0]);
      for (const t of snaps || []) {
        const n = extCall('fromTitleSnap', t);
        if (n && n.id) upsertSession(n);
      }
    } catch (e) { err('seedTitles', e); }
  };

  // --------------------------------------------------------------- snapshot
  const outSession = (s) => ({
    id: s.id,
    title: (s.title || '').slice(0, 120),
    status: s.status || 'idle',
    detail: (s.detail || '').slice(0, 140),
    updatedAt: num(s.updatedAt),
  });
  const buildSnapshot = () => {
    const wsOut = [];
    const seen = new Set();
    for (const [wid, w] of workspaces) {
      seen.add(wid);
      const list = [];
      const pushed = new Set();
      for (const s of sessions.values()) {
        if (s.workspaceId === wid) { list.push(outSession(s)); pushed.add(s.id); }
      }
      for (const sid of wsSessions.get(wid) || []) {
        if (!pushed.has(sid)) list.push(outSession(sessions.get(sid) || { id: sid, status: 'idle' }));
      }
      wsOut.push({ id: wid, title: w.title || wid, path: w.path || '', sessions: list });
    }
    const orphans = [];
    for (const s of sessions.values()) {
      if (!s.workspaceId) orphans.push(outSession(s));
      else if (!seen.has(s.workspaceId)) orphans.push(outSession({ ...s, title: s.title || '[' + s.workspaceId + ']' }));
    }
    if (orphans.length) wsOut.push({ id: '__unassigned', title: '', path: '', sessions: orphans });
    const summary = { busy: 0, idle: 0, error: 0, waiting: 0, workspaces: workspaces.size, sessions: sessions.size };
    for (const s of sessions.values()) {
      if (s.status === 'running') summary.busy++;
      else if (s.status === 'error') summary.error++;
      else if (s.status === 'waiting') summary.waiting++;
      else summary.idle++;
    }
    return { v: 1, type: 'state', ts: Date.now(), hostPid: process.pid, summary, workspaces: wsOut };
  };
  const writeState = (obj) => {
    const tmp = STATE_FILE + '.tmp';
    fs.writeFileSync(tmp, JSON.stringify(obj));
    fs.renameSync(tmp, STATE_FILE);
  };

  let lastStateWrite = 0;
  const flush = () => {
    const now = Date.now();
    if (dirty || now - lastStateWrite > 3000) {
      try {
        const snap = buildSnapshot();
        writeState(snap);
        D.snapshotSummary = snap.summary;
        dirty = false;
        lastStateWrite = now;
      } catch (e) { err('writeState', e); }
    }
    if (debugDirty && now - lastDebugWrite > 800) writeDebug();
  };

  // ------------------------------------------------------------- pet launch
  let disposed = false;
  let pet = null;
  let lastLaunchAt = 0;
  let failStreak = 0;

  const readSpawnConfig = () => {
    try { return JSON.parse(fs.readFileSync(SPAWN_CONFIG_FILE, 'utf8')) || {}; } catch { return {}; }
  };
  const petAlive = () => {
    try {
      const st = fs.statSync(ALIVE_FILE);
      return Date.now() - st.mtimeMs < 20000;
    } catch { return false; }
  };
  // SubprocessSpawnSpec (dsh-subprocess-local): { argv: [program, ...args],
  // graceMs, stdio: { stdin, stdout, stderr } per-stream modes, cwd?, signal? }
  const shapeFactories = [
    (exe, args, x) => ({ argv: [exe, ...args], ...x }),
    (exe, args, x) => ({ argv: [exe, ...args], cwd: HERE, ...x }),
  ];
  const launchPet = (reason) => {
    if (disposed) return;
    const cfg = readSpawnConfig();
    if (cfg.enabled === false || config.enabled === false) { D.spawn.note = 'disabled by config'; touchDebug(); return; }
    if (fs.existsSync(EXIT_REQUEST)) { D.spawn.note = 'user exit requested (' + EXIT_REQUEST + ')'; touchDebug(); return; }
    if (!subprocess || typeof subprocess.spawn !== 'function') { D.spawn.note = 'subprocess service unavailable'; touchDebug(); return; }
    const psExe = cfg.exe || POWERSHELL_EXE;
    const petArgs = ['-NoProfile', '-STA', '-ExecutionPolicy', 'Bypass', '-File', PET_SCRIPT, '-StateDir', STATE_DIR, '-Lang', cfg.lang || 'zh'];
    const targets = cfg.hidden === false
      ? [{ exe: psExe, args: petArgs }]
      : [
          { exe: WSCRIPT_EXE, args: ['//nologo', HIDDEN_LAUNCHER, psExe, ...petArgs] },
          { exe: psExe, args: petArgs },
        ];
    const order = Number.isInteger(cfg.forceShape) && cfg.forceShape >= 0 && cfg.forceShape < shapeFactories.length
      ? [cfg.forceShape]
      : shapeFactories.map((_, i) => i);
    // graceMs is required; stdio must be a per-stream mode object.
    // env omitted on purpose: the service scrubs the parent env for children.
    const extra = {
      graceMs: num(cfg.graceMs) > 0 ? num(cfg.graceMs) : 10000,
      stdio: { stdin: 'ignore', stdout: 'ignore', stderr: 'ignore' },
      ...((cfg.specExtra && typeof cfg.specExtra === 'object') ? cfg.specExtra : {}),
    };
    let launched = false;
    for (const target of targets) {
      for (const i of order) {
        let spec;
        try { spec = shapeFactories[i](target.exe, target.args, extra); } catch { continue; }
        const attempt = { reason, shape: i, exe: target.exe, at: Date.now() };
        try {
          const handle = subprocess.spawn(spec);
          attempt.ok = true;
          D.spawn.attempts.push(attempt);
          D.spawn.successShape = i;
          D.spawn.successExe = target.exe;
          D.spawn.handle = probe(handle);
          D.spawn.note = '';
          pet = handle;
          lastLaunchAt = Date.now();
          try { fs.rmSync(EXIT_REQUEST, { force: true }); } catch { /* ignore */ }
          try { fs.rmSync(ALIVE_FILE, { force: true }); } catch { /* ignore */ }
          wireHandle(handle);
          touchDebug();
          launched = true;
          break;
        } catch (e) {
          attempt.error = str(e && e.message ? e.message : e).slice(0, 400);
          D.spawn.attempts.push(attempt);
        }
      }
      if (launched) break;
    }
    if (D.spawn.attempts.length > 12) D.spawn.attempts.splice(0, D.spawn.attempts.length - 12);
    touchDebug();
  };
  const wireHandle = (handle) => {
    if (!handle || typeof handle !== 'object') return;
    const noteExit = (code) => {
      D.spawn.lastExit = { code: str(code), at: Date.now() };
      touchDebug();
    };
    try {
      if (typeof handle.onExit === 'function') handle.onExit((c) => noteExit(c));
      else if (typeof handle.on === 'function') handle.on('exit', (c) => noteExit(c));
      else if (handle.done && typeof handle.done.then === 'function') handle.done.then((c) => noteExit(c), () => noteExit('rejected'));
      else if (handle.exit && typeof handle.exit.then === 'function') handle.exit.then((c) => noteExit(c), () => noteExit('rejected'));
      else if (handle.exited && typeof handle.exited.then === 'function') handle.exited.then((c) => noteExit(c), () => noteExit('rejected'));
      else if (handle.process && typeof handle.process.on === 'function') handle.process.on('exit', (c) => noteExit(c));
    } catch (e) { err('wireExit', e); }
    try {
      if (handle.stderr && typeof handle.stderr.on === 'function') {
        handle.stderr.on('data', (d) => { D.spawn.petStderrTail = str(d).slice(-300); touchDebug(); });
      }
      if (handle.stdout && typeof handle.stdout.on === 'function') handle.stdout.on('data', () => { /* drain */ });
    } catch { /* ignore */ }
  };
  const watchdog = () => {
    if (disposed) return;
    try {
      if (fs.existsSync(EXIT_REQUEST)) return;
      const cfg = readSpawnConfig();
      if (cfg.enabled === false || config.enabled === false) return;
      if (petAlive()) { failStreak = 0; return; }
      const cooldown = Math.min(60000, 8000 * Math.pow(1.6, Math.min(failStreak, 4)));
      if (Date.now() - lastLaunchAt < cooldown) return;
      failStreak++;
      launchPet('watchdog');
    } catch (e) { err('watchdog', e); }
  };

  // ------------------------------------------------------------------ timers
  const timers = [];
  const every = (ms, fn) => { const t = setInterval(() => { try { fn(); } catch (e) { err('timer', e); } }, ms); timers.push(t); };

  (async () => {
    await loadExtract();
    if (disposed) return;
    reseed();
    startFollow();
    seedTitles();
    launchPet('initial');
  })().catch((e) => err('startup', e));

  every(500, flush);
  every(2000, () => { loadExtract().catch(() => {}); });
  every(10000, reseed);
  every(15000, () => { seedTitles().catch(() => {}); });
  every(6000, watchdog);
  writeDebug();

  // ----------------------------------------------------------------- cleanup
  return () => {
    disposed = true;
    for (const t of timers) { try { clearInterval(t); } catch { /* ignore */ } }
    for (const d of disposers) { try { d(); } catch { /* ignore */ } }
    try { if (followAbort) followAbort.abort(); } catch { /* ignore */ }
    try { writeState({ v: 1, type: 'bye', ts: Date.now() }); } catch { /* ignore */ }
    try {
      if (pet) {
        if (typeof pet.kill === 'function') pet.kill();
        else if (typeof pet.terminate === 'function') pet.terminate();
        else if (pet.process && typeof pet.process.kill === 'function') pet.process.kill();
      }
    } catch { /* ignore */ }
    writeDebug();
  };
}
