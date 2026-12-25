"""Run one PDF on 1, 2, 4 and 8 workers and write the speedup table and plot.

Usage (from the project folder, with the stack already up):
    python scripts/benchmark.py samples/sample.pdf
Options via environment: COUNTS=1,2,4,8  TRIALS=3  URL=http://localhost:8000
"""
import csv
import json
import os
import statistics
import subprocess
import sys
import time
import urllib.parse
import urllib.request
from pathlib import Path

URL = os.getenv("URL", "http://localhost:8000")
COUNTS = [int(n) for n in os.getenv("COUNTS", "1,2,4,8").split(",")]
TRIALS = int(os.getenv("TRIALS", "3"))


def api(path, data=None):
    with urllib.request.urlopen(urllib.request.Request(URL + path, data=data), timeout=60) as res:
        return json.load(res)


def scale(n):
    env = dict(os.environ, WORKERS=str(n))
    subprocess.run(["docker", "compose", "up", "-d", "worker"], env=env, check=True)


def wait_for_workers(n):
    deadline = time.time() + 90
    while time.time() < deadline:
        if sum(w["alive"] for w in api("/api/status")["workers"]) == n:
            return
        time.sleep(1)
    sys.exit(f"did not reach exactly {n} live workers")


def run(pdf):
    name = urllib.parse.quote(pdf.name)
    job = api(f"/api/jobs?name={name}", pdf.read_bytes())
    while job["status"] == "running":
        time.sleep(0.5)
        job = api(f"/api/jobs/{job['id']}")
    if job["status"] != "done":
        sys.exit(f"job failed: {job['error']}")
    bad = [p["page"] for p in job["pages"] if p["error"]]
    if bad or job["requeued"]:
        sys.exit(f"run is not clean (failed pages {bad}, re-queued {job['requeued']}); repeat it")
    return job


def main():
    if len(sys.argv) != 2:
        sys.exit(__doc__)
    pdf = Path(sys.argv[1])
    if 1 not in COUNTS:
        sys.exit("COUNTS must include 1, the serial baseline")
    rows = []
    for n in COUNTS:
        if os.getenv("NO_SCALE") != "1":
            scale(n)
        wait_for_workers(n)
        jobs = [run(pdf) for _ in range(TRIALS)]
        median = statistics.median(j["seconds"] for j in jobs)
        ocr = statistics.median(j["ocr_seconds"] for j in jobs)
        render = statistics.median(j["render_seconds"] for j in jobs)
        rows.append({"workers": n, "seconds": median, "render_seconds": render, "ocr_seconds": ocr})
        print(f"{n} workers: {median:.2f}s")

    base = next(row["seconds"] for row in rows if row["workers"] == 1)
    for row in rows:
        n = row["workers"]
        row["speedup"] = base / row["seconds"]
        row["efficiency"] = row["speedup"] / n
        # Karp-Flatt experimentally determined serial fraction
        row["serial_fraction"] = (1 / row["speedup"] - 1 / n) / (1 - 1 / n) if n > 1 else ""

    out = Path("results")
    out.mkdir(exist_ok=True)
    with open(out / "benchmark.csv", "w", newline="") as f:
        writer = csv.DictWriter(f, fieldnames=list(rows[0]))
        writer.writeheader()
        writer.writerows(rows)
    for row in rows:
        print(f"N={row['workers']}  S={row['speedup']:.2f}  E={row['efficiency']:.0%}")
    plot(rows, out)


def plot(rows, out):
    try:
        import matplotlib
        matplotlib.use("Agg")
        import matplotlib.pyplot as plt
    except ImportError:
        print("matplotlib not installed; CSV written, plot skipped")
        return
    ns = [row["workers"] for row in rows]
    fractions = [row["serial_fraction"] for row in rows if row["workers"] > 1]
    f = min(1, max(0, statistics.mean(fractions))) if fractions else 0
    fig, (a, b) = plt.subplots(1, 2, figsize=(11, 4))
    a.plot(ns, [row["speedup"] for row in rows], "o-", label="measured")
    a.plot(ns, [1 / (f + (1 - f) / n) for n in ns], "--", label=f"Amdahl (f={f:.2f})")
    a.plot(ns, ns, ":", label="ideal")
    a.set(xlabel="workers", ylabel="speedup", title="Speedup")
    a.legend()
    b.plot(ns, [row["efficiency"] for row in rows], "o-")
    b.set(xlabel="workers", ylabel="efficiency", title="Parallel efficiency", ylim=(0, 1.1))
    fig.tight_layout()
    fig.savefig(out / "benchmark.png", dpi=150)
    print("wrote results/benchmark.csv and results/benchmark.png")


if __name__ == "__main__":
    main()
