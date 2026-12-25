"""OCR worker: pull one page task, run Tesseract, publish the text."""
import io
import json
import os
import signal
import socket
import threading
import time
import uuid

# One Tesseract process must use one core, otherwise the speedup numbers are meaningless.
os.environ["OMP_THREAD_LIMIT"] = "1"

import pytesseract
from PIL import Image

import common

WORKER_ID = f"{socket.gethostname()}-{uuid.uuid4().hex[:4]}"


def beat(r):
    r.set(common.alive(WORKER_ID), 1, ex=common.LEASE_SECONDS)
    r.sadd(common.WORKERS, WORKER_ID)


def heartbeat_loop():
    r = common.connect()
    while True:
        try:
            beat(r)
        except Exception as exc:
            print("heartbeat failed:", exc, flush=True)
        time.sleep(common.HEARTBEAT_EVERY)


def set_state(r, state, page="", job=""):
    r.hset(common.info(WORKER_ID), mapping={"state": state, "page": page, "job": job})


def handle(r, raw):
    task = json.loads(raw)
    job_id, index = task["job"], task["index"]
    png = r.get(f"page:{job_id}:{index}")
    if png is None:          # already completed by someone else, or expired
        return
    set_state(r, "busy", index + 1, job_id)
    started = time.perf_counter()
    try:
        text = pytesseract.image_to_string(Image.open(io.BytesIO(png)),
                                           timeout=common.OCR_TIMEOUT)
        error = None
    except Exception as exc:
        text, error = "", str(exc)
    elapsed = time.perf_counter() - started

    if error:
        attempts = r.hincrby(f"job:{job_id}:attempts", index, 1)
        r.expire(f"job:{job_id}:attempts", common.JOB_TTL)
        if attempts < common.MAX_ATTEMPTS:
            r.lpush(common.PENDING, raw)
            return
    payload = json.dumps({"text": text, "seconds": elapsed,
                          "worker": WORKER_ID, "error": error})
    if common.store_result(r, job_id, index, payload, elapsed):
        if error:
            r.hincrby(f"job:{job_id}", "failed_pages", 1)
        else:
            r.hincrby(common.info(WORKER_ID), "pages_done", 1)
    r.delete(f"page:{job_id}:{index}")


def main():
    # Exit at once on "docker stop", like a crash. The coordinator recovers the page.
    signal.signal(signal.SIGTERM, lambda *_: os._exit(0))
    r = common.connect()
    while True:
        try:
            r.ping()
            break
        except Exception:
            time.sleep(1)
    beat(r)                  # be registered before taking any task
    threading.Thread(target=heartbeat_loop, daemon=True).start()
    mine = common.processing(WORKER_ID)
    set_state(r, "idle")
    print(f"worker {WORKER_ID} ready", flush=True)
    while True:
        try:
            # Atomic move: the task is never outside both queues.
            raw = r.blmove(common.PENDING, mine, 1, "RIGHT", "LEFT")
            if raw is None:
                continue
            try:
                handle(r, raw)
            finally:
                r.lrem(mine, 1, raw)     # acknowledge
                set_state(r, "idle")
        except Exception as exc:
            print("worker error:", exc, flush=True)
            time.sleep(1)


if __name__ == "__main__":
    main()
