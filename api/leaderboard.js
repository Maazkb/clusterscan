"use strict";

const crypto = require("crypto");

const BENCHMARK_VERSION = "browser-v1";
const EXPECTED_DOC_ID = "356388c20333";
const EXPECTED_PAGES = 10;
const EXECUTION_ENV = "browser-wasm";
const MAX_ENTRIES = 200;
const MAX_BODY_BYTES = 4096;
const RATE_LIMIT_MAX = 5;
const RATE_LIMIT_WINDOW_SEC = 600;
const LEADERBOARD_KEY = "clusterscan:leaderboard:browser-v1";

const ALLOWED_CATEGORIES = new Set(["Desktop", "Mobile", "Tablet", "Unknown"]);

// Fallback in-memory store when Upstash/KV env vars are not configured.
const memoryEntries = [];
const memoryRateLimits = new Map();

function getUpstashConfig() {
  const url = process.env.UPSTASH_REDIS_REST_URL || process.env.KV_REST_API_URL;
  const token = process.env.UPSTASH_REDIS_REST_TOKEN || process.env.KV_REST_API_TOKEN;
  if (url && token) {
    return { url: url.replace(/\/+$/, ""), token };
  }
  return null;
}

async function upstashCommand(cfg, args) {
  const res = await fetch(cfg.url, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${cfg.token}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify(args),
  });
  if (!res.ok) {
    throw new Error(`Upstash HTTP ${res.status}`);
  }
  const data = await res.json();
  if (data.error) {
    throw new Error(data.error);
  }
  return data.result;
}

function getClientIp(req) {
  const forwarded = req.headers["x-forwarded-for"];
  if (typeof forwarded === "string" && forwarded.trim()) {
    return forwarded.split(",")[0].trim();
  }
  return (
    req.headers["x-real-ip"] ||
    (req.socket && req.socket.remoteAddress) ||
    "unknown"
  );
}

async function checkRateLimit(cfg, ip) {
  const hash = crypto.createHash("sha256").update(String(ip)).digest("hex").slice(0, 16);
  const key = `clusterscan:rl:lb:${hash}`;

  if (cfg) {
    const count = await upstashCommand(cfg, ["INCR", key]);
    if (count === 1) {
      await upstashCommand(cfg, ["EXPIRE", key, RATE_LIMIT_WINDOW_SEC]);
    }
    return count <= RATE_LIMIT_MAX;
  }

  const now = Date.now();
  const windowMs = RATE_LIMIT_WINDOW_SEC * 1000;
  const recent = (memoryRateLimits.get(key) || []).filter((ts) => now - ts < windowMs);
  if (recent.length >= RATE_LIMIT_MAX) {
    memoryRateLimits.set(key, recent);
    return false;
  }
  recent.push(now);
  memoryRateLimits.set(key, recent);
  return true;
}

function cleanText(val, maxLen, fallback = "Unavailable") {
  if (typeof val !== "string") return fallback;
  const cleaned = val.replace(/[\u0000-\u001f\u007f]/g, "").trim().slice(0, maxLen);
  return cleaned || fallback;
}

function validateSubmission(body) {
  if (!body || typeof body !== "object" || Array.isArray(body)) {
    return { error: "Invalid JSON payload." };
  }
  if (body.execution_env !== EXECUTION_ENV) {
    return { error: `Unsupported execution_env; expected '${EXECUTION_ENV}'.` };
  }
  if (body.benchmark_version !== BENCHMARK_VERSION) {
    return { error: `Unsupported benchmark_version; expected '${BENCHMARK_VERSION}'.` };
  }
  if (body.doc_id !== EXPECTED_DOC_ID) {
    return { error: "Unrecognized benchmark document identifier." };
  }
  if (body.pages !== EXPECTED_PAGES) {
    return { error: `Expected ${EXPECTED_PAGES} pages.` };
  }

  const workers = Number(body.workers);
  if (!Number.isInteger(workers) || workers < 1 || workers > 16) {
    return { error: "workers must be an integer between 1 and 16." };
  }

  const totalSeconds = Number(body.total_seconds);
  const renderSeconds = Number(body.render_seconds);
  const ocrSeconds = Number(body.ocr_seconds);
  if (!Number.isFinite(totalSeconds) || totalSeconds < 0.5 || totalSeconds > 600) {
    return { error: "total_seconds must be between 0.5 and 600." };
  }
  if (!Number.isFinite(renderSeconds) || renderSeconds < 0.01 || renderSeconds > 300) {
    return { error: "render_seconds must be between 0.01 and 300." };
  }
  if (!Number.isFinite(ocrSeconds) || ocrSeconds < 0.2 || ocrSeconds > 2400) {
    return { error: "ocr_seconds must be between 0.2 and 2400." };
  }
  if (ocrSeconds > totalSeconds * workers * 1.6 + 2) {
    return { error: "ocr_seconds is inconsistent with total_seconds and worker count." };
  }

  const markers = Number(body.markers_verified);
  if (!Number.isInteger(markers) || markers < 8 || markers > EXPECTED_PAGES) {
    return { error: "OCR integrity check failed (markers_verified must be 8..10)." };
  }

  let logicalCores = null;
  if (body.logical_cores !== null && body.logical_cores !== undefined && body.logical_cores !== "") {
    const n = Number(body.logical_cores);
    if (!Number.isInteger(n) || n < 1 || n > 256) {
      return { error: "logical_cores must be an integer between 1 and 256." };
    }
    logicalCores = n;
  }

  let deviceMemoryGb = null;
  if (body.device_memory_gb !== null && body.device_memory_gb !== undefined && body.device_memory_gb !== "") {
    const m = Number(body.device_memory_gb);
    if (!Number.isFinite(m) || m < 0.25 || m > 512) {
      return { error: "device_memory_gb must be between 0.25 and 512." };
    }
    deviceMemoryGb = Number(m.toFixed(2));
  }

  const category = ALLOWED_CATEGORIES.has(body.device_category) ? body.device_category : "Unknown";
  const deviceLabel = cleanText(body.device_label, 48, "");

  return {
    entry: {
      id: crypto.randomBytes(6).toString("hex"),
      created_at: new Date().toISOString(),
      execution_env: EXECUTION_ENV,
      benchmark_version: BENCHMARK_VERSION,
      doc_id: EXPECTED_DOC_ID,
      pages: EXPECTED_PAGES,
      workers,
      total_seconds: Number(totalSeconds.toFixed(3)),
      render_seconds: Number(renderSeconds.toFixed(3)),
      ocr_seconds: Number(ocrSeconds.toFixed(3)),
      throughput_pps: Number((EXPECTED_PAGES / totalSeconds).toFixed(3)),
      markers_verified: markers,
      device_label: deviceLabel,
      device_category: category,
      os: cleanText(body.os, 48, "Unknown"),
      browser: cleanText(body.browser, 48, "Unknown"),
      architecture: cleanText(body.architecture, 32, "Unavailable"),
      logical_cores: logicalCores,
      device_memory_gb: deviceMemoryGb,
    },
  };
}

async function readJsonBody(req) {
  if (req.body && typeof req.body === "object") {
    const size = Buffer.byteLength(JSON.stringify(req.body), "utf8");
    if (size > MAX_BODY_BYTES) throw new Error("PAYLOAD_TOO_LARGE");
    return req.body;
  }
  if (typeof req.body === "string") {
    if (Buffer.byteLength(req.body, "utf8") > MAX_BODY_BYTES) throw new Error("PAYLOAD_TOO_LARGE");
    return JSON.parse(req.body);
  }
  const chunks = [];
  let total = 0;
  for await (const chunk of req) {
    total += chunk.length;
    if (total > MAX_BODY_BYTES) throw new Error("PAYLOAD_TOO_LARGE");
    chunks.push(chunk);
  }
  const raw = Buffer.concat(chunks).toString("utf8");
  return raw ? JSON.parse(raw) : null;
}

async function loadEntries(cfg) {
  if (cfg) {
    const rawList = await upstashCommand(cfg, ["LRANGE", LEADERBOARD_KEY, 0, MAX_ENTRIES - 1]);
    return (rawList || [])
      .map((item) => {
        try {
          return JSON.parse(item);
        } catch {
          return null;
        }
      })
      .filter(Boolean);
  }
  return memoryEntries.slice();
}

async function saveEntry(cfg, entry) {
  if (cfg) {
    await upstashCommand(cfg, ["LPUSH", LEADERBOARD_KEY, JSON.stringify(entry)]);
    await upstashCommand(cfg, ["LTRIM", LEADERBOARD_KEY, 0, MAX_ENTRIES - 1]);
    return;
  }
  memoryEntries.unshift(entry);
  if (memoryEntries.length > MAX_ENTRIES) {
    memoryEntries.length = MAX_ENTRIES;
  }
}

function summarize(entries) {
  if (!entries.length) {
    return { count: 0, fastest_seconds: null, highest_pps: null, median_seconds: null };
  }
  const times = entries.map((e) => e.total_seconds).sort((a, b) => a - b);
  const mid = Math.floor(times.length / 2);
  const median = times.length % 2 ? times[mid] : (times[mid - 1] + times[mid]) / 2;
  return {
    count: entries.length,
    fastest_seconds: Number(times[0].toFixed(3)),
    highest_pps: Number(entries[0].throughput_pps.toFixed(3)),
    median_seconds: Number(median.toFixed(3)),
  };
}

function sendJson(res, status, payload) {
  res.statusCode = status;
  res.setHeader("Content-Type", "application/json; charset=utf-8");
  res.setHeader("Cache-Control", "no-store");
  res.end(JSON.stringify(payload));
}

async function handler(req, res) {
  const cfg = getUpstashConfig();
  const storage = cfg ? "upstash" : "memory";

  try {
    if (req.method === "GET") {
      const url = new URL(req.url, "http://localhost");
      const categoryFilter = url.searchParams.get("device_category");
      const workersFilter = url.searchParams.get("workers");

      let entries = await loadEntries(cfg);
      if (categoryFilter && ALLOWED_CATEGORIES.has(categoryFilter)) {
        entries = entries.filter((e) => e.device_category === categoryFilter);
      }
      if (workersFilter && /^\d+$/.test(workersFilter)) {
        const w = Number(workersFilter);
        entries = entries.filter((e) => e.workers === w);
      }
      entries.sort((a, b) => b.throughput_pps - a.throughput_pps || a.total_seconds - b.total_seconds);

      return sendJson(res, 200, {
        ok: true,
        storage,
        execution_env: EXECUTION_ENV,
        benchmark_version: BENCHMARK_VERSION,
        doc_id: EXPECTED_DOC_ID,
        pages: EXPECTED_PAGES,
        summary: summarize(entries),
        entries,
      });
    }

    if (req.method === "POST") {
      const allowed = await checkRateLimit(cfg, getClientIp(req));
      if (!allowed) {
        return sendJson(res, 429, {
          ok: false,
          detail: "Rate limit exceeded. Wait a few minutes before submitting again.",
        });
      }

      let body;
      try {
        body = await readJsonBody(req);
      } catch (err) {
        if (err && err.message === "PAYLOAD_TOO_LARGE") {
          return sendJson(res, 413, { ok: false, detail: "Submission payload too large." });
        }
        return sendJson(res, 400, { ok: false, detail: "Malformed JSON body." });
      }

      const { entry, error } = validateSubmission(body);
      if (error) {
        return sendJson(res, 400, { ok: false, detail: error });
      }

      await saveEntry(cfg, entry);
      return sendJson(res, 201, { ok: true, storage, entry });
    }

    res.setHeader("Allow", "GET, POST");
    return sendJson(res, 405, { ok: false, detail: "Method not allowed." });
  } catch (err) {
    return sendJson(res, 500, { ok: false, detail: `Leaderboard error: ${err.message}` });
  }
}

module.exports = handler;
module.exports.validateSubmission = validateSubmission;
module.exports.EXPECTED_DOC_ID = EXPECTED_DOC_ID;
