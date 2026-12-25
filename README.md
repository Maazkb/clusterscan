# ClusterScan

A parallel and distributed PDF to OCR engine (PDC course project, BNU).

## Run it

You need Docker Desktop (with Compose v2). From this folder:

    docker compose build
    docker compose up -d

Open http://localhost:8000. Upload a scanned PDF and watch the workers.

Choose the number of workers (default 4):

    WORKERS=8 docker compose up -d                  # Linux, macOS, WSL
    $env:WORKERS=8; docker compose up -d            # Windows PowerShell

Stop everything with `docker compose down`.

## Benchmark (1, 2, 4, 8 workers)

On the host, with the stack running and Python 3 installed:

    pip install pymupdf matplotlib
    python scripts/make_sample.py 40
    python scripts/benchmark.py samples/sample.pdf

Each worker count runs 3 times and the median is used. Output goes to
`results/benchmark.csv` and `results/benchmark.png`.

Each worker is limited to 1 CPU, so speedup flattens once the workers exceed the
cores given to Docker. Our results are from a machine with 8 physical cores.

## Fault tolerance demo

1. `WORKERS=4 docker compose up -d`
2. Upload a 40 page PDF.
3. While pages are processing: `docker stop clusterscan-worker-2`
4. After the 5 second lease expires, that worker disappears from the dashboard,
   its page is re-queued and the job still finishes with every page in order.
   The page count line shows how many pages were recovered.

Run `docker compose up -d` again to bring the worker back.

## How it works

    upload -> coordinator renders pages -> Redis pending queue -> workers (Tesseract)
                                                                     |
    ordered text <- coordinator sorts by page index <- Redis results-+

| PDC idea | Where in the code |
| --- | --- |
| Data decomposition (one task per page) | `decompose` in `app/coordinator.py` |
| Dynamic load balancing (idle workers pull) | `BLMOVE` loop in `app/worker.py` |
| Visibility timeout and heartbeat | `beat` in `worker.py`, `recover_lost_tasks` in `coordinator.py` |
| Idempotent results (no duplicate pages) | `STORE_RESULT` script in `app/common.py` |
| Order preserving aggregation | `get_text` in `app/coordinator.py` |
| Speedup, efficiency, Amdahl | `scripts/benchmark.py` and the dashboard |

## Serial baseline

To measure queue overhead, compare the 1 worker run with a plain serial run on
the same PDF inside a worker container:

    docker compose cp scripts/serial_baseline.py worker:/tmp/serial.py
    docker compose cp samples/sample.pdf worker:/tmp/sample.pdf
    docker compose exec worker python /tmp/serial.py /tmp/sample.pdf

## Limitations

- Redis and the coordinator are single points of failure.
- A coordinator restart during rendering leaves that job unfinished.
- English only.
