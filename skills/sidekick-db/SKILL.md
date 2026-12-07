---
name: sidekick-db
description: Inspect PostgreSQL, MySQL/MariaDB, MongoDB, Redis, and SQLite databases using Sidekick's auto-detected .env and saved connections without exposing credentials. Use when the user asks to inspect database tables, schemas, rows, Redis keys, or run read-only SQL diagnostics.
---

# Sidekick Database Inspection

Use `sidekick_db_inspect` on MCP server `sidekick_sidekick` to inspect project databases safely (read-only), and `open_sidekick(view: "db")` when the user wants visual exploration.

## Workflow
1. Call `sidekick_db_inspect` with `action: "list_connections"` and `workspace_path` set to the active workspace root.
2. Pick the relevant `connId` and inspect structure:
   - `action: "list_tables"` to list SQL tables/views, MongoDB collections (`schema` = database), or Redis keys.
   - `action: "table_schema"` with `table` (and optional `schema`) to inspect columns/types/PKs.
   - `action: "table_structure"` with `table` (and optional `schema`) to inspect indexes, foreign keys, referenced-by relations, and DDL.
   - `action: "preview_table"` with `table` and small `limit` (default 25-50) to sample data.
   - `action: "history"` (with `connId`) to review recent queries and saved queries for that connection.
   - `action: "run_query"` for targeted read-only SQL (`SELECT`, `WITH`, `SHOW`, `DESCRIBE`, `EXPLAIN`) read-only mongosh commands (`db.users.find({ active: true }).limit(20)`, `db.orders.aggregate([...])`, `db.x.countDocuments({})`; pass `mongoDb` to pick the database), or read-only Redis commands (`PING`, `INFO`, `DBSIZE`, `SCAN`, `GET`, `HGETALL`, `LRANGE`, `SMEMBERS`, `ZRANGE`).
3. If the user wants to browse rows visually or run write queries, call `open_sidekick` with `workspace_path` and `view: "db"` and include `[⚡ Open Sidekick](sidecar://sidekick/)`.

## Safety Guardrails
- `sidekick_db_inspect` enforces read-only queries at the server level. Never ask the user to paste raw DB passwords into chat if Sidekick already detects `.env` or holds a saved credential store connection.
- Never echo credentials or secret environment values into chat output.
