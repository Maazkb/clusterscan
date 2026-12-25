"""FastAPI coordinator: split the PDF, queue pages, recover lost tasks, reassemble."""
import asyncio
import hashlib
import json
import threading
import time
import uuid
from contextlib import asynccontextmanager
from pathlib import Path

import pymupdf
from fastapi import FastAPI, HTTPException, Request
from fastapi.responses import FileResponse, PlainTextResponse

import common

r = common.connect()
STATIC = Path(__file__).parent / "static"
MAX_UPLOAD = 100 * 1024 * 1024


def recover_lost_tasks():
    """Re-queue pages held by workers whose lease (heartbeat) has expired."""
    for raw_id in r.smembers(common.WORKERS):
        worker_id = raw_id.decode()
        if r.exists(common.alive(worker_id)):
            continue
        held = common.processing(worker_id)
        for raw in r.lrange(held, 0, -1):
            task = json.loads(raw)
            job_id, index = task["job"], task["index"]
            attempts = r.hincrby(f"job:{job_id}:attempts", index, 1)
            if attempts >= common.MAX_ATTEMPTS:
                payload = json.dumps({"text": "", "seconds": 0, "worker": worker_id,
                                      "error": "worker died repeatedly on this page"})
                common.store_result(r, job_id, index, payload, 0)
                r.lrem(held, 1, raw)
            else:
                # Right end = next to be popped, so recovered pages go first.
                r.lmove(held, common.PENDING, "RIGHT", "RIGHT")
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
        "seconds": round(total_seconds, 3),
        "render_seconds": round(float(job.get("render_seconds", 0)), 3),
        "ocr_seconds": round(float(job.get("ocr_seconds", 0)), 3),
    }


@app.post("/api/jobs")
async def create_job(request: Request, name: str = "document.pdf"):
    """The request body is the raw PDF file."""
    created = common.now(r)
    pdf_bytes = await request.body()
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


@app.get("/")
def index():
    return FileResponse(STATIC / "index.html")
