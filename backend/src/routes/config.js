/**
 * GET  /api/config           → server config (no key value, just presence)
 * POST /api/config/validate  → validate a user-supplied API key
 */

import { Router } from 'express';

export const configHandler = Router();

const SUPPORTED_MODELS = [
  { id: 'claude-sonnet-4-6',         label: 'Claude Sonnet 4.6',  tier: 'balanced' },
  { id: 'claude-opus-4-6',           label: 'Claude Opus 4.6',    tier: 'powerful' },
  { id: 'claude-haiku-4-5-20251001', label: 'Claude Haiku 4.5',   tier: 'fast'     },
];

// ── GET /api/config ───────────────────────────────────────────────────────
configHandler.get('/', (_req, res) => {
  res.json({
    apiKeySet:    !!process.env.ANTHROPIC_API_KEY,
    models:       SUPPORTED_MODELS,
    defaultModel: 'claude-sonnet-4-6',
    version:      'v3',
    backendMode:  true,
    caps: {
      streaming:   true,
      toolUse:     true,
      persistence: true,
      snapshots:   true,
    },
  });
});

// ── POST /api/config/validate ─────────────────────────────────────────────
configHandler.post('/validate', async (req, res) => {
  const key =
    req.body?.apiKey ||
    req.headers['x-api-key'] ||
    process.env.ANTHROPIC_API_KEY;

  if (!key) return res.status(400).json({ valid: false, error: 'No API key provided' });

  try {
    const r = await fetch('https://api.anthropic.com/v1/models', {
      headers: { 'x-api-key': key, 'anthropic-version': '2023-06-01' },
    });
    if (r.ok) return res.json({ valid: true });
    const body = await r.json().catch(() => ({}));
    return res.json({ valid: false, error: body?.error?.message || `HTTP ${r.status}` });
  } catch (e) {
    return res.json({ valid: false, error: e.message });
  }
});
