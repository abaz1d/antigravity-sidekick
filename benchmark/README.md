# RAM benchmark: Sidekick vs aplikasi terpisah

Pertanyaan: apakah memakai Sidekick (di dalam Antigravity) lebih hemat RAM daripada membuka Postman + Termius + pgAdmin + WireGuard (+ Docker) terpisah, **saat dipakai sungguhan**?

## Skenario

| Fase | Label | Kondisi |
|---|---|---|
| A0 | `a0-baseline-no-plugin` | Plugin Sidekick **dinonaktifkan**; Antigravity saja |
| A1 | `a1-apps-launched` | Postman, Termius, WireGuard, pgAdmin 4 baru dibuka (idle) |
| A2 | `a2-apps-used` | Use case di bawah dijalankan di tiap app, app dibiarkan terbuka |
| B0 | `b0-plugin-on` | Semua app ditutup, plugin **diaktifkan**, panel Sidekick belum dibuka |
| B1 | `b1-sidekick-opened` | Sidekick dibuka (Explorer) |
| B2 | `b2-sidekick-used` | Use case yang sama dijalankan lewat Sidekick |

Docker: tidak terpasang; pakai angka rata-rata dari internet (lihat bawah), tidak diukur.

## Use case (sama di kedua sisi)

1. **API**: `GET https://httpbin.org/get` 3x + `POST https://httpbin.org/post` 1x (Postman vs Sidekick API Client).
2. **DB**: konek ke Postgres 17 lokal, lihat daftar tabel, jalankan `SELECT 1` dan `SELECT now()` (pgAdmin vs Sidekick Database Monitor). Server Postgres dihidupkan user; kredensial tidak dipegang agent.
3. **Terminal/SSH**: buka sesi ke 1 host SSH test, jalankan `uname -a`, `ls` (Termius vs Sidekick Hosts + Terminal).
4. **VPN**: hanya buka app / view VPN (tanpa menyalakan tunnel).
5. **Explorer/Git/Search** (hanya Sidekick; app pembandingnya = editor yang sudah ada di Antigravity, jadi tidak ditagih ke sisi A).

## Cara jalan

```bash
node benchmark/run.mjs snapshot <label>   # median 5 sampel
node benchmark/run.mjs apps up|down
node benchmark/run.mjs report
```

**Biaya sisi A** = grup `postman + termius + wireguard + pgadmin` di A2 (+ Docker dari data internet).
**Biaya sisi B** = grup `sidekick` + (B2 − B0 pada `antigravity_*`).

## Referensi Docker Desktop (data internet, tidak diukur)

- Idle tanpa Resource Saver: ±1,5–3,5 GB (VM Linux).
- Dengan Resource Saver, tanpa container: mendekati 0–200 MB sampai ada container.
- Sidekick hanya antarmuka ke Docker; daemon/VM tetap jalan di kedua sisi, jadi **tidak menambah penghematan nyata**.

## Batasan

- RSS menghitung ganda memori bersama; `system used` dicatat sebagai pembanding kasar.
- UI Sidekick berjalan di renderer Antigravity (terlihat sebagai kenaikan `antigravity_*`, bisa tercampur aktivitas lain).
- Server Postgres tidak dihitung (sama di kedua sisi).
- Satu kali jalan = indikatif; ulang bila hasilnya tipis.
