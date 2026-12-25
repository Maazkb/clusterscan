# Security Policy

## Reporting a Vulnerability

If you discover a security vulnerability in ClusterScan, please **do not** disclose it publicly in an issue before maintainers have had a chance to review it.

Instead, report it via GitHub's private vulnerability reporting feature (Security Advisories) on `https://github.com/Maazkb/clusterscan`, or contact the repository owner directly. Please include:

- A description of the vulnerability and its potential impact
- Steps to reproduce or a proof-of-concept
- Any suggested remediation

## Security & Privacy Design Notes

- **Client-side browser OCR:** In Cross-Device Benchmark mode, PDF rendering and Tesseract WASM execution happen entirely inside the visitor's browser. Only the benchmark metrics, optional device label, and standard browser-exposed hardware fields are sent when the user explicitly clicks **Submit**.
- **Local Docker binding:** `docker-compose.yml` binds the FastAPI coordinator to `127.0.0.1:8000` (localhost only) rather than exposing it to external networks by default.
- **Leaderboard validation & anti-spam:** Both `api/leaderboard.js` and `app/coordinator.py` enforce payload size limits (4 KB), strict schema and timing consistency checks, OCR marker verification (`markers_verified >= 8`), server-side throughput calculation, and per-IP rate limiting (5 submissions per 10 minutes using hashed IP keys).
- **Upload limits:** Docker Cluster Mode enforces a 100 MB maximum PDF upload size and expires temporary page images and job records after `JOB_TTL` (default 24 hours).
