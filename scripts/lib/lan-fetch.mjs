// macOS 15 "Local Network" privacy: a LaunchAgent running a non-Apple binary (our standalone
// Node) gets EHOSTUNREACH for every LAN address (partcut 10.66.1.86, src.bbdomain.org
// 10.66.1.132), while the same command over ssh works. /usr/bin/curl is an Apple binary and is
// not blocked. So when fetch fails that way, repeat the request through curl.
//
// Granting "node" in System Settings > Privacy & Security > Local Network makes this a no-op.

import {spawn} from 'node:child_process';
import {mkdtempSync, writeFileSync, rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import path from 'node:path';

const BLOCKED = new Set(['EHOSTUNREACH', 'ENETUNREACH', 'EPERM', 'EACCES']);
const CURL_TIMEOUT_S = 60;

const codeOf = (e) => {
  const c = e && e.cause;
  if (!c) return null;
  if (c.code) return c.code;
  return (c.errors && c.errors[0] && c.errors[0].code) || null;
};

const curlFetch = (url, init = {}) => new Promise((resolve, reject) => {
  // Headers (the partcut token) and body go through 0600 files, not argv, so `ps` can't show them.
  const dir = mkdtempSync(path.join(tmpdir(), 'lan-fetch-'));
  const cleanup = () => { try { rmSync(dir, {recursive: true, force: true}); } catch (e) { /* ignore */ } };
  const args = ['-sS', '-m', String(CURL_TIMEOUT_S), '-X', (init.method || 'GET').toUpperCase(),
    '-w', '\n%{http_code}\t%{content_type}'];

  const lines = [];
  new Headers(init.headers || {}).forEach((v, k) => lines.push(`${k}: ${v}`));
  if (lines.length) {
    const hf = path.join(dir, 'headers');
    writeFileSync(hf, `${lines.join('\n')}\n`, {mode: 0o600});
    args.push('-H', `@${hf}`);
  }
  if (init.body !== undefined && init.body !== null) {
    const bf = path.join(dir, 'body');
    writeFileSync(bf, typeof init.body === 'string' ? init.body : Buffer.from(init.body), {mode: 0o600});
    args.push('--data-binary', `@${bf}`);
  }
  args.push('--', url);

  const child = spawn('/usr/bin/curl', args, {stdio: ['ignore', 'pipe', 'pipe']});
  const out = [];
  let err = '';
  child.stdout.on('data', d => out.push(d));
  child.stderr.on('data', d => { err += d; });

  const signal = init.signal;
  const onAbort = () => child.kill();
  if (signal) {
    if (signal.aborted) onAbort();
    else signal.addEventListener('abort', onAbort, {once: true});
  }

  child.on('error', e => { cleanup(); reject(new TypeError('fetch failed', {cause: e})); });
  child.on('close', code => {
    cleanup();
    if (signal) signal.removeEventListener('abort', onAbort);
    if (signal && signal.aborted) {
      reject(signal.reason || new DOMException('aborted', 'AbortError'));
      return;
    }
    const buf = Buffer.concat(out);
    const nl = buf.lastIndexOf(0x0a);
    const [status, ctype] = buf.subarray(nl + 1).toString().split('\t');
    const n = Number(status);
    if (code !== 0 || !n) {
      reject(new TypeError('fetch failed', {cause: new Error(`curl exit ${code}: ${err.trim()}`)}));
      return;
    }
    const nullBody = n === 204 || n === 304 || (init.method || '').toUpperCase() === 'HEAD';
    resolve(new Response(nullBody ? null : buf.subarray(0, nl), {
      status: n, headers: ctype ? {'content-type': ctype} : {},
    }));
  });
});

export const installLanFetchFallback = () => {
  const nativeFetch = globalThis.fetch;
  let noted = false;
  globalThis.fetch = async (input, init) => {
    try {
      return await nativeFetch(input, init);
    } catch (e) {
      if (!BLOCKED.has(codeOf(e))) throw e;
      if (init && init.signal && init.signal.aborted) throw e;
      if (!noted) {
        noted = true;
        console.log(`:: fetch blocked (${codeOf(e)}), using /usr/bin/curl for LAN requests`);
      }
      const url = typeof input === 'string' ? input : (input && input.url) || String(input);
      return curlFetch(url, init);
    }
  };
};
