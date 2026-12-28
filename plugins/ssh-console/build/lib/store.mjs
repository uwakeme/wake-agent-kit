import { mkdir, readFile, writeFile, rename, appendFile } from 'node:fs/promises';
import { join } from 'node:path';

/** Guardrail modes: only high-risk commands wait for a human decision. */
export const GUARDRAIL_MODES = ['high_risk', 'confirm_all', 'off'];

export const DEFAULT_SETTINGS = {
  guardrail: 'high_risk',
  defaultTimeoutSeconds: 60,
  maxOutputBytes: 262144,
  historyLimit: 200,
};

const RUNS_FILE = 'runs.jsonl';

async function readTextSafe(path) {
  try {
    return await readFile(path, 'utf8');
  } catch {
    return '';
  }
}

/** Write to a sibling temp file, then rename over the target. */
async function atomicWrite(path, text) {
  const tmp = `${path}.${process.pid}.tmp`;
  await writeFile(tmp, text, 'utf8');
  await rename(tmp, path);
}

export class Store {
  constructor(dataDir) {
    this.dataDir = dataDir;
    this.hosts = [];
    this.settings = { ...DEFAULT_SETTINGS };
    this.runs = new Map();
    this.runOrder = [];
  }

  async load() {
    await mkdir(this.dataDir, { recursive: true });

    const hostsRaw = await readTextSafe(join(this.dataDir, 'hosts.json'));
    if (hostsRaw) {
      try {
        const parsed = JSON.parse(hostsRaw);
        if (Array.isArray(parsed.hosts)) this.hosts = parsed.hosts;
      } catch {
        this.hosts = [];
      }
    }

    const settingsRaw = await readTextSafe(join(this.dataDir, 'settings.json'));
    if (settingsRaw) {
      try {
        const parsed = JSON.parse(settingsRaw);
        this.settings = { ...DEFAULT_SETTINGS, ...(parsed.settings ?? {}) };
      } catch {
        this.settings = { ...DEFAULT_SETTINGS };
      }
    }

    const runsRaw = await readTextSafe(join(this.dataDir, RUNS_FILE));
    for (const line of runsRaw.split('\n')) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      try {
        const record = JSON.parse(trimmed);
        if (!record || typeof record.id !== 'string') continue;
        const previous = this.runs.get(record.id);
        this.runs.set(record.id, previous ? { ...previous, ...record } : record);
        if (!previous) this.runOrder.push(record.id);
      } catch {
        // A truncated trailing line is expected after a hard stop; ignore it.
      }
    }

    // Older data may contain the same target saved several times; keep one.
    const uniqueHosts = [];
    const seenHosts = new Set();
    for (const host of this.hosts) {
      const key = `${host.hostname}|${host.port}|${host.username}|${host.identityFile || ''}`;
      if (seenHosts.has(key)) continue;
      seenHosts.add(key);
      uniqueHosts.push(host);
    }
    if (uniqueHosts.length !== this.hosts.length) {
      this.hosts = uniqueHosts;
      await this.saveHosts();
    }

    // A run that was executing when the process died can never be resumed.
    for (const run of this.runs.values()) {
      if (run.status === 'running') {
        run.status = 'interrupted';
        run.endedAt = Date.now();
      }
    }
  }

  async saveHosts() {
    await atomicWrite(
      join(this.dataDir, 'hosts.json'),
      JSON.stringify({ version: 1, hosts: this.hosts }, null, 2),
    );
  }

  async saveSettings() {
    await atomicWrite(
      join(this.dataDir, 'settings.json'),
      JSON.stringify({ version: 1, settings: this.settings }, null, 2),
    );
  }

  /** Append-only journal: one line per run state transition. */
  async appendRun(run) {
    try {
      await appendFile(join(this.dataDir, RUNS_FILE), `${JSON.stringify(run)}\n`, 'utf8');
    } catch {
      // Losing a history line must not break a live command.
    }
  }

  putRun(run) {
    if (!this.runs.has(run.id)) this.runOrder.push(run.id);
    this.runs.set(run.id, run);
  }

  getRun(id) {
    return this.runs.get(id);
  }

  listRuns(limit = this.settings.historyLimit) {
    const ids = this.runOrder.slice(-limit).reverse();
    return ids.map((id) => this.runs.get(id)).filter(Boolean);
  }

  /** Runs waiting for a human decision, oldest first. */
  listPendingApprovals() {
    return this.listRuns(Number.MAX_SAFE_INTEGER)
      .filter((run) => run.status === 'pending_approval')
      .reverse();
  }
}
