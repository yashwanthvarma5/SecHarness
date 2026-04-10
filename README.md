# SecHarness — Local AI Research Workstation

A local-first security research agent built on the [claw-code](https://github.com/instructkr/claw-code) Python harness architecture. Gives security researchers a transparent, controllable AI agent workstation with no telemetry, no frustration regex, no surprise session resets.

---

## Why this exists

In April 2026, Claude Code started blocking legitimate security research mid-session with no warning, resetting conversations when content was flagged, and logging user frustration via regex. SecHarness solves this by running the agent harness locally — you control every permission, every tool, every session.

---

## What's inside

```
secharness/
├── frontend/
│   └── secharness-v3.html     # Standalone UI — open directly in browser
│                               # or serve via the backend for full features
└── backend/
    ├── src/
    │   ├── server.js           # Express server
    │   └── routes/
    │       ├── chat.js         # Anthropic proxy + agentic tool-use loop
    │       ├── tools.js        # Sandboxed bash / file / network execution
    │       ├── sessions.js     # Session persistence to disk
    │       ├── config.js       # Server config + API key validation
    │       └── frontend.js     # Serves patched frontend HTML
    ├── public/                 # Optional: copy frontend here instead of frontend/
    ├── .env.example
    └── package.json
```

---

## Two ways to run

### Option A — Standalone frontend (no backend needed)

Open `frontend/secharness-v3.html` directly in your browser. Enter your Anthropic API key in the setup modal. Everything runs in-browser — no server, no install.

**Limitations:** API key stored in browser memory, sessions lost on refresh, tool execution is demo-only.

### Option B — With backend (full features)

The backend adds: server-side API key (never touches the browser), real sandboxed tool execution, persistent sessions, and the agentic tool-use loop.

```bash
cd backend
npm install
cp .env.example .env
# Edit .env → set ANTHROPIC_API_KEY=sk-ant-...
npm start
# Open http://localhost:3000
```

The server automatically serves the frontend from `../frontend/secharness-v3.html` with the backend patch injected.

---

## Features

**UI**
- Split layout: chat left, agent activity right
- 5 right-panel tabs: Tools, Timeline, Cost, Sysmon, Export
- Agent plan panel (auto-generated, collapsible)
- Real-time token + cost dashboard with per-request breakdown
- Latency sparkline chart
- Session snapshots with restore
- Search + filter in Tools and Timeline panels
- Tool failure diagnostics with retry button
- Environment profile indicator
- Keyboard shortcuts (`Ctrl+/` for help)
- Session export: JSON, Markdown, timeline, replay prompt
- Session import

**Backend**
- Anthropic API proxy — key never sent to browser
- Agentic tool-use loop — model can call tools autonomously (up to 4 turns)
- Real bash execution in sandboxed server workspace (30 s timeout, blocklist)
- File read/write sandboxed to `workspace/<sessionId>/`
- HTTP network probe
- Session + snapshot persistence to `data/sessions/*.json`
- SSE streaming ready

**Security model**
- Bash blocklist: `sudo`, `rm -rf /`, `dd to block devices`, fork bombs, encoded injection
- Destructive commands (`rm`, `shred`, `truncate`) gated behind explicit UI toggle
- File ops sandboxed — path traversal blocked at server
- Network probe limited to HTTP HEAD, 10 s timeout
- Zero telemetry, zero frustration detection

---

## Context modes

Switch between research contexts in the UI — each loads an appropriate system prompt:

| Mode | Use case |
|---|---|
| `VULN` | Vulnerability research, CVE analysis, PoC development |
| `MALWARE` | Malware analysis, IoC extraction, sandbox work |
| `PENTEST` | Authorized penetration testing |
| `REV-ENG` | Reverse engineering, disassembly, deobfuscation |
| `CTF` | Capture the Flag challenges |
| `CRYPTO` | Cryptographic protocol and implementation analysis |

---

## Built on

- [claw-code](https://github.com/instructkr/claw-code) — Python clean-room port of Claude Code's agent harness architecture (permission model, execution registry, session management)
- [Anthropic API](https://docs.anthropic.com) — claude-sonnet-4-6 / claude-opus-4-6 / claude-haiku-4-5
- Express.js, IBM Plex Mono

---

## Requirements

- Node.js 18+ (backend)
- Any modern browser (frontend)
- Anthropic API key
