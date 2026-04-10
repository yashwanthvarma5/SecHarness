/**
 * Sessions persistence API
 *
 * GET    /api/sessions                  → list all sessions (summary)
 * GET    /api/sessions/:id              → full session including messages
 * POST   /api/sessions                  → create / upsert session
 * DELETE /api/sessions/:id              → delete session
 * POST   /api/sessions/:id/message      → append one message
 * POST   /api/sessions/:id/snapshot     → save a snapshot restore point
 * GET    /api/sessions/:id/snapshots    → list snapshots for a session
 */

import { Router }  from 'express';
import {
  readFileSync, writeFileSync, unlinkSync,
  existsSync,   readdirSync,
}                  from 'fs';
import { join }    from 'path';

export const sessionsHandler = Router();

// ── GET /api/sessions ─────────────────────────────────────────────────────
sessionsHandler.get('/', (req, res) => {
  const dir = req.app.locals.sessionsDir;
  try {
    const files = readdirSync(dir).filter(f => f.endsWith('.json'));
    const sessions = files.flatMap(f => {
      try {
        const s = JSON.parse(readFileSync(join(dir, f), 'utf8'));
        return [{
          id:        s.id,
          name:      s.name,
          ctx:       s.ctx,
          color:     s.color,
          msgCount:  (s.messages || []).length,
          createdAt: s.createdAt,
          updatedAt: s.updatedAt,
        }];
      } catch { return []; }
    });
    sessions.sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0));
    res.json({ sessions });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

// ── GET /api/sessions/:id ─────────────────────────────────────────────────
sessionsHandler.get('/:id', (req, res) => {
  const file = join(req.app.locals.sessionsDir, `${req.params.id}.json`);
  if (!existsSync(file)) return res.status(404).json({ error: 'Session not found' });
  try {
    res.json(JSON.parse(readFileSync(file, 'utf8')));
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

// ── POST /api/sessions (create / upsert) ──────────────────────────────────
sessionsHandler.post('/', (req, res) => {
  const { id, name, ctx, color, messages = [] } = req.body;
  if (!id) return res.status(400).json({ error: 'id is required' });

  const file = join(req.app.locals.sessionsDir, `${id}.json`);
  let session = {
    id, name, ctx, color,
    messages:  [],
    snapshots: [],
    createdAt: Date.now(),
    updatedAt: Date.now(),
  };

  if (existsSync(file)) {
    try {
      const existing = JSON.parse(readFileSync(file, 'utf8'));
      session = {
        ...existing,
        name:      name      ?? existing.name,
        ctx:       ctx       ?? existing.ctx,
        color:     color     ?? existing.color,
        messages:  messages.length ? messages : existing.messages,
        updatedAt: Date.now(),
      };
    } catch { /* corrupt file — overwrite */ }
  }

  try {
    writeFileSync(file, JSON.stringify(session, null, 2));
    res.json({ ok: true, session });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

// ── POST /api/sessions/:id/message ────────────────────────────────────────
sessionsHandler.post('/:id/message', (req, res) => {
  const { role, content, tokens } = req.body;
  if (!role || content == null) {
    return res.status(400).json({ error: 'role and content are required' });
  }

  const file = join(req.app.locals.sessionsDir, `${req.params.id}.json`);
  let session = { id: req.params.id, messages: [], createdAt: Date.now() };

  if (existsSync(file)) {
    try { session = JSON.parse(readFileSync(file, 'utf8')); } catch { /* corrupt */ }
  }

  if (!Array.isArray(session.messages)) session.messages = [];
  session.messages.push({ role, content, tokens, ts: Date.now() });
  session.updatedAt = Date.now();

  try {
    writeFileSync(file, JSON.stringify(session, null, 2));
    res.json({ ok: true, msgCount: session.messages.length });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

// ── POST /api/sessions/:id/snapshot ──────────────────────────────────────
sessionsHandler.post('/:id/snapshot', (req, res) => {
  const { snapshot } = req.body;
  if (!snapshot) return res.status(400).json({ error: 'snapshot object required' });

  const file = join(req.app.locals.sessionsDir, `${req.params.id}.json`);
  let session = { id: req.params.id, messages: [], snapshots: [], createdAt: Date.now() };

  if (existsSync(file)) {
    try { session = JSON.parse(readFileSync(file, 'utf8')); } catch { /* corrupt */ }
  }

  if (!Array.isArray(session.snapshots)) session.snapshots = [];

  // Prepend and cap at 10
  session.snapshots.unshift({ ...snapshot, ts: Date.now() });
  if (session.snapshots.length > 10) session.snapshots = session.snapshots.slice(0, 10);
  session.updatedAt = Date.now();

  try {
    writeFileSync(file, JSON.stringify(session, null, 2));
    res.json({ ok: true, snapshotCount: session.snapshots.length });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

// ── GET /api/sessions/:id/snapshots ──────────────────────────────────────
sessionsHandler.get('/:id/snapshots', (req, res) => {
  const file = join(req.app.locals.sessionsDir, `${req.params.id}.json`);
  if (!existsSync(file)) return res.json({ snapshots: [] });
  try {
    const session = JSON.parse(readFileSync(file, 'utf8'));
    res.json({ snapshots: session.snapshots || [] });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

// ── DELETE /api/sessions/:id ──────────────────────────────────────────────
sessionsHandler.delete('/:id', (req, res) => {
  const file = join(req.app.locals.sessionsDir, `${req.params.id}.json`);
  if (!existsSync(file)) return res.status(404).json({ error: 'Session not found' });
  try {
    unlinkSync(file);
    res.json({ ok: true });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});
