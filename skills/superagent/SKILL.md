---
name: superagent
description: Reference for the superagent CLI on PATH - coordinated task state (list, status, result, cancel) and a shell fallback for device and session reads. Use when you need task details or want to script a lookup; for device and session inspection prefer the superagent_devices and superagent_sessions tools.
---

# superagent CLI

The `superagent` CLI on `PATH` reads the same center state as your tools. Routing rules, link formats (`sa-file://`, `sa-port://`) and when to create tasks are in your system prompt; this file only lists the commands.

## Task state

- `superagent tasks [--status STATUS] [--archived] [--q TEXT]` — list coordinated tasks, optionally filtered.
- `superagent status <taskId>` — one task's dispatches, bindings, reports and timeline.
- `superagent result <taskId>` — one task's summary.
- `superagent cancel <taskId>` — cancel an in-flight task. Do this only when the user asks; inside the routing flow use `superagent_route` with `cancelTask`.

## Devices and sessions (fallback)

Prefer `superagent_devices` and `superagent_sessions`. Use these when you need the raw output in a shell pipeline:

- `superagent workers` — registered workers and online state.
- `superagent catalog` — device → plugin → capabilities and authorized workspace (`contexts`) tree.
- `superagent sessions <workerId> <workspace> [--refresh]` — native sessions, newest first (`sessionId`, `updatedAt`, `sizeBytes`, `title`, `resumable`); `--refresh` asks the worker for live state.
- `superagent session <workerId> <workspace> <sessionId> [--tail] [--offset N] [--limit N]` — a redacted transcript excerpt; `--tail` returns the latest turns, `--offset`/`--limit` page through older bytes.
