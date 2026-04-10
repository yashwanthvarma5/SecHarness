# SecHarness — Frontend

A single-file research workstation UI (`secharness-v3.html`).

## Standalone use

Open `secharness-v3.html` directly in any browser. Enter your Anthropic API key in the setup modal — requests go directly to `api.anthropic.com` from the browser.

## With backend

Start the backend (`cd ../backend && npm start`) and open `http://localhost:3000`. The backend serves this file with a patch injected that routes all API calls server-side and enables real tool execution.

## Keyboard shortcuts

| Shortcut | Action |
|---|---|
| `Enter` | Send message |
| `Shift+Enter` | New line |
| `Ctrl+S` | Snapshot session |
| `Ctrl+E` | Export JSON |
| `Ctrl+L` | Clear chat |
| `Ctrl+N` | New session |
| `Ctrl+T` | Toggle all permissions |
| `Ctrl+P` | Toggle agent plan |
| `Ctrl+/` | Show all shortcuts |
| `Esc` | Close modal |
