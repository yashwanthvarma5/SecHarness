/**
 * POST /api/tools/exec
 *
 * Body: {
 *   tool:        'bash' | 'file_read' | 'file_write' | 'file_list' | 'network_probe'
 *   permissions: { bash, fileread, fileedit, network, destructive, ... }
 *   params:      { cmd?, path?, content?, url?, overwrite? }
 *   sessionId?:  string
 * }
 *
 * Returns: { ok, output?, error?, blocked?, duration }
 *
 * Security model:
 *  - Each tool is gated by a permission flag from the UI toggles
 *  - Bash runs in a restricted shell (no sudo, no rm -rf /, limited PATH)
 *  - File ops are sandboxed to ./workspace/<sessionId>/
 *  - Destructive commands (rm, shred, truncate) require the DestructiveCmds toggle
 *  - Network is limited to HEAD requests with a timeout
 */

import { Router }      from 'express';
import { execFile }    from 'child_process';
import { promisify }   from 'util';
import {
  readFileSync, writeFileSync, appendFileSync,
  mkdirSync, existsSync, readdirSync,
}                      from 'fs';
import { join, resolve, normalize } from 'path';

export const toolHandler = Router();

const execAsync    = promisify(execFile);
const BASH_TIMEOUT = parseInt(process.env.BASH_TIMEOUT_MS    || '30000', 10);
const NET_TIMEOUT  = parseInt(process.env.NETWORK_TIMEOUT_MS || '10000', 10);

const BASH_BLOCKLIST = [
  /\b(sudo|su)\b/,
  /rm\s+-rf\s+\//,
  />\s*\/dev\/(sd|hd|nvme)/,
  /dd\s+.*of=\/dev\//,
  /mkfs/,
  /:\(\)\{.*\}/,
  /base64\s+-d.*\|\s*sh/,
];

// ── POST /api/tools/exec ──────────────────────────────────────────────────
toolHandler.post('/exec', async (req, res) => {
  const {
    tool,
    permissions = {},
    params      = {},
    sessionId   = 'default',
  } = req.body;

  const t0        = Date.now();
  const workspace = req.app.locals.workspace;
  const logsDir   = req.app.locals.logsDir;

  const deny = (reason) =>
    res.json({ ok: false, blocked: true, error: `Permission denied: ${reason}`, duration: Date.now() - t0 });

  try {
    switch (tool) {

      // ── BASH ─────────────────────────────────────────────────────────
      case 'bash': {
        if (!permissions.bash) return deny('bash tool not enabled');

        const cmd = (params.cmd || '').trim();
        if (!cmd) return res.json({ ok: false, error: 'No command provided', duration: 0 });

        for (const p of BASH_BLOCKLIST) {
          if (p.test(cmd)) {
            return res.json({
              ok: false, blocked: true,
              error: `Blocked by safety filter: ${p}`,
              duration: Date.now() - t0,
            });
          }
        }

        if (!permissions.destructive && /\b(rm|shred|truncate)\b/.test(cmd)) {
          return deny('rm/shred/truncate requires DestructiveCmds permission');
        }

        const env = {
          PATH: permissions.network
            ? '/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin'
            : '/usr/local/bin:/usr/bin:/bin',
          HOME: process.env.HOME || '/tmp',
          TERM: 'xterm',
        };

        try {
          const { stdout, stderr } = await execAsync('/bin/bash', ['-c', cmd], {
            timeout:   BASH_TIMEOUT,
            env,
            maxBuffer: 512 * 1024,
          });
          const output = (stdout + (stderr ? `\n[stderr] ${stderr}` : '')).slice(0, 8192);
          logTool(logsDir, sessionId, { tool, cmd, status: 'ok' });
          return res.json({ ok: true, output, duration: Date.now() - t0 });
        } catch (e) {
          const error = e.killed ? 'Timeout (30 s)' : (e.stderr || e.message || 'exec failed');
          logTool(logsDir, sessionId, { tool, cmd, status: 'err', error });
          return res.json({ ok: false, error, duration: Date.now() - t0 });
        }
      }

      // ── FILE READ ─────────────────────────────────────────────────────
      case 'file_read': {
        if (!permissions.fileread) return deny('file_read not enabled');

        const safe = sandboxPath(workspace, sessionId, params.path || '');
        if (!safe) return res.json({ ok: false, error: 'Path traversal detected', duration: Date.now() - t0 });
        if (!existsSync(safe)) return res.json({ ok: false, error: `Not found: ${params.path}`, duration: Date.now() - t0 });

        const content = readFileSync(safe, 'utf8').slice(0, 64_000);
        logTool(logsDir, sessionId, { tool, path: params.path, status: 'ok' });
        return res.json({ ok: true, output: content, duration: Date.now() - t0 });
      }

      // ── FILE WRITE ────────────────────────────────────────────────────
      case 'file_write': {
        if (!permissions.fileedit) return deny('file_write not enabled');

        const safe = sandboxPath(workspace, sessionId, params.path || '');
        if (!safe) return res.json({ ok: false, error: 'Path traversal detected', duration: Date.now() - t0 });

        if (existsSync(safe) && !permissions.destructive && !params.overwrite) {
          return deny('file exists — enable DestructiveCmds or set overwrite:true');
        }

        mkdirSync(join(safe, '..'), { recursive: true });
        writeFileSync(safe, params.content || '', 'utf8');
        logTool(logsDir, sessionId, { tool, path: params.path, status: 'ok' });
        return res.json({ ok: true, output: `Written: ${params.path}`, duration: Date.now() - t0 });
      }

      // ── FILE LIST ─────────────────────────────────────────────────────
      case 'file_list': {
        if (!permissions.fileread) return deny('file_list not enabled');

        const dir = join(workspace, sessionId);
        mkdirSync(dir, { recursive: true });
        const files = readdirSync(dir);
        return res.json({ ok: true, output: files.join('\n') || '(empty workspace)', duration: Date.now() - t0 });
      }

      // ── NETWORK PROBE ─────────────────────────────────────────────────
      case 'network_probe': {
        if (!permissions.network) return deny('network tool not enabled');

        const url = params.url || '';
        if (!/^https?:\/\//i.test(url)) {
          return res.json({ ok: false, error: 'URL must start with http:// or https://', duration: Date.now() - t0 });
        }

        const ac = new AbortController();
        const to = setTimeout(() => ac.abort(), NET_TIMEOUT);

        try {
          const r = await fetch(url, { method: 'HEAD', signal: ac.signal });
          clearTimeout(to);
          const hdrs = {};
          r.headers.forEach((v, k) => { hdrs[k] = v; });
          const output = [`HTTP ${r.status} ${r.statusText}`,
            ...Object.entries(hdrs).map(([k, v]) => `${k}: ${v}`)].join('\n');
          logTool(logsDir, sessionId, { tool, url, status: 'ok', statusCode: r.status });
          return res.json({ ok: true, output, duration: Date.now() - t0 });
        } catch (e) {
          clearTimeout(to);
          const error = e.name === 'AbortError' ? 'Probe timed out (10 s)' : e.message;
          return res.json({ ok: false, error, duration: Date.now() - t0 });
        }
      }

      default:
        return res.status(400).json({ ok: false, error: `Unknown tool: ${tool}` });
    }

  } catch (err) {
    return res.status(500).json({ ok: false, error: err.message, duration: Date.now() - t0 });
  }
});

// ── GET /api/tools/workspace/:sessionId ─────────────────────────────────
toolHandler.get('/workspace/:sessionId', (req, res) => {
  const dir = join(req.app.locals.workspace, req.params.sessionId);
  if (!existsSync(dir)) return res.json({ files: [] });
  try {
    res.json({ files: readdirSync(dir) });
  } catch {
    res.json({ files: [] });
  }
});

// ── Helpers ───────────────────────────────────────────────────────────────
function sandboxPath(workspace, sessionId, userPath) {
  const base     = join(workspace, sessionId);
  const resolved = resolve(join(base, normalize(userPath)));
  return resolved.startsWith(base) ? resolved : null;
}

function logTool(logsDir, sessionId, entry) {
  try {
    appendFileSync(
      join(logsDir, `${sessionId}-tools.jsonl`),
      JSON.stringify({ ts: Date.now(), ...entry }) + '\n'
    );
  } catch { /* best-effort */ }
}
