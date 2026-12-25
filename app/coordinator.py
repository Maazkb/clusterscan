"""FastAPI coordinator: split the PDF, queue pages, recover lost tasks, reassemble."""
import asyncio
import hashlib
import json
import os
import re
import threading
import time
import urllib.request
import uuid
from contextlib import asynccontextmanager
from datetime import datetime, timezone
from pathlib import Path
from typing import Optional

import pymupdf
from fastapi import FastAPI, HTTPException, Request
from fastapi.responses import FileResponse, JSONResponse, PlainTextResponse

import common

r = common.connect()
STATIC = Path(__file__).parent / "static"
MAX_UPLOAD = 100 * 1024 * 1024

LEADERBOARD_KEY = "clusterscan:leaderboard:browser-v1"
LEADERBOARD_VERSION = "browser-v1"
LEADERBOARD_ENV = "browser-wasm"
LEADERBOARD_DOC_ID = "356388c20333"
LEADERBOARD_PAGES = 10
LEADERBOARD_MAX_ENTRIES = 200
LEADERBOARD_RATE_LIMIT = 5
LEADERBOARD_RATE_WINDOW = 600
ALLOWED_CATEGORIES = {"Desktop", "Mobile", "Tablet", "Unknown"}


def recover_lost_tasks():
    """Re-queue pages held by workers whose lease (heartbeat) has expired."""
    for raw_id in r.smembers(common.WORKERS):
        worker_id = raw_id.decode()
        if r.exists(common.alive(worker_id)):
            continue
        held = common.processing(worker_id)
        while True:
            raw = r.lindex(held, -1)
            if raw is None:
                break
            task = json.loads(raw)
            job_id, index = task["job"], task["index"]
            attempts = r.hincrby(f"job:{job_id}:attempts", index, 1)
            r.expire(f"job:{job_id}:attempts", common.JOB_TTL)
            if attempts >= common.MAX_ATTEMPTS:
                payload = json.dumps({"text": "", "seconds": 0, "worker": worker_id,
                                      "error": "worker died repeatedly on this page"})
                if common.store_result(r, job_id, index, payload, 0):
                    r.hincrby(f"job:{job_id}", "failed_pages", 1)
                r.lrem(held, 1, raw)
            else:
                # Right end = next to be popped, so recovered pages go first.
                moved = r.lmove(held, common.PENDING, "RIGHT", "RIGHT")
                if moved is None:
                    break
                r.hincrby(f"job:{job_id}", "requeued", 1)
                print(f"re-queued page {index + 1} of {job_id} from {worker_id}", flush=True)
        r.srem(common.WORKERS, worker_id)
        r.delete(common.info(worker_id))


async def reaper():
    while True:
        try:
            await asyncio.to_thread(recover_lost_tasks)
        except Exception as exc:
            print("reaper error:", exc, flush=True)
        await asyncio.sleep(1)


@asynccontextmanager
async def lifespan(_app):
    task = asyncio.create_task(reaper())
    yield
    task.cancel()


app = FastAPI(title="ClusterScan", lifespan=lifespan)


def decompose(job_id, pdf_bytes):
    """Rasterize each page and queue it as soon as it is ready."""
    render_seconds = 0.0
    try:
        with pymupdf.open(stream=pdf_bytes, filetype="pdf") as doc:
            for index, page in enumerate(doc):
                started = time.perf_counter()
                pix = page.get_pixmap(dpi=common.RENDER_DPI, colorspace=pymupdf.csGRAY)
                png = pix.tobytes("png")
                render_seconds += time.perf_counter() - started
                r.set(f"page:{job_id}:{index}", png, ex=common.JOB_TTL)
                r.lpush(common.PENDING, json.dumps({"job": job_id, "index": index}))
                r.hset(f"job:{job_id}", "render_seconds", render_seconds)
    except Exception as exc:
        r.hset(f"job:{job_id}", mapping={"status": "failed", "error": str(exc)})


def live_workers():
    out = []
    for raw_id in sorted(r.smembers(common.WORKERS)):
        worker_id = raw_id.decode()
        data = {k.decode(): v.decode() for k, v in r.hgetall(common.info(worker_id)).items()}
        data["id"] = worker_id
        data["alive"] = bool(r.exists(common.alive(worker_id)))
        out.append(data)
    return out


def read_job(job_id):
    raw = r.hgetall(f"job:{job_id}")
    if not raw:
        raise HTTPException(404, "job not found")
    job = {k.decode(): v.decode() for k, v in raw.items()}
    done = r.hlen(f"job:{job_id}:results")
    end = float(job.get("finished_at") or common.now(r))
    total_seconds = end - float(job["created_at"])
    return {
        "id": job_id,
        "name": job["name"],
        "doc": job["doc"],
        "status": job["status"],
        "error": job.get("error"),
        "total": int(job["total"]),
        "done": done,
        "workers": int(job["workers"]),
        "requeued": int(job.get("requeued", 0)),
        "failed_pages": int(job.get("failed_pages", 0)),
        "seconds": round(total_seconds, 3),
        "render_seconds": round(float(job.get("render_seconds", 0)), 3),
        "ocr_seconds": round(float(job.get("ocr_seconds", 0)), 3),
    }


@app.post("/api/jobs")
async def create_job(request: Request, name: str = "document.pdf"):
    """The request body is the raw PDF file."""
    pdf_bytes = await request.body()
    created = common.now(r)
    if len(pdf_bytes) > MAX_UPLOAD:
        raise HTTPException(413, "PDF is larger than 100 MB")
    try:
        with pymupdf.open(stream=pdf_bytes, filetype="pdf") as doc:
            if doc.needs_pass:
                raise ValueError("password protected")
            total = doc.page_count
    except Exception as exc:
        raise HTTPException(400, f"not a readable PDF: {exc}")
    if total == 0:
        raise HTTPException(400, "PDF has no pages")
    job_id = uuid.uuid4().hex[:10]
    r.hset(f"job:{job_id}", mapping={
        "name": name, "doc": hashlib.sha256(pdf_bytes).hexdigest()[:12],
        "total": total, "status": "running", "created_at": created,
        "workers": sum(w["alive"] for w in live_workers()),
    })
    r.expire(f"job:{job_id}", common.JOB_TTL)
    r.lpush("jobs", job_id)
    r.ltrim("jobs", 0, 199)
    threading.Thread(target=decompose, args=(job_id, pdf_bytes), daemon=True).start()
    return read_job(job_id)


@app.get("/api/jobs/{job_id}")
def get_job(job_id: str):
    job = read_job(job_id)
    pages = []
    for key, value in r.hgetall(f"job:{job_id}:results").items():
        result = json.loads(value)
        pages.append({"page": int(key) + 1, "worker": result["worker"],
                      "seconds": round(result["seconds"], 3), "error": result["error"]})
    job["pages"] = sorted(pages, key=lambda p: p["page"])
    return job


@app.get("/api/jobs/{job_id}/text", response_class=PlainTextResponse)
def get_text(job_id: str):
    job = read_job(job_id)
    if job["status"] != "done":
        raise HTTPException(409, "job is not finished")
    results = r.hgetall(f"job:{job_id}:results")
    parts = []
    for index in range(job["total"]):          # original page order
        result = json.loads(results[str(index).encode()])
        body = f"[OCR FAILED: {result['error']}]" if result["error"] else result["text"].strip()
        parts.append(f"===== Page {index + 1} =====\n{body}\n")
    return "\n".join(parts)


@app.get("/api/status")
def status():
    jobs = []
    for raw_id in r.lrange("jobs", 0, -1):
        try:
            jobs.append(read_job(raw_id.decode()))
        except HTTPException:
            pass
    return {"queued": r.llen(common.PENDING), "workers": live_workers(), "jobs": jobs}


def _upstash_config():
    url = os.getenv("UPSTASH_REDIS_REST_URL") or os.getenv("KV_REST_API_URL")
    token = os.getenv("UPSTASH_REDIS_REST_TOKEN") or os.getenv("KV_REST_API_TOKEN")
    if url and token:
        return url.rstrip("/"), token
    return None


def _upstash_cmd(cfg, args):
    url, token = cfg
    req = urllib.request.Request(
        url,
        data=json.dumps(args).encode("utf-8"),
        headers={"Authorization": f"Bearer {token}", "Content-Type": "application/json"},
        method="POST",
    )
    with urllib.request.urlopen(req, timeout=10) as resp:
        data = json.loads(resp.read().decode("utf-8"))
    if "error" in data and data["error"]:
        raise RuntimeError(data["error"])
    return data.get("result")


def _clean_text(val, max_len, fallback="Unavailable"):
    if not isinstance(val, str):
        return fallback
    cleaned = re.sub(r"[\x00-\x1f\x7f]", "", val).strip()[:max_len]
    return cleaned or fallback


def _validate_leaderboard_payload(body):
    if not isinstance(body, dict):
        raise HTTPException(400, "Invalid JSON payload.")
    if body.get("execution_env") != LEADERBOARD_ENV:
        raise HTTPException(400, f"Unsupported execution_env; expected '{LEADERBOARD_ENV}'.")
    if body.get("benchmark_version") != LEADERBOARD_VERSION:
        raise HTTPException(400, f"Unsupported benchmark_version; expected '{LEADERBOARD_VERSION}'.")
    if body.get("doc_id") != LEADERBOARD_DOC_ID:
        raise HTTPException(400, "Unrecognized benchmark document identifier.")
    if body.get("pages") != LEADERBOARD_PAGES:
        raise HTTPException(400, f"Expected {LEADERBOARD_PAGES} pages.")

    workers = body.get("workers")
    if not isinstance(workers, int) or isinstance(workers, bool) or not (1 <= workers <= 16):
        raise HTTPException(400, "workers must be an integer between 1 and 16.")

    try:
        total_seconds = float(body["total_seconds"])
        render_seconds = float(body["render_seconds"])
        ocr_seconds = float(body["ocr_seconds"])
    except (KeyError, TypeError, ValueError):
        raise HTTPException(400, "Timing fields must be numeric.")

    if not (0.5 <= total_seconds <= 600):
        raise HTTPException(400, "total_seconds must be between 0.5 and 600.")
    if not (0.01 <= render_seconds <= 300):
        raise HTTPException(400, "render_seconds must be between 0.01 and 300.")
    if not (0.2 <= ocr_seconds <= 2400):
        raise HTTPException(400, "ocr_seconds must be between 0.2 and 2400.")
    if ocr_seconds > total_seconds * workers * 1.6 + 2:
        raise HTTPException(400, "ocr_seconds is inconsistent with total_seconds and worker count.")

    markers = body.get("markers_verified")
    if not isinstance(markers, int) or isinstance(markers, bool) or not (8 <= markers <= LEADERBOARD_PAGES):
        raise HTTPException(400, "OCR integrity check failed (markers_verified must be 8..10).")

    logical_cores = body.get("logical_cores")
    if logical_cores in ("", None):
        logical_cores = None
    elif not isinstance(logical_cores, int) or isinstance(logical_cores, bool) or not (1 <= logical_cores <= 256):
        raise HTTPException(400, "logical_cores must be an integer between 1 and 256.")

    device_memory_gb = body.get("device_memory_gb")
    if device_memory_gb in ("", None):
        device_memory_gb = None
    else:
        try:
            mem = float(device_memory_gb)
        except (TypeError, ValueError):
            raise HTTPException(400, "device_memory_gb must be numeric.")
        if not (0.25 <= mem <= 512):
            raise HTTPException(400, "device_memory_gb must be between 0.25 and 512.")
        device_memory_gb = round(mem, 2)

    category = body.get("device_category")
    if category not in ALLOWED_CATEGORIES:
        category = "Unknown"

    return {
        "id": uuid.uuid4().hex[:12],
        "created_at": datetime.now(timezone.utc).isoformat(),
        "execution_env": LEADERBOARD_ENV,
        "benchmark_version": LEADERBOARD_VERSION,
        "doc_id": LEADERBOARD_DOC_ID,
        "pages": LEADERBOARD_PAGES,
        "workers": workers,
        "total_seconds": round(total_seconds, 3),
        "render_seconds": round(render_seconds, 3),
        "ocr_seconds": round(ocr_seconds, 3),
        "throughput_pps": round(LEADERBOARD_PAGES / total_seconds, 3),
        "markers_verified": markers,
        "device_label": _clean_text(body.get("device_label"), 48, ""),
        "device_category": category,
        "os": _clean_text(body.get("os"), 48, "Unknown"),
        "browser": _clean_text(body.get("browser"), 48, "Unknown"),
        "architecture": _clean_text(body.get("architecture"), 32, "Unavailable"),
        "logical_cores": logical_cores,
        "device_memory_gb": device_memory_gb,
    }


def _summarize_leaderboard(entries):
    if not entries:
        return {"count": 0, "fastest_seconds": None, "highest_pps": None, "median_seconds": None}
    times = sorted(e["total_seconds"] for e in entries)
    mid = len(times) // 2
    median = times[mid] if len(times) % 2 else (times[mid - 1] + times[mid]) / 2
    return {
        "count": len(entries),
        "fastest_seconds": round(times[0], 3),
        "highest_pps": round(entries[0]["throughput_pps"], 3),
        "median_seconds": round(median, 3),
    }


@app.get("/api/leaderboard")
def get_leaderboard(device_category: Optional[str] = None, workers: Optional[int] = None):
    cfg = _upstash_config()
    if cfg:
        raw_list = _upstash_cmd(cfg, ["LRANGE", LEADERBOARD_KEY, 0, LEADERBOARD_MAX_ENTRIES - 1]) or []
        storage = "upstash"
    else:
        raw_list = [raw.decode("utf-8") for raw in r.lrange(LEADERBOARD_KEY, 0, LEADERBOARD_MAX_ENTRIES - 1)]
        storage = "redis"

    entries = []
    for item in raw_list:
        try:
            entries.append(json.loads(item))
        except Exception:
            pass

    if device_category in ALLOWED_CATEGORIES:
        entries = [e for e in entries if e.get("device_category") == device_category]
    if workers is not None:
        entries = [e for e in entries if e.get("workers") == workers]

    entries.sort(key=lambda e: (-e.get("throughput_pps", 0), e.get("total_seconds", 9999)))
    return {
        "ok": True,
        "storage": storage,
        "execution_env": LEADERBOARD_ENV,
        "benchmark_version": LEADERBOARD_VERSION,
        "doc_id": LEADERBOARD_DOC_ID,
        "pages": LEADERBOARD_PAGES,
        "summary": _summarize_leaderboard(entries),
        "entries": entries,
    }


@app.post("/api/leaderboard")
async def post_leaderboard(request: Request):
    raw_body = await request.body()
    if len(raw_body) > 4096:
        raise HTTPException(413, "Submission payload too large.")

    ip = request.headers.get("x-forwarded-for", "").split(",")[0].strip() or (
        request.client.host if request.client else "unknown"
    )
    rl_key = f"clusterscan:rl:lb:{hashlib.sha256(ip.encode('utf-8')).hexdigest()[:16]}"
    cfg = _upstash_config()
    if cfg:
        count = _upstash_cmd(cfg, ["INCR", rl_key])
        if count == 1:
            _upstash_cmd(cfg, ["EXPIRE", rl_key, LEADERBOARD_RATE_WINDOW])
        storage = "upstash"
    else:
        count = r.incr(rl_key)
        if count == 1:
            r.expire(rl_key, LEADERBOARD_RATE_WINDOW)
        storage = "redis"

    if count > LEADERBOARD_RATE_LIMIT:
        raise HTTPException(429, "Rate limit exceeded. Wait a few minutes before submitting again.")

    try:
        body = json.loads(raw_body.decode("utf-8"))
    except Exception:
        raise HTTPException(400, "Malformed JSON body.")

    entry = _validate_leaderboard_payload(body)
    encoded = json.dumps(entry)
    if cfg:
        _upstash_cmd(cfg, ["LPUSH", LEADERBOARD_KEY, encoded])
        _upstash_cmd(cfg, ["LTRIM", LEADERBOARD_KEY, 0, LEADERBOARD_MAX_ENTRIES - 1])
    else:
        r.lpush(LEADERBOARD_KEY, encoded)
        r.ltrim(LEADERBOARD_KEY, 0, LEADERBOARD_MAX_ENTRIES - 1)

    return JSONResponse({"ok": True, "storage": storage, "entry": entry}, status_code=201)


@app.get("/")
def index():
    return FileResponse(STATIC / "index.html")


@app.get("/styles.css")
def styles_css():
    return FileResponse(STATIC / "styles.css", media_type="text/css")


@app.get("/app.js")
def app_js():
    return FileResponse(STATIC / "app.js", media_type="application/javascript")


@app.get("/benchmark-sample.pdf")
def benchmark_sample_pdf():
    return FileResponse(STATIC / "benchmark-sample.pdf", media_type="application/pdf")
