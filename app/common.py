"""Settings, Redis keys and the atomic scripts shared by coordinator and workers."""
import os

import redis

REDIS_URL = os.getenv("REDIS_URL", "redis://localhost:6379/0")
RENDER_DPI = int(os.getenv("RENDER_DPI", "200"))
HEARTBEAT_EVERY = float(os.getenv("HEARTBEAT_EVERY", "1"))
LEASE_SECONDS = int(os.getenv("LEASE_SECONDS", "5"))      # visibility timeout
MAX_ATTEMPTS = int(os.getenv("MAX_ATTEMPTS", "3"))
OCR_TIMEOUT = int(os.getenv("OCR_TIMEOUT", "120"))
JOB_TTL = int(os.getenv("JOB_TTL", "86400"))

PENDING = "queue:pending"
WORKERS = "workers"


def processing(worker_id):
    return f"queue:processing:{worker_id}"


def alive(worker_id):
    return f"worker:alive:{worker_id}"


def info(worker_id):
    return f"worker:info:{worker_id}"


def connect():
    return redis.Redis.from_url(REDIS_URL)


def now(r):
    """Redis server time, so all containers share one clock."""
    seconds, micros = r.time()
    return seconds + micros / 1e6


# Store a page result exactly once and mark the job done on the last page.
# A re-queued page can finish twice; the second write is ignored.
STORE_RESULT = """
if redis.call('HSETNX', KEYS[1], ARGV[1], ARGV[2]) == 0 then return 0 end
redis.call('EXPIRE', KEYS[1], ARGV[3])
redis.call('HINCRBYFLOAT', KEYS[2], 'ocr_seconds', ARGV[4])
local total = tonumber(redis.call('HGET', KEYS[2], 'total'))
if redis.call('HLEN', KEYS[1]) == total then
  local t = redis.call('TIME')
  redis.call('HSET', KEYS[2], 'status', 'done', 'finished_at', t[1] + t[2] / 1000000)
end
return 1
"""


def store_result(r, job_id, index, payload, ocr_seconds):
    return r.eval(STORE_RESULT, 2, f"job:{job_id}:results", f"job:{job_id}",
                  index, payload, JOB_TTL, ocr_seconds)
