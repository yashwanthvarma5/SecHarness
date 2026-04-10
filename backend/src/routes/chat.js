/**
 * POST /api/chat
 *
 * Body: {
 *   messages:    [{role, content}]  — complete history INCLUDING the new user message
 *   model:       string
 *   system:      string
 *   stream:      boolean            — default false; true = SSE pass-through
 *   sessionId:   string
 *   tools:       boolean            — default false; true = enable Anthropic tool_use
 *   permissions: object             — mirror of UI permission toggles
 * }
 *
 * Fixes vs original patch
 * ───────────────────────
 * 1. HISTORY BUG: original patch built history from G.active.messages BEFORE addMsg()
 *    was called, so the new user message was missing from the first request and long
 *    sessions dropped messages. Now the client sends the already-committed history
 *    (user message already in it) and the server uses it verbatim — no duplication,
 *    no off-by-one.
 *
 * 2. TOOL EXECUTION: when tools:true and the model returns stop_reason:'tool_use',
 *    the server executes the tool calls, appends results, and runs a follow-up call
 *    automatically (up to 4 agentic turns). Tool execution is the same sandbox logic
 *    used by /api/tools/exec.
 *
 * 3. STREAMING: pass stream:true to get Anthropic's SSE stream piped directly to the
 *    browser. The frontend patch now uses stream:false by default but the endpoint is
 *    ready for a streaming renderer upgrade.
 */

import { Router }      from 'express';
import { execFile }    from 'child_process';
import { promisify }   from 'util';
import {
  existsSync, readFileSync, writeFileSync,
  mkdirSync,  appendFileSync,
}                      from 'fs';
import { join, resolve, normalize } from 'path';

export const chatHandler = Router();

const execAsync      = promisify(execFile);
const ANTHROPIC_URL  = 'https://api.anthropic.com/v1/messages';
const DEFAULT_MODEL  = 'claude-sonnet-4-6';
const MAX_TOKENS     = parseInt(process.env.MAX_TOKENS        || '4096',  10);
const BASH_TIMEOUT   = parseInt(process.env.BASH_TIMEOUT_MS   || '30000', 10);
const NET_TIMEOUT    = parseInt(process.env.NETWORK_TIMEOUT_MS || '10000', 10);
const REQUEST_TIMEOUT = 120_000;
const MAX_TURNS       = 4; // agentic tool-use loop ceiling

// ── Tool definitions sent to the model when tools:true ────────────────────
const TOOL_DEFS = [
  {
    name: 'bash',
    description:
      'Run a bash command in the server sandbox (30 s timeout, restricted PATH). ' +
      'Use for file inspection, grep, nmap-style probing, running PoCs.',
    input_schema: {
      type: 'object',
      properties: { cmd: { type: 'string', description: 'Bash command to execute.' } },
      required: ['cmd'],
    },
  },
  {
    name: 'file_read',
    description: 'Read a file from the session workspace (64 KB max).',
    input_schema: {
      type: 'object',
      properties: { path: { type: 'string', description: 'Relative path inside the session workspace.' } },
      required: ['path'],
    },
  },
  {
    name: 'file_write',
    description: 'Write or overwrite a file in the session workspace.',
    input_schema: {
      type: 'object',
      properties: {
        path:    { type: 'string', description: 'Relative path inside the session workspace.' },
        content: { type: 'string', description: 'File content to write.' },
      },
      required: ['path', 'content'],
    },
  },
  {
    name: 'network_probe',
    description: 'HTTP HEAD probe of a URL — returns status code + response headers.',
    input_schema: {
      type: 'object',
      properties: {
        url: { type: 'string', description: 'Full URL starting with http:// or https://.' },
      },
      required: ['url'],
    },
  },
];

// ── Bash command blocklist ────────────────────────────────────────────────
const BASH_BLOCKLIST = [
  /\b(sudo|su)\b/,
  /rm\s+-rf\s+\//,
  />\s*\/dev\/(sd|hd|nvme)/,
  /dd\s+.*of=\/dev\//,
  /mkfs/,
  /:\(\)\{.*\}/,           // fork bomb
  /base64\s+-d.*\|\s*sh/,  // encoded shell injection
];

// ─────────────────────────────────────────────────────────────────────────
// ROUTE
// ─────────────────────────────────────────────────────────────────────────
chatHandler.post('/', async (req, res) => {
  const {
    messages    = [],
    model       = DEFAULT_MODEL,
    system      = '',
    stream      = false,
    sessionId,
    tools:      useTools   = false,
    permissions             = {},
  } = req.body;

  // Key resolution: env var first, then client-supplied header
  const apiKey =
    process.env.ANTHROPIC_API_KEY ||
    req.headers['x-api-key'] ||
    '';

  if (!apiKey) {
    return res.status(401).json({
      error: 'No API key. Set ANTHROPIC_API_KEY in .env or pass x-api-key header.',
    });
  }

  // Strip system/tool messages — Anthropic only accepts user/assistant
  const cleanMsgs = messages
    .filter(m => m.role === 'user' || m.role === 'assistant')
    .map(m => ({ role: m.role, content: String(m.content ?? '') }));

  if (!cleanMsgs.length) {
    return res.status(400).json({ error: 'messages must contain at least one user/assistant turn.' });
  }

  // Gate tool definitions by UI permission toggles
  const activeTools = useTools ? TOOL_DEFS.filter(t => ({
    bash:          permissions.bash,
    file_read:     permissions.fileread,
    file_write:    permissions.fileedit,
    network_probe: permissions.network,
  }[t.name])) : [];

  const { workspace, sessionsDir, logsDir } = req.app.locals;

  // ── STREAMING ──────────────────────────────────────────────────────────
  if (stream) {
    return handleStream({
      res, apiKey, model, system, cleanMsgs, activeTools,
      sessionId, sessionsDir,
    });
  }

  // ── NON-STREAMING (with agentic tool-use loop) ─────────────────────────
  const ctrl  = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), REQUEST_TIMEOUT);

  try {
    let currentMsgs  = [...cleanMsgs];
    let totalIn      = 0;
    let totalOut     = 0;
    let finalReply   = '';
    const toolCalls  = [];

    for (let turn = 0; turn < MAX_TURNS; turn++) {
      const upstream = await fetch(ANTHROPIC_URL, {
        method: 'POST',
        headers: {
          'Content-Type':      'application/json',
          'x-api-key':         apiKey,
          'anthropic-version': '2023-06-01',
        },
        body: JSON.stringify({
          model,
          max_tokens: MAX_TOKENS,
          system,
          messages:   currentMsgs,
          ...(activeTools.length ? { tools: activeTools } : {}),
        }),
        signal: ctrl.signal,
      });

      if (!upstream.ok) {
        const err = await upstream.json().catch(() => ({}));
        return res.status(upstream.status).json({
          error: err?.error?.message || `Anthropic returned ${upstream.status}`,
        });
      }

      const data  = await upstream.json();
      const usage = data.usage || {};
      totalIn  += usage.input_tokens  || 0;
      totalOut += usage.output_tokens || 0;

      // Collect text from this turn
      const texts = (data.content || []).filter(b => b.type === 'text').map(b => b.text);
      if (texts.length) finalReply = texts.join('\n');

      // No tool calls — done
      if (data.stop_reason !== 'tool_use') break;

      const toolBlocks = (data.content || []).filter(b => b.type === 'tool_use');
      if (!toolBlocks.length) break;

      // Execute tools
      const results = await executeToolCalls(
        toolBlocks, permissions, sessionId || 'default', workspace, logsDir
      );
      toolCalls.push(...results);

      // Build next turn: assistant content + tool results
      currentMsgs = [
        ...currentMsgs,
        { role: 'assistant', content: data.content },
        {
          role: 'user',
          content: results.map(r => ({
            type:        'tool_result',
            tool_use_id: r.tool_use_id,
            content:     r.output,
          })),
        },
      ];
    }

    clearTimeout(timer);

    // Persist assistant turn to disk
    if (sessionId && finalReply) {
      appendSession(sessionsDir, sessionId, {
        role: 'assistant', content: finalReply,
        ts: Date.now(),
        tokens: { in: totalIn, out: totalOut },
      });
    }

    return res.json({
      reply: finalReply,
      usage: { input_tokens: totalIn, output_tokens: totalOut },
      ...(toolCalls.length ? { toolCalls } : {}),
    });

  } catch (err) {
    clearTimeout(timer);
    if (err.name === 'AbortError') {
      return res.status(504).json({ error: 'Request timed out after 120 s' });
    }
    throw err;
  }
});

// ── SSE streaming handler ─────────────────────────────────────────────────
async function handleStream({ res, apiKey, model, system, cleanMsgs, activeTools, sessionId, sessionsDir }) {
  res.setHeader('Content-Type',      'text/event-stream');
  res.setHeader('Cache-Control',     'no-cache');
  res.setHeader('Connection',        'keep-alive');
  res.setHeader('X-Accel-Buffering', 'no');

  const ctrl  = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), REQUEST_TIMEOUT);

  try {
    const upstream = await fetch(ANTHROPIC_URL, {
      method: 'POST',
      headers: {
        'Content-Type':      'application/json',
        'x-api-key':         apiKey,
        'anthropic-version': '2023-06-01',
      },
      body: JSON.stringify({
        model, max_tokens: MAX_TOKENS, system,
        stream:   true,
        messages: cleanMsgs,
        ...(activeTools.length ? { tools: activeTools } : {}),
      }),
      signal: ctrl.signal,
    });

    clearTimeout(timer);

    if (!upstream.ok) {
      const err = await upstream.json().catch(() => ({}));
      res.write(`data: ${JSON.stringify({ type: 'error', error: err?.error?.message || `HTTP ${upstream.status}` })}\n\n`);
      return res.end();
    }

    const reader  = upstream.body.getReader();
    const decoder = new TextDecoder();
    let inTok = 0, outTok = 0, fullText = '';

    while (true) {
      const { done, value } = await reader.read();
      if (done) break;

      const chunk = decoder.decode(value, { stream: true });
      res.write(chunk);

      for (const line of chunk.split('\n')) {
        if (!line.startsWith('data: ')) continue;
        try {
          const ev = JSON.parse(line.slice(6));
          if (ev.type === 'message_start')       inTok    = ev.message?.usage?.input_tokens  || 0;
          if (ev.type === 'content_block_delta') fullText += ev.delta?.text || '';
          if (ev.type === 'message_delta')       outTok   = ev.usage?.output_tokens || 0;
        } catch { /* partial JSON — safe */ }
      }
    }

    res.end();

    if (sessionId && fullText) {
      appendSession(sessionsDir, sessionId, {
        role: 'assistant', content: fullText,
        ts: Date.now(), tokens: { in: inTok, out: outTok },
      });
    }
  } catch (e) {
    clearTimeout(timer);
    if (!res.headersSent) res.status(500).end();
    if (e.name !== 'AbortError') console.error('[chat/stream]', e.message);
  }
}

// ── Execute tool_use blocks returned by the model ─────────────────────────
async function executeToolCalls(blocks, permissions, sessionId, workspace, logsDir) {
  const results = [];

  for (const { id: tool_use_id, name, input } of blocks) {
    let output = '';
    let cmd    = '';

    try {
      switch (name) {

        case 'bash': {
          if (!permissions.bash) { output = 'ERROR: bash permission not enabled'; break; }
          cmd = input.cmd || '';
          const r = await runBash(cmd, permissions);
          output  = r.ok ? (r.output || '(no output)') : `ERROR: ${r.error}`;
          logTool(logsDir, sessionId, { tool: 'bash', cmd, status: r.ok ? 'ok' : 'err' });
          break;
        }

        case 'file_read': {
          if (!permissions.fileread) { output = 'ERROR: file_read permission not enabled'; break; }
          cmd = `read ${input.path}`;
          const safe = sandboxPath(workspace, sessionId, input.path || '');
          if (!safe)               { output = 'ERROR: Path traversal detected'; break; }
          if (!existsSync(safe))   { output = `ERROR: File not found: ${input.path}`; break; }
          output = readFileSync(safe, 'utf8').slice(0, 64_000);
          logTool(logsDir, sessionId, { tool: 'file_read', path: input.path, status: 'ok' });
          break;
        }

        case 'file_write': {
          if (!permissions.fileedit) { output = 'ERROR: file_write permission not enabled'; break; }
          cmd = `write ${input.path}`;
          const safe = sandboxPath(workspace, sessionId, input.path || '');
          if (!safe) { output = 'ERROR: Path traversal detected'; break; }
          mkdirSync(join(safe, '..'), { recursive: true });
          writeFileSync(safe, input.content || '', 'utf8');
          output = `Written: ${input.path}`;
          logTool(logsDir, sessionId, { tool: 'file_write', path: input.path, status: 'ok' });
          break;
        }

        case 'network_probe': {
          if (!permissions.network) { output = 'ERROR: network permission not enabled'; break; }
          const url = input.url || '';
          cmd = `HEAD ${url}`;
          if (!/^https?:\/\//i.test(url)) { output = 'ERROR: URL must start with http:// or https://'; break; }
          const ac = new AbortController();
          const to = setTimeout(() => ac.abort(), NET_TIMEOUT);
          try {
            const r = await fetch(url, { method: 'HEAD', signal: ac.signal });
            clearTimeout(to);
            const hdrs = {};
            r.headers.forEach((v, k) => { hdrs[k] = v; });
            output = [`HTTP ${r.status} ${r.statusText}`,
              ...Object.entries(hdrs).map(([k, v]) => `${k}: ${v}`)].join('\n');
            logTool(logsDir, sessionId, { tool: 'network_probe', url, status: 'ok' });
          } catch (e) {
            clearTimeout(to);
            output = `ERROR: ${e.name === 'AbortError' ? 'Probe timed out' : e.message}`;
          }
          break;
        }

        default:
          output = `ERROR: Unknown tool: ${name}`;
      }
    } catch (e) {
      output = `ERROR: ${e.message}`;
    }

    results.push({ tool_use_id, name, cmd, output });
  }

  return results;
}

// ── Restricted bash runner ────────────────────────────────────────────────
async function runBash(cmd, permissions) {
  for (const p of BASH_BLOCKLIST) {
    if (p.test(cmd)) return { ok: false, error: `Blocked by safety filter: ${p}` };
  }
  if (!permissions.destructive && /\b(rm|shred|truncate)\b/.test(cmd)) {
    return { ok: false, error: 'rm/shred requires DestructiveCmds permission' };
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
    return { ok: true, output: (stdout + (stderr ? `\n[stderr] ${stderr}` : '')).slice(0, 8192) };
  } catch (e) {
    return { ok: false, error: e.killed ? 'Timeout (30 s)' : (e.stderr || e.message || 'exec failed') };
  }
}

// ── Path sandbox helper ───────────────────────────────────────────────────
function sandboxPath(workspace, sessionId, userPath) {
  const base     = join(workspace, sessionId);
  const resolved = resolve(join(base, normalize(userPath)));
  return resolved.startsWith(base) ? resolved : null;
}

// ── Session persistence helper ────────────────────────────────────────────
function appendSession(dir, sessionId, message) {
  try {
    const file = join(dir, `${sessionId}.json`);
    let s = { id: sessionId, messages: [] };
    if (existsSync(file)) {
      try { s = JSON.parse(readFileSync(file, 'utf8')); } catch { /* corrupt — start fresh */ }
    }
    if (!Array.isArray(s.messages)) s.messages = [];
    s.messages.push(message);
    s.updatedAt = Date.now();
    writeFileSync(file, JSON.stringify(s, null, 2));
  } catch (e) {
    console.warn('[chat] appendSession failed:', e.message);
  }
}

// ── Tool call logger ──────────────────────────────────────────────────────
function logTool(logsDir, sessionId, entry) {
  try {
    appendFileSync(
      join(logsDir, `${sessionId}-tools.jsonl`),
      JSON.stringify({ ts: Date.now(), ...entry }) + '\n'
    );
  } catch { /* best-effort */ }
}
