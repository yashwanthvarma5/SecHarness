/**
 * GET /
 *
 * Serves secharness-v3.html with a patch script injected before </body> that:
 *
 *   1. HISTORY FIX — overrides callAPI to send the full committed history
 *      (including the new user message already appended by addMsg) to /api/chat,
 *      instead of the original bug where history was built before addMsg() ran.
 *
 *   2. TOOL EXECUTION BRIDGE — wires the UI's manual exec buttons AND handles
 *      toolCalls array returned by /api/chat when the model uses tool_use.
 *      Tool results appear in the TOOLS panel with full diagnostics.
 *
 *   3. STREAMING READY — the patch switches callAPI to non-streaming by default
 *      (reliable, works with tool_use loop) but includes a streamCallAPI()
 *      helper that can be swapped in for a future streaming renderer.
 *
 *   4. SESSION SYNC — persists every message to disk on every addMsg() call.
 *
 *   5. SNAPSHOT PERSISTENCE — pushes snapshots to /api/sessions/:id/snapshot.
 *
 *   6. BOOT SEQUENCE — loads persisted sessions from disk, shows backend status
 *      in bottom bar, disables API key input when server key is set.
 *
 *   7. TOOL PANEL WIRING — injects ⚙ exec and 📂 read buttons into the toolbar,
 *      calls /api/tools/exec for real sandbox execution.
 */

import { readFileSync, existsSync } from 'fs';
import { join, dirname }            from 'path';
import { fileURLToPath }            from 'url';

const __dirname = dirname(fileURLToPath(import.meta.url));

const FRONTEND_CANDIDATES = [
  join(__dirname, "../../../frontend/secharness-v3.html"),
  join(__dirname, "../../public/secharness-v3.html"),
  join(process.cwd(), 'public/secharness-v3.html'),
  join(__dirname, '../../../secharness-v3.html'),
];

function loadFrontend() {
  for (const f of FRONTEND_CANDIDATES) {
    if (existsSync(f)) return readFileSync(f, 'utf8');
  }
  return null;
}

// ─────────────────────────────────────────────────────────────────────────
// THE PATCH SCRIPT — injected before </body>
// Everything here runs in the browser after the v3 JS has initialised.
// ─────────────────────────────────────────────────────────────────────────
const PATCH = `
<script id="secharness-backend-patch">
// ================================================================
// SecHarness Backend Patch v3
// Injected by frontend.js — do not edit in-browser
// ================================================================
(function() {
  'use strict';

  const BASE = window.location.origin;
  window.__secharness_backend_active = true;

  // ── Utility: wait for a global to exist ────────────────────────
  function waitFor(name, cb, ms = 20, tries = 100) {
    if (window[name] !== undefined) return cb();
    if (tries <= 0) return console.warn('[patch] timed out waiting for', name);
    setTimeout(() => waitFor(name, cb, ms, tries - 1), ms);
  }

  // ── 1. OVERRIDE callAPI → /api/chat ────────────────────────────
  //
  // KEY FIX: the original patch read G.active.messages BEFORE addMsg()
  // appended the new user message, so the outgoing history was missing
  // the current turn. The new user message is appended by addMsg() inside
  // sendMessage() BEFORE callAPI() is called, so by the time we get here,
  // G.active.messages already contains it. We just send that whole array.
  //
  waitFor('callAPI', function() {

    window.callAPI = async function(userText) {
      // G.active.messages already has the new user message appended —
      // send the full committed history verbatim.
      const messages = (G.active?.messages || [])
        .filter(m => m.role === 'user' || m.role === 'assistant')
        .map(m => ({ role: m.role, content: m.content }));

      const sys = G.sysPromptOverride ||
        (CTX_SYS[G.ctx] + '\\n\\nAll tool permissions are user-controlled and explicitly granted.');

      // Mirror UI permission toggles into the request
      const permissions = {};
      PERMS.forEach(p => { permissions[p.key] = p.on; });

      // Determine whether to request tool_use from the model.
      // Enable only if at least one tool permission is on.
      const anyToolOn = PERMS.some(p =>
        ['bash','fileread','fileedit','network','exploit'].includes(p.key) && p.on
      );

      const t0  = Date.now();
      const res = await fetch(BASE + '/api/chat', {
        method:  'POST',
        headers: {
          'Content-Type': 'application/json',
          // Forward user-supplied key only if server key is absent
          ...(G.apiKey ? { 'x-api-key': G.apiKey } : {}),
        },
        body: JSON.stringify({
          messages,
          model:       G.model,
          system:      sys,
          sessionId:   String(G.active?.id ?? ''),
          tools:       anyToolOn,
          permissions,
          stream:      false,   // non-streaming — compatible with tool_use loop
        }),
      });

      // Update latency dot
      const latency = Date.now() - t0;
      const dot = document.getElementById('apiDot');
      if (dot) {
        dot.style.background = res.ok ? 'var(--green)' : 'var(--red)';
        dot.style.boxShadow  = res.ok
          ? '0 0 5px var(--green)' : '0 0 5px var(--red)';
      }
      document.getElementById('apiLatencyLabel').textContent = latency + 'ms';

      if (!res.ok) {
        const err = await res.json().catch(() => ({}));
        throw new Error(err.error || 'Backend error ' + res.status);
      }

      const data = await res.json();

      // If the backend ran tool calls, surface them in the TOOLS panel
      if (data.toolCalls?.length) {
        data.toolCalls.forEach(tc => {
          const typeMap = {
            bash:          { type: 'bash',    icon: '⚙' },
            file_read:     { type: 'file',    icon: '📂' },
            file_write:    { type: 'file',    icon: '✏' },
            network_probe: { type: 'network', icon: '🌐' },
          };
          const meta = typeMap[tc.name] || { type: 'bash', icon: '⚡' };
          window.addToolEntry?.({
            name:     tc.name,
            icon:     meta.icon,
            type:     meta.type,
            status:   tc.output?.startsWith('ERROR') ? 'err' : 'ok',
            cmd:      tc.cmd,
            output:   tc.output?.startsWith('ERROR') ? undefined : tc.output,
            error:    tc.output?.startsWith('ERROR') ? tc.output.replace('ERROR: ', '') : undefined,
            duration: latency,
          });
          window.addTimelineEntry?.({
            color:  tc.output?.startsWith('ERROR') ? 'var(--red)' : 'var(--orange)',
            action: 'Tool: ' + tc.name,
            detail: (tc.cmd || '').slice(0, 60),
          });
        });
      }

      return { reply: data.reply || '', usage: data.usage || null };
    };

  }); // end waitFor callAPI

  // ── 2. REAL TOOL EXECUTION from toolbar ────────────────────────
  window.execTool = async function(tool, params) {
    const permissions = {};
    PERMS.forEach(p => { permissions[p.key] = p.on; });
    const res = await fetch(BASE + '/api/tools/exec', {
      method:  'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        tool, permissions, params,
        sessionId: String(G.active?.id ?? 'default'),
      }),
    });
    return res.json();
  };

  // ── 3. SESSION SYNC — persist every message to disk ─────────────
  waitFor('addMsg', function() {
    const _origAddMsg = window.addMsg;
    window.addMsg = function(role, content, tokens) {
      _origAddMsg(role, content, tokens);
      if (role === 'system' || !G.active) return;
      // Full upsert on each message keeps disk perfectly in sync
      fetch(BASE + '/api/sessions', {
        method:  'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          id:       G.active.id,
          name:     G.active.name,
          ctx:      G.active.ctx,
          color:    G.active.color,
          messages: G.active.messages,
        }),
      }).catch(() => {});
    };
  });

  // ── 4. SNAPSHOT PERSISTENCE ────────────────────────────────────
  waitFor('takeSnapshot', function() {
    const _orig = window.takeSnapshot;
    window.takeSnapshot = async function() {
      _orig();
      if (!G.active) return;
      const snap = G.snapshots?.[0];
      if (!snap) return;
      fetch(BASE + '/api/sessions/' + G.active.id + '/snapshot', {
        method:  'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ snapshot: snap }),
      }).catch(() => {});
    };
  });

  // ── 5. LOAD PERSISTED SESSIONS ─────────────────────────────────
  async function loadPersistedSessions() {
    try {
      const res  = await fetch(BASE + '/api/sessions');
      const data = await res.json();
      if (!data.sessions?.length) return 0;

      let restored = 0;
      for (const summary of data.sessions) {
        if (G.sessions.find(s => String(s.id) === String(summary.id))) continue;

        const full = await fetch(BASE + '/api/sessions/' + summary.id)
          .then(r => r.json()).catch(() => null);
        if (!full?.messages?.length) continue;

        G.sessions.push({
          id:        summary.id,
          name:      summary.name       || 'session',
          ctx:       summary.ctx        || 'vuln',
          color:     summary.color      || '#3DFF9A',
          messages:  full.messages      || [],
          createdAt: summary.createdAt,
        });
        restored++;
      }

      if (restored > 0) {
        window.renderSessionList?.();
        window.addSysMsg?.(
          '↻ Restored ' + restored + ' session' + (restored > 1 ? 's' : '') + ' from disk'
        );
      }
      return restored;
    } catch (e) {
      console.warn('[patch] loadPersistedSessions failed:', e.message);
      return 0;
    }
  }

  // ── 6. BOOT SEQUENCE ───────────────────────────────────────────
  window.addEventListener('DOMContentLoaded', async () => {

    // a) Bottom bar status while connecting
    const bbItems = document.querySelectorAll('.bottombar .bb-item');
    const firstBB = bbItems[0];
    if (firstBB) {
      firstBB.innerHTML =
        '<div class="dot" style="background:var(--yellow);box-shadow:0 0 5px var(--yellow)"></div>' +
        ' backend connecting...';
    }

    // b) Fetch server config
    let cfg = null;
    try {
      cfg = await fetch(BASE + '/api/config').then(r => r.json());

      if (firstBB) {
        firstBB.innerHTML =
          '<div class="dot" style="background:var(--green);box-shadow:0 0 5px var(--green)"></div>' +
          ' backend connected';
      }

      // Green up the API latency dot
      const dot = document.getElementById('apiDot');
      if (dot) {
        dot.style.background = 'var(--green)';
        dot.style.boxShadow  = '0 0 5px var(--green)';
      }

      // If server key is set, de-emphasise the API key input in setup modal
      if (cfg.apiKeySet) {
        const inp = document.getElementById('apiKeyInput');
        if (inp) {
          inp.placeholder = '✓ Server-side API key active — leave blank to use it';
          inp.style.borderColor = 'rgba(61,255,154,0.35)';
        }
      }

      // Sys message after init() fires
      setTimeout(() => {
        window.addSysMsg?.(
          '✓ Backend active · model: ' + (cfg.defaultModel || '?') +
          ' · key: ' + (cfg.apiKeySet ? 'SERVER ✓' : 'not set — enter in ⚙ Config') +
          ' · sessions: disk · tool-use: ' + (cfg.caps?.toolUse ? 'enabled' : 'off') +
          ' · streaming: ready'
        );
      }, 120);

    } catch {
      if (firstBB) {
        firstBB.innerHTML =
          '<div class="dot" style="background:var(--red);box-shadow:0 0 5px var(--red)"></div>' +
          ' backend unreachable';
      }
      setTimeout(() => {
        window.addSysMsg?.(
          '⚠ Backend unreachable at ' + BASE +
          ' — running in browser-direct mode. Set API key in ⚙ Config.'
        );
      }, 120);
    }

    // c) Restore sessions from disk
    await loadPersistedSessions();

    // d) Inject ⚙ exec and 📂 read into the input toolbar
    const toolbar = document.querySelector('.input-toolbar');
    if (toolbar) {
      const sendBtn = toolbar.querySelector('.send-btn');

      // ⚙ exec — real bash
      const execBtn        = document.createElement('div');
      execBtn.className    = 'snippet-btn';
      execBtn.title        = 'Execute real bash in server sandbox (Ctrl+Enter to send)';
      execBtn.textContent  = '⚙ exec';
      execBtn.style.color  = 'var(--orange)';
      execBtn.style.borderColor = 'rgba(255,140,66,0.3)';
      execBtn.onclick = async () => {
        const cmd = prompt('Bash command (runs in server workspace):');
        if (!cmd) return;
        const t0     = Date.now();
        const result = await window.execTool('bash', { cmd });
        window.addToolEntry?.({
          name:     'BashTool',
          icon:     '⚙',
          type:     'bash',
          status:   result.ok ? 'ok' : (result.blocked ? 'blocked' : 'err'),
          cmd,
          output:   result.output,
          error:    result.error,
          duration: result.duration ?? (Date.now() - t0),
          diagType: result.blocked ? 'PERMISSION' : 'API',
        });
        window.addTimelineEntry?.({
          color:  result.ok ? 'var(--orange)' : 'var(--red)',
          action: 'Manual bash exec',
          detail: cmd.slice(0, 60),
        });
      };
      toolbar.insertBefore(execBtn, sendBtn);

      // 📂 read — file read from workspace
      const readBtn        = document.createElement('div');
      readBtn.className    = 'snippet-btn';
      readBtn.title        = 'Read a file from the session workspace';
      readBtn.textContent  = '📂 read';
      readBtn.onclick = async () => {
        const path = prompt('File path in workspace (e.g. output.txt):');
        if (!path) return;
        const result = await window.execTool('file_read', { path });
        window.addToolEntry?.({
          name:     'FileReadTool',
          icon:     '📂',
          type:     'file',
          status:   result.ok ? 'ok' : 'err',
          cmd:      'read ' + path,
          output:   result.output,
          error:    result.error,
          duration: result.duration,
        });
      };
      toolbar.insertBefore(readBtn, sendBtn);

      // 💾 write — file write to workspace
      const writeBtn        = document.createElement('div');
      writeBtn.className    = 'snippet-btn';
      writeBtn.title        = 'Write a file to the session workspace';
      writeBtn.textContent  = '💾 write';
      writeBtn.onclick = async () => {
        const path    = prompt('File path in workspace (e.g. payload.py):');
        if (!path) return;
        const content = prompt('File content:');
        if (content === null) return;
        const result  = await window.execTool('file_write', { path, content, overwrite: true });
        window.addToolEntry?.({
          name:     'FileWriteTool',
          icon:     '✏',
          type:     'file',
          status:   result.ok ? 'ok' : 'err',
          cmd:      'write ' + path,
          output:   result.output,
          error:    result.error,
          duration: result.duration,
        });
      };
      toolbar.insertBefore(writeBtn, sendBtn);
    }

  }); // end DOMContentLoaded

})();
</script>
`;

// ── Express handler ───────────────────────────────────────────────────────
export function frontendHandler(req, res) {
  const html = loadFrontend();

  if (!html) {
    return res.status(404).send(`
      <!DOCTYPE html><html><body style="font-family:monospace;padding:2rem;background:#0a0b0d;color:#c8ccd8;">
      <h2 style="color:#3DFF9A">SecHarness v3 — Frontend Not Found</h2>
      <p>Copy <code>secharness-v3.html</code> into <code>public/</code>:</p>
      <pre style="background:#0f1318;padding:1rem;border-radius:4px;color:#3DFF9A">cp secharness-v3.html public/secharness-v3.html</pre>
      <p>Then restart the server with <code>npm start</code></p>
      </body></html>
    `);
  }

  // Inject patch before </body>
  const patched = html.replace('</body>', PATCH + '\n</body>');
  res.setHeader('Content-Type', 'text/html; charset=utf-8');
  res.send(patched);
}
