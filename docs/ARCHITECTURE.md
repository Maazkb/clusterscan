# ClusterScan Architecture

ClusterScan combines a containerized parallel OCR engine (**Docker Cluster Mode**) with a client-side WebAssembly benchmarking platform (**Cross-Device Mode**). Both share a single static frontend in `app/static/` while keeping their execution environments and results strictly separate.

---

## System Diagram

```mermaid
flowchart LR
  subgraph Client["Visitor Browser (app/static/)"]
    UI["Unified Dashboard (HTML/CSS/JS)"]
    WASM["PDF.js + N Tesseract.js Web Workers"]
  end

  subgraph Vercel["Vercel Serverless (Public Hosting)"]
    VAPI["api/leaderboard.js (Node.js)"]
    Upstash["Upstash Redis (REST)"]
  end

  subgraph Docker["Local Docker Compose Stack"]
    Coord["FastAPI Coordinator (PyMuPDF + Reaper)"]
    Redis["Redis 7"]
    W1["Worker 1..N (Tesseract, 1 CPU)"]
  end

  UI -->|"Browser Benchmark"| WASM
  WASM -->|"POST /api/leaderboard"| VAPI
  VAPI --> Upstash

  UI -->|"POST /api/jobs (local)"| Coord
  Coord -->|"LPUSH / SET page PNGs"| Redis
  Redis <-->|"BLMOVE / STORE_RESULT"| W1
  Coord -->|"GET/POST /api/leaderboard (local)"| Redis
```

---

## Execution Modes

### 1. Docker Cluster Mode (`docker-native`)
- **Coordinator (`app/coordinator.py`):** Accepts raw PDF uploads (`POST /api/jobs`), validates page count with PyMuPDF, renders pages sequentially at `RENDER_DPI` (default `200` DPI grayscale PNG) in a background thread, pushes tasks onto Redis `queue:pending`, runs a 1-second `reaper` loop (`recover_lost_tasks`), and assembles ordered plain text (`GET /api/jobs/{id}/text`).
- **Workers (`app/worker.py`):** Run as scaled Docker replicas (`cpus: 1`, `OMP_THREAD_LIMIT=1`). Each worker renews a 5-second lease key (`worker:alive:{id}`) every 1 second and atomically pulls tasks via `BLMOVE queue:pending queue:processing:{id} RIGHT LEFT`.
- **Idempotency (`app/common.py`):** The `STORE_RESULT` Lua script uses `HSETNX` so a re-queued page that finishes twice is recorded only once. When `HLEN job:{id}:results == total`, Redis stamps `finished_at` using Redis server `TIME` and marks `status = "done"`.

### 2. Cross-Device Browser Mode (`browser-wasm`)
- **Standard Workload:** Deterministic 10-page scanned-style PDF (`app/static/benchmark-sample.pdf`, `doc_id: 356388c20333`) generated via `scripts/make_sample.py 10` (2 cycles of `dense, table, dense, sparse, blank`).
- **Untimed Preload:** PDF.js, Tesseract.js WASM, `eng.traineddata`, and the PDF bytes are loaded and initialized before `performance.now()` starts, preventing network latency from skewing CPU measurements.
- **Parallel Pull Queue:** PDF.js renders pages to PNG blobs while `N` Tesseract.js Web Workers dynamically pull rendered pages (capped safely for mobile vs. desktop). Each page is checked for `MARKER PAGE <n>` to verify genuine OCR execution.
- **Public Leaderboard (`api/leaderboard.js` / `app/coordinator.py`):** Validates payload ranges, `doc_id`, `markers_verified >= 8`, computes `throughput_pps = pages / total_seconds` server-side, and enforces per-IP rate limiting (5 submissions / 10 min).

---

## Redis Key Schema

| Key | Type | TTL | Purpose |
| --- | --- | --- | --- |
| `queue:pending` | List | None | Pending page tasks (`{"job", "index"}`) |
| `queue:processing:{worker_id}` | List | None | In-flight task held by a worker |
| `workers` | Set | None | Registered worker IDs |
| `worker:alive:{worker_id}` | String | `LEASE_SECONDS` (5s) | Heartbeat lease key |
| `worker:info:{worker_id}` | Hash | Deleted on reap | Worker state (`idle`/`busy`), current page/job, `pages_done` |
| `jobs` | List | None (trimmed to 200) | Recent job IDs |
| `job:{job_id}` | Hash | `JOB_TTL` (24h) | Job metadata, timings, status, `requeued`, `failed_pages` |
| `job:{job_id}:results` | Hash | `JOB_TTL` (24h) | Per-page JSON results keyed by 0-based page index |
| `job:{job_id}:attempts` | Hash | `JOB_TTL` (24h) | Retry counter per page index (max `MAX_ATTEMPTS = 3`) |
| `page:{job_id}:{index}` | String | `JOB_TTL` (deleted after OCR) | Rendered grayscale PNG bytes |
| `clusterscan:leaderboard:browser-v1` | List | None (trimmed to 200) | Public Browser WASM benchmark submissions |
| `clusterscan:rl:lb:{ip_hash}` | String | `600s` | Per-IP leaderboard submission rate limit counter |

---

## HTTP API Reference

| Endpoint | Method | Availability | Description |
| --- | --- | --- | --- |
| `/` | `GET` | Docker & Vercel | Unified dashboard UI |
| `/benchmark-sample.pdf` | `GET` | Docker & Vercel | Standardized 10-page browser benchmark PDF |
| `/api/leaderboard` | `GET` | Docker & Vercel | List sorted browser benchmark entries (`?device_category=...&workers=...`) |
| `/api/leaderboard` | `POST` | Docker & Vercel | Validate and store a verified browser benchmark submission |
| `/api/status` | `GET` | Docker only | Live queue depth, Docker worker pool state, and recent jobs |
| `/api/jobs?name=...` | `POST` | Docker only | Upload raw PDF bytes and start a distributed OCR job |
| `/api/jobs/{job_id}` | `GET` | Docker only | Job summary and per-page completion details |
| `/api/jobs/{job_id}/text` | `GET` | Docker only | Reassembled plain-text OCR output in original page order |

---

## Performance Metrics

- **Throughput:** $\text{pages} / T_N$ (pages per second)
- **Speedup:** $S_N = T_1 / T_N$
- **Parallel Efficiency:** $E_N = S_N / N$
- **Karp-Flatt Serial Fraction:** $f_N = (1/S_N - 1/N) / (1 - 1/N)$ for $N > 1$
- **Amdahl Curve:** $S_{\text{Amdahl}}(N) = 1 / (f + (1 - f)/N)$ using mean $f$
