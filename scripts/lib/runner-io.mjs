// I/O shared by the Node jobs on the playout Mac (collection-sync, lineup-playlists).
// No npm dependencies: the Mac runs a standalone Node with no node_modules.

import {readFileSync, writeFileSync, renameSync, existsSync} from 'node:fs';

export const TIMEOUT_MS = 60000;

// Minimal .env reader: KEY=VALUE lines, '#' and '//' comments. Avoids needing dotenv on the host.
export const loadEnv = (file) => {
  if (!existsSync(file)) return {};
  const env = {};
  readFileSync(file, 'utf8').split(/\r?\n/).forEach(line => {
    const t = line.trim();
    if (!t || t.startsWith('#') || t.startsWith('//')) return;
    const i = t.indexOf('=');
    if (i > 0) env[t.slice(0, i).trim()] = t.slice(i + 1).trim().replace(/^(['"])(.*)\1$/, '$2');
  });
  return env;
};

// study.kli.one answers 403 to some default client user agents.
export const makeHeaders = (agent) => ({'User-Agent': `Mozilla/5.0 (wf-playout ${agent})`, 'Accept': 'application/json'});

// Rejects on HTTP errors with err.status set, so a caller can tell "no such thing" (404) from an outage.
export const makeFetchJson = (headers) => async (url) => {
  const r = await fetch(url, {headers, signal: AbortSignal.timeout(TIMEOUT_MS)});
  if (!r.ok) {
    const err = new Error(`${r.status} ${url}`);
    err.status = r.status;
    throw err;
  }
  return r.json();
};

export const makeJsdb = (base, headers) => ({
  get: async (p) => {
    const r = await fetch(`${base}/${p}`, {headers, signal: AbortSignal.timeout(TIMEOUT_MS)});
    if (r.status === 404) return null;
    if (!r.ok) throw new Error(`jsdb get ${p}: ${r.status}`);
    return r.json();
  },
  put: async (p, data) => {
    const r = await fetch(`${base}/${p}`, {
      method: 'PUT', headers: {...headers, 'Content-Type': 'application/json'},
      body: JSON.stringify(data), signal: AbortSignal.timeout(TIMEOUT_MS),
    });
    if (!r.ok) throw new Error(`jsdb put ${p}: ${r.status}`);
  },
  del: async (p) => {
    const r = await fetch(`${base}/${p}`, {method: 'DELETE', headers, signal: AbortSignal.timeout(TIMEOUT_MS)});
    if (!r.ok && r.status !== 404) throw new Error(`jsdb delete ${p}: ${r.status}`);
  },
});

// A JSON state file. A corrupt file must stop the run, not be overwritten.
export const readJsonFile = (file) => {
  if (!existsSync(file)) return {};
  const text = readFileSync(file, 'utf8');
  if (!text.trim()) return {};
  const data = JSON.parse(text);
  return data && typeof data === 'object' ? data : {};
};

// Write-then-rename so a crash never leaves a half-written file.
export const writeJsonFile = (file, data) => {
  const tmp = `${file}.tmp`;
  writeFileSync(tmp, `${JSON.stringify(data, null, 2)}\n`, 'utf8');
  renameSync(tmp, file);
};
