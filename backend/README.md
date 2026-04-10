# SecHarness — Backend

Express server that proxies the Anthropic API, executes real tools in a sandboxed environment, and persists sessions to disk.

## Quick Start

```bash
npm install
cp .env.example .env     # set ANTHROPIC_API_KEY
npm start                # http://localhost:3000
```

The server serves `../frontend/secharness-v3.html` automatically with the backend patch injected. No need to copy the file.

## API

| Method | Path | Description |
|---|---|---|
| `POST` | `/api/chat` | Anthropic proxy with agentic tool-use loop |
| `POST` | `/api/tools/exec` | Sandboxed tool execution |
| `GET` | `/api/sessions` | List sessions |
| `GET` | `/api/sessions/:id` | Full session |
| `POST` | `/api/sessions` | Create / upsert session |
| `POST` | `/api/sessions/:id/message` | Append message |
| `POST` | `/api/sessions/:id/snapshot` | Save snapshot |
| `GET` | `/api/sessions/:id/snapshots` | List snapshots |
| `DELETE` | `/api/sessions/:id` | Delete session |
| `GET` | `/api/config` | Server config |
| `POST` | `/api/config/validate` | Validate API key |
| `GET` | `/health` | Health check |

## Tools

| Tool | Permission toggle | Description |
|---|---|---|
| `bash` | BashTool | Shell command, 30 s timeout, restricted PATH |
| `file_read` | FileReadTool | Read from `workspace/<sessionId>/` |
| `file_write` | FileEditTool | Write to `workspace/<sessionId>/` |
| `file_list` | FileReadTool | List workspace files |
| `network_probe` | NetworkTool | HTTP HEAD probe |

## Environment Variables

| Variable | Default | Description |
|---|---|---|
| `ANTHROPIC_API_KEY` | — | Required |
| `PORT` | `3000` | Server port |
| `MAX_TOKENS` | `4096` | Max tokens per response |
| `BASH_TIMEOUT_MS` | `30000` | Bash execution timeout |
| `NETWORK_TIMEOUT_MS` | `10000` | Network probe timeout |
