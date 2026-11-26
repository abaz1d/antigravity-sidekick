# RAM benchmark results (single run, 16 GB MacBook, 2026-11-23)

Median RSS (MB) over ~5 minutes of use. Raw data: `results/*.json`.

| Side | Component | Median | Peak |
|---|---|---|---|
| A (without plugin) | pgAdmin | 1,366 | 2,268 |
| | Termius | 723 | 780 |
| | Postman | 525 | 725 |
| | WireGuard (app + extension) | 96 | 105 |
| | **Total** | **~2,710** | |
| B (plugin) | Sidekick (5 processes) | 226 | 254 |
| | Antigravity Desktop increase (b2 − b0) | +262 | +926 |
| | WireGuard extension | 24 | 24 |
| | **Total** | **~512** | ~1,200 |

Median difference ≈ 2.2 GB (≈ 80% lower). Even comparing Side B's peak against Side A's median, Side B remains smaller.

## Limitations
- Antigravity's RSS increase includes unrelated host activity (this agent conversation, ±400 MB fluctuation between phases without Sidekick). Sidekick's own 226 MB process footprint is the most reliable figure.
- Antigravity IDE was only open in phase A and was not directly compared in this table.
- Docker was not measured (not installed on the test machine).
- Sidekick also includes Explorer/Git/Search, which had no counterpart on Side A.
- Single run with manual, non-identical workflows; pgAdmin on Side A held ~1.3M rows in memory during the test.
- Repeat 2–3 times on target hardware before generalizing.

## Re-check: idle, plugin on, after restarting apps (c0)

Only Antigravity Desktop (this conversation) open, no other apps. Median of 12 samples.

| Group | b0 (before use) | b2 (used) | c0 (idle, restarted) |
|---|---|---|---|
| Sidekick own processes | 124 MB (2p) | 226 MB (5p) | 203 MB (3p) |
| Antigravity Desktop | 1,890 MB | 2,152 MB | 1,918 MB |
| WireGuard extension | 22 MB | 24 MB | 24 MB |

- Use adds only ~20 MB to Sidekick's own processes (203 -> 226); most of its cost is a fixed idle cost (the menu bar helper is the 3rd process, ~70 MB).
- Antigravity increase from idle to used: +262 MB (vs b0) and +234 MB (vs c0). Consistent, so the conclusion (~0.5 GB vs ~2.7 GB) still holds.
- Side A was not re-measured.

## Antigravity Desktop: plugin off vs on (idle, same conditions)

| | Desktop | Sidekick | Total |
|---|---|---|---|
| d0 plugin off | 1,885 MB (13p) | 0 | 1,885 MB |
| c0 plugin on, idle | 1,918 MB (14p) | 203 MB (3p) | 2,121 MB (+236 MB, ~12%) |
| b2 plugin on, used | 2,152 MB (17p) | 226 MB (5p) | 2,378 MB (+493 MB, ~26%) |

Desktop itself differs only +33 MB between off and on idle; nearly all of the plugin's cost is Sidekick's own processes. b2 was a separate session (less controlled). "System used" was not comparable across runs (7.9 GB vs 8.1 GB, background noise).
