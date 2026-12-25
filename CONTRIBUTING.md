# Contributing to ClusterScan

Thank you for your interest in contributing to ClusterScan. This repository is a lightweight academic project focused on parallel PDF-to-OCR processing and honest cross-device benchmarking.

## Ways to Contribute

- Report bugs or layout/browser issues via GitHub Issues.
- Submit fixes or focused improvements via Pull Requests.
- Improve documentation, benchmark reproducibility, or accessibility.

Please read our [Code of Conduct](CODE_OF_CONDUCT.md) before participating.

## Development Setup

### Prerequisites

- Docker Desktop (with Compose v2) for Docker Cluster Mode
- Python 3.12+ (optional, for running `scripts/make_sample.py` and `scripts/benchmark.py`)
- Node.js 20+ (optional, for locally testing `api/leaderboard.js`)

### Running Locally

```bash
git clone https://github.com/Maazkb/clusterscan.git
cd clusterscan
docker compose build
docker compose up -d
```

Open `http://localhost:8000` to test both **Cross-Device** and **Docker Cluster** modes.

## Project Guidelines

- **Keep both modes working:** Changes to the frontend or APIs must preserve both the local Docker/Redis/Tesseract engine and Vercel serverless compatibility.
- **No build step for the frontend:** Keep `app/static/` plain HTML, CSS, and JavaScript.
- **Never mix execution environments:** Keep `browser-wasm` and `docker-native` benchmark results strictly separated.
- **Honest measurements only:** Never fabricate hardware specs, scores, or benchmark data.

## Commit Convention

Use [Conventional Commits](https://www.conventionalcommits.org/):

- `feat(scope): ...` for new features
- `fix(scope): ...` for bug fixes
- `style(ui): ...` for visual or layout changes
- `docs: ...` for documentation updates
- `chore: ...` for maintenance or config updates

## Pull Request Checklist

1. Test Docker Cluster Mode with a multi-page PDF upload (`samples/sample.pdf`).
2. Test Cross-Device Browser Mode and verify zero browser console errors.
3. If modifying `api/leaderboard.js` or `app/coordinator.py`, verify both endpoints enforce identical payload validation and rate limits.
4. Keep changes focused and update `README.md` or `docs/ARCHITECTURE.md` if behavior changes.
