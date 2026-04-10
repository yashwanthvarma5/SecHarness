/**
 * SecHarness v3 — Backend Server
 *
 * Responsibilities:
 *  1. Serve the patched frontend HTML (API key injected server-side)
 *  2. Proxy /api/chat → Anthropic API (key never leaves server)
 *  3. Execute real tools (bash, file ops, network) gated by permission flags
 *  4. Persist sessions + snapshots to disk under ./data/sessions/
 *  5. SSE streaming for long responses
 *  6. Health endpoint for latency monitoring
 */

import express          from 'express';
import cors             from 'cors';
import { createServer } from 'http';
import { mkdirSync }    from 'fs';
import { join, dirname }from 'path';
import { fileURLToPath }from 'url';

import { chatHandler }     from './routes/chat.js';
import { toolHandler }     from './routes/tools.js';
import { sessionsHandler } from './routes/sessions.js';
import { configHandler }   from './routes/config.js';
import { frontendHandler } from './routes/frontend.js';

const __dirname = dirname(fileURLToPath(import.meta.url));
const PORT = parseInt(process.env.PORT || '3000', 10);

const app = express();

// ── Middleware ─────────────────────────────────────────────────────────────
app.use(cors({ origin: '*' }));
app.use(express.json({ limit: '4mb' }));
app.use(express.static(join(__dirname, '../public')));

// ── Ensure data + workspace dirs exist ────────────────────────────────────
const SESSIONS_DIR = join(__dirname, '../data/sessions');
const LOGS_DIR     = join(__dirname, '../data/logs');
const WORKSPACE    = join(__dirname, '../workspace');

[SESSIONS_DIR, LOGS_DIR, WORKSPACE].forEach(d => mkdirSync(d, { recursive: true }));

// Attach to app locals so routes can reference without importing path logic again
app.locals.sessionsDir = SESSIONS_DIR;
app.locals.logsDir     = LOGS_DIR;
app.locals.workspace   = WORKSPACE;

// ── Routes ────────────────────────────────────────────────────────────────
app.use('/api/chat',     chatHandler);
app.use('/api/tools',    toolHandler);
app.use('/api/sessions', sessionsHandler);
app.use('/api/config',   configHandler);

// Health — used by frontend latency dot
app.get('/health', (_req, res) => res.json({ status: 'ok', ts: Date.now() }));

// Frontend must be last (catch-all for /)
app.get('/', frontendHandler);

// ── Global error handler ──────────────────────────────────────────────────
app.use((err, _req, res, _next) => {
  console.error('[ERROR]', err.message);
  res.status(500).json({ error: err.message });
});

// ── Start ─────────────────────────────────────────────────────────────────
const server = createServer(app);
server.listen(PORT, () => {
  const keyStatus = process.env.ANTHROPIC_API_KEY ? '✓ set' : '✗ NOT SET — set ANTHROPIC_API_KEY in .env';
  console.log(`
╔══════════════════════════════════════════════════╗
║  SecHarness v3  —  Backend Active                ║
║  http://localhost:${PORT}                            ║
║                                                  ║
║  API key : ${keyStatus.padEnd(38)}║
║  Sessions: ${SESSIONS_DIR.slice(-38).padEnd(38)}║
╚══════════════════════════════════════════════════╝
  `);
});
