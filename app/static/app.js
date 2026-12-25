"use strict";

(function () {
  const $ = (id) => document.getElementById(id);
  const esc = (s) =>
    String(s ?? "").replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);

  const BROWSER_BENCH = {
    version: "browser-v1",
    env: "browser-wasm",
    docId: "356388c20333",
    pages: 10,
    pdfUrl: "/benchmark-sample.pdf",
    renderScale: 2.0,
    pdfJsUrl: "https://cdn.jsdelivr.net/npm/pdfjs-dist@3.11.174/build/pdf.min.js",
    pdfWorkerUrl: "https://cdn.jsdelivr.net/npm/pdfjs-dist@3.11.174/build/pdf.worker.min.js",
    tesseractUrl: "https://cdn.jsdelivr.net/npm/tesseract.js@5.1.1/dist/tesseract.min.js",
  };

  const state = {
    mode: "browser",
    hw: null,
    selectedWorkers: 2,
    running: false,
    pdfBytesCache: null,
    libsLoaded: false,
    latestResult: null,
    sessionRunsByWorkers: {}, // { [workers]: total_seconds } for real speedup calculation
    lastSubmittedId: null,
    lbEntries: [],
    lbFilterCategory: "",
    dockerAvailable: false,
    dockerPollTimer: null,
    dockerSeenWorkers: [],
    selectedPdfFile: null,
  };

  function workerSlot(indexOrId) {
    if (typeof indexOrId === "number") {
      return (indexOrId % 8) + 1;
    }
    if (!state.dockerSeenWorkers.includes(indexOrId)) {
      state.dockerSeenWorkers.push(indexOrId);
    }
    return (state.dockerSeenWorkers.indexOf(indexOrId) % 8) + 1;
  }

  function refreshIcons() {
    if (window.lucide && typeof window.lucide.createIcons === "function") {
      window.lucide.createIcons();
    }
  }

  function showToast(message, type = "") {
    const region = $("toast-region");
    if (!region) return;
    const toast = document.createElement("div");
    toast.className = `toast ${type}`.trim();
    toast.textContent = message;
    region.appendChild(toast);
    setTimeout(() => {
      toast.remove();
    }, 3400);
  }

  /* ======================== HONEST HARDWARE DETECTION ======================== */

  function parseOS(ua, platformHint) {
    if (platformHint) {
      if (/mac/i.test(platformHint)) return "macOS";
      if (/win/i.test(platformHint)) return "Windows";
      if (/android/i.test(platformHint)) return "Android";
      if (/ios|iphone|ipad/i.test(platformHint)) return "iOS";
      if (/linux/i.test(platformHint)) return "Linux";
      if (/chrome os|cros/i.test(platformHint)) return "ChromeOS";
    }
    if (/iPhone|iPad|iPod/i.test(ua)) return "iOS";
    if (/Android/i.test(ua)) return "Android";
    if (/Windows/i.test(ua)) return "Windows";
    if (/Mac OS X|Macintosh/i.test(ua)) return "macOS";
    if (/CrOS/i.test(ua)) return "ChromeOS";
    if (/Linux/i.test(ua)) return "Linux";
    return "Unknown";
  }

  function parseBrowser(ua, brands) {
    if (Array.isArray(brands) && brands.length) {
      const preferred =
        brands.find((b) => !/not.?a.?brand|chromium/i.test(b.brand)) ||
        brands.find((b) => /chromium/i.test(b.brand));
      if (preferred) {
        const cleanName = preferred.brand
          .replace(/^Google\s+/i, "")
          .replace(/^Microsoft\s+/i, "");
        return `${cleanName} ${preferred.version}`.trim();
      }
    }
    let m;
    if ((m = ua.match(/Edg\/(\d+)/))) return `Edge ${m[1]}`;
    if ((m = ua.match(/Firefox\/(\d+)/))) return `Firefox ${m[1]}`;
    if ((m = ua.match(/Chrome\/(\d+)/))) return `Chrome ${m[1]}`;
    if ((m = ua.match(/Version\/(\d+).*Safari/))) return `Safari ${m[1]}`;
    return "Unknown";
  }

  function detectCategory(ua, uaDataMobile) {
    const isIpad =
      /iPad/i.test(ua) ||
      (/Macintosh/i.test(ua) && navigator.maxTouchPoints > 1);
    if (
      isIpad ||
      /Tablet|PlayBook|Silk/i.test(ua) ||
      (/Android/i.test(ua) && !/Mobile/i.test(ua))
    ) {
      return "Tablet";
    }
    if (uaDataMobile === true || /Mobi|iPhone|iPod|Android.*Mobile/i.test(ua)) {
      return "Mobile";
    }
    return "Desktop";
  }

  async function detectHardware() {
    const ua = navigator.userAgent || "";
    const uaData = navigator.userAgentData || null;
    const category = detectCategory(ua, uaData ? uaData.mobile : null);
    const os = parseOS(ua, uaData ? uaData.platform : "");
    const browser = parseBrowser(ua, uaData ? uaData.brands : null);
    const logicalCores =
      typeof navigator.hardwareConcurrency === "number" && navigator.hardwareConcurrency > 0
        ? Math.floor(navigator.hardwareConcurrency)
        : null;
    const deviceMemoryGb =
      typeof navigator.deviceMemory === "number" && navigator.deviceMemory > 0
        ? navigator.deviceMemory
        : null;

    let architecture = "Unavailable";
    if (uaData && typeof uaData.getHighEntropyValues === "function") {
      try {
        const hi = await uaData.getHighEntropyValues(["architecture", "bitness"]);
        if (hi.architecture) {
          architecture = hi.bitness ? `${hi.architecture} (${hi.bitness}-bit)` : hi.architecture;
        }
      } catch {
        architecture = "Unavailable";
      }
    }

    const hw = {
      device_category: category,
      os,
      browser,
      architecture,
      logical_cores: logicalCores,
      device_memory_gb: deviceMemoryGb,
    };
    state.hw = hw;
    renderHardwareSpecs(hw);
    setupWorkerPicker(hw);
  }

  function formatMemory(mem) {
    if (mem === null || mem === undefined) return "Unavailable";
    if (mem >= 8) return `>= ${mem} GB`;
    return `${mem} GB`;
  }

  function renderHardwareSpecs(hw) {
    $("hw-cat").textContent = hw.device_category;
    $("hw-os").textContent = hw.os;
    $("hw-browser").textContent = hw.browser;
    $("hw-arch").textContent = hw.architecture;
    $("hw-cores").textContent = hw.logical_cores ? `${hw.logical_cores}` : "Unavailable";
    $("hw-mem").textContent = formatMemory(hw.device_memory_gb);

    const coreText = hw.logical_cores ? `${hw.logical_cores} cores` : "Cores n/a";
    $("top-hw-text").textContent = `${coreText}, ${hw.device_category}, ${hw.os}`;
  }

  function setupWorkerPicker(hw) {
    const cores = hw.logical_cores || 2;
    const isMobileLike = hw.device_category === "Mobile" || hw.device_category === "Tablet";
    const maxSafe = isMobileLike ? Math.min(4, Math.max(1, cores)) : Math.min(8, Math.max(1, cores));
    const defaultW = isMobileLike
      ? Math.min(2, Math.max(1, Math.floor(cores / 2)))
      : Math.min(4, maxSafe);

    const candidates = [1, 2, 4, maxSafe].filter((n) => n >= 1 && n <= maxSafe);
    const unique = [...new Set(candidates)].sort((a, b) => a - b);
    state.selectedWorkers = unique.includes(defaultW) ? defaultW : unique[unique.length - 1];

    const seg = $("worker-seg");
    seg.innerHTML = unique
      .map(
        (n) =>
          `<button type="button" class="seg-btn ${n === state.selectedWorkers ? "active" : ""}" role="radio" aria-checked="${n === state.selectedWorkers}" data-w="${n}">${n}w</button>`
      )
      .join("");

    seg.querySelectorAll(".seg-btn").forEach((btn) => {
      btn.addEventListener("click", () => {
        if (state.running) return;
        state.selectedWorkers = Number(btn.dataset.w);
        seg.querySelectorAll(".seg-btn").forEach((b) => {
          const active = Number(b.dataset.w) === state.selectedWorkers;
          b.classList.toggle("active", active);
          b.setAttribute("aria-checked", String(active));
        });
      });
    });
  }

  /* ======================== BROWSER BENCHMARK MATRIX ======================== */

  function initBrowserMatrix() {
    const box = $("bench-matrix");
    box.innerHTML = "";
    for (let i = 1; i <= BROWSER_BENCH.pages; i++) {
      const tile = document.createElement("div");
      tile.className = "tile";
      tile.id = `btile-${i}`;
      tile.innerHTML = `<span class="tile-num">${i}</span><span class="tile-meta">Wait</span>`;
      tile.title = `Page ${i}: waiting`;
      box.appendChild(tile);
    }
  }

  function setBrowserTile(pageNum, status, workerIdx, sec) {
    const tile = $(`btile-${pageNum}`);
    if (!tile) return;
    const slot = workerSlot(workerIdx);
    if (status === "busy") {
      tile.className = `tile busy w-${slot}`;
      tile.innerHTML = `<span class="tile-num">${pageNum}</span><span class="tile-meta">W${slot}</span>`;
      tile.title = `Page ${pageNum}: reading on Worker ${slot}`;
    } else if (status === "done") {
      tile.className = `tile done w-${slot}`;
      tile.innerHTML = `<span class="tile-num">${pageNum}</span><span class="tile-meta">W${slot}</span><span class="tile-meta">${sec.toFixed(1)}s</span>`;
      tile.title = `Page ${pageNum}: done by Worker ${slot} in ${sec.toFixed(2)}s`;
    } else if (status === "failed") {
      tile.className = "tile failed";
      tile.innerHTML = `<span class="tile-num">${pageNum}</span><span class="tile-meta">Err</span>`;
      tile.title = `Page ${pageNum}: OCR failed`;
    }
  }

  function setProgress(pct) {
    const clamped = Math.max(0, Math.min(100, Math.round(pct)));
    $("bench-progress").style.width = `${clamped}%`;
    $("bench-pct").textContent = `${clamped}%`;
    $("bench-progress-track").setAttribute("aria-valuenow", String(clamped));
  }

  function updateSpeedupBanner() {
    const banner = $("speedup-banner");
    const base1w = state.sessionRunsByWorkers[1];
    const multiKeys = Object.keys(state.sessionRunsByWorkers)
      .map(Number)
      .filter((w) => w > 1)
      .sort((a, b) => b - a);

    if (!base1w || !multiKeys.length) {
      banner.hidden = true;
      return;
    }

    const activeMulti =
      state.latestResult && state.latestResult.workers > 1
        ? state.latestResult.workers
        : multiKeys[0];
    const multiSec = state.sessionRunsByWorkers[activeMulti];
    if (!multiSec) {
      banner.hidden = true;
      return;
    }
    const speedup = base1w / multiSec;
    $("speedup-label").textContent = `Measured speedup (${activeMulti}w vs 1w)`;
    $("speedup-val").textContent = `${speedup.toFixed(2)}x`;
    banner.hidden = false;
  }

  /* ======================== DYNAMIC LIBRARY LOADER ======================== */

  function loadScript(src) {
    return new Promise((resolve, reject) => {
      if (document.querySelector(`script[src="${src}"]`)) {
        resolve();
        return;
      }
      const s = document.createElement("script");
      s.src = src;
      s.async = true;
      s.onload = resolve;
      s.onerror = () => reject(new Error(`Failed to load ${src}`));
      document.head.appendChild(s);
    });
  }

  async function ensureBrowserLibs() {
    if (state.libsLoaded) return;
    await Promise.all([
      loadScript(BROWSER_BENCH.pdfJsUrl),
      loadScript(BROWSER_BENCH.tesseractUrl),
    ]);
    if (!window.pdfjsLib || !window.Tesseract) {
      throw new Error("OCR libraries failed to initialize.");
    }
    const workerBlob = new Blob(
      [`importScripts("${BROWSER_BENCH.pdfWorkerUrl}");`],
      { type: "application/javascript" }
    );
    window.pdfjsLib.GlobalWorkerOptions.workerSrc = URL.createObjectURL(workerBlob);
    state.libsLoaded = true;
  }

  /* ======================== RUN BROWSER OCR BENCHMARK ======================== */

  async function runBrowserBenchmark() {
    if (state.running) return;
    state.running = true;
    const workerCount = state.selectedWorkers;

    const runBtn = $("btn-run-bench");
    runBtn.disabled = true;
    runBtn.innerHTML = `<i data-lucide="loader-2" class="icon spin"></i><span id="btn-run-label">Loading...</span>`;
    refreshIcons();

    $("btn-submit-lb").disabled = true;
    $("worker-seg").querySelectorAll(".seg-btn").forEach((b) => (b.disabled = true));
    $("submit-msg").className = "submit-msg";
    $("submit-msg").textContent = "Benchmark running...";
    setProgress(0);
    $("bench-timer").textContent = "0.00 s";
    initBrowserMatrix();

    let workers = [];
    let timerHandle = null;

    try {
      $("bench-stage").textContent = "Loading PDF.js, Tesseract.js and 10-page PDF (not timed)...";
      await ensureBrowserLibs();

      if (!state.pdfBytesCache) {
        const res = await fetch(BROWSER_BENCH.pdfUrl, { cache: "force-cache" });
        if (!res.ok) throw new Error(`Failed to fetch benchmark PDF (${res.status})`);
        state.pdfBytesCache = await res.arrayBuffer();
      }

      $("bench-stage").textContent = `Starting ${workerCount} Web Worker${workerCount > 1 ? "s" : ""} (not timed)...`;
      workers = await Promise.all(
        Array.from({ length: workerCount }, () =>
          window.Tesseract.createWorker("eng", 1, { logger: () => {} })
        )
      );

      const pdfDoc = await window.pdfjsLib.getDocument({
        data: state.pdfBytesCache.slice(0),
      }).promise;
      const totalPages = pdfDoc.numPages;

      $("bench-stage").textContent = `Reading ${totalPages} pages with ${workerCount} Web Worker${workerCount > 1 ? "s" : ""}...`;
      $("btn-run-label").textContent = `Running 0/${totalPages}`;

      const benchStart = performance.now();
      timerHandle = setInterval(() => {
        $("bench-timer").textContent = `${((performance.now() - benchStart) / 1000).toFixed(2)} s`;
      }, 60);

      const queue = [];
      let producerDone = false;
      let wakeResolvers = [];
      const notifyWorkers = () => {
        const list = wakeResolvers;
        wakeResolvers = [];
        list.forEach((fn) => fn());
      };

      let renderSeconds = 0;
      let ocrSeconds = 0;
      let completed = 0;
      let markersVerified = 0;

      const producer = (async () => {
        const canvas = document.createElement("canvas");
        const ctx = canvas.getContext("2d", { willReadFrequently: false });
        for (let pageNum = 1; pageNum <= totalPages; pageNum++) {
          const t0 = performance.now();
          const page = await pdfDoc.getPage(pageNum);
          const viewport = page.getViewport({ scale: BROWSER_BENCH.renderScale });
          canvas.width = Math.ceil(viewport.width);
          canvas.height = Math.ceil(viewport.height);
          await page.render({ canvasContext: ctx, viewport }).promise;
          const blob = await new Promise((resolve) => canvas.toBlob(resolve, "image/png"));
          renderSeconds += (performance.now() - t0) / 1000;
          queue.push({ pageNum, blob });
          notifyWorkers();
        }
        producerDone = true;
        notifyWorkers();
      })();

      const consumers = workers.map((worker, wIdx) =>
        (async () => {
          while (true) {
            if (!queue.length) {
              if (producerDone) break;
              await new Promise((resolve) => wakeResolvers.push(resolve));
              continue;
            }
            const item = queue.shift();
            if (!item) continue;
            setBrowserTile(item.pageNum, "busy", wIdx, 0);
            const t0 = performance.now();
            try {
              const { data } = await worker.recognize(item.blob);
              const elapsed = (performance.now() - t0) / 1000;
              ocrSeconds += elapsed;
              const text = (data && data.text) || "";
              const markerRe = new RegExp(`MARKER\\s+PAGE\\s+${item.pageNum}\\b`, "i");
              if (markerRe.test(text)) {
                markersVerified += 1;
              }
              setBrowserTile(item.pageNum, "done", wIdx, elapsed);
            } catch {
              setBrowserTile(item.pageNum, "failed", wIdx, 0);
            }
            completed += 1;
            setProgress((completed / totalPages) * 100);
            const lbl = $("btn-run-label");
            if (lbl) lbl.textContent = `Running ${completed}/${totalPages}`;
          }
        })()
      );

      await Promise.all([producer, ...consumers]);
      const totalSeconds = (performance.now() - benchStart) / 1000;
      clearInterval(timerHandle);
      timerHandle = null;

      await pdfDoc.destroy();
      const throughput = totalPages / totalSeconds;

      state.latestResult = {
        execution_env: BROWSER_BENCH.env,
        benchmark_version: BROWSER_BENCH.version,
        doc_id: BROWSER_BENCH.docId,
        pages: totalPages,
        workers: workerCount,
        total_seconds: Number(totalSeconds.toFixed(3)),
        render_seconds: Number(renderSeconds.toFixed(3)),
        ocr_seconds: Number(ocrSeconds.toFixed(3)),
        throughput_pps: Number(throughput.toFixed(3)),
        markers_verified: markersVerified,
        ...state.hw,
      };

      if (markersVerified >= 8) {
        state.sessionRunsByWorkers[workerCount] = totalSeconds;
      }

      $("bench-timer").textContent = `${totalSeconds.toFixed(2)} s`;
      $("bench-stage").textContent = `Done. ${totalPages} pages read on ${workerCount} Web Worker${workerCount > 1 ? "s" : ""}.`;
      $("res-total").textContent = `${totalSeconds.toFixed(2)} s`;
      $("res-pps").textContent = `${throughput.toFixed(2)} p/s`;
      $("res-split").textContent = `${renderSeconds.toFixed(1)}s / ${ocrSeconds.toFixed(1)}s`;
      $("res-markers").textContent = `${markersVerified}/${totalPages}`;

      updateSpeedupBanner();

      $("btn-submit-lb").disabled = markersVerified < 8;
      if (markersVerified >= 8) {
        $("submit-msg").className = "submit-msg ok";
        $("submit-msg").textContent = "Verified. Add an optional label and submit.";
        showToast(`Benchmark finished in ${totalSeconds.toFixed(2)} s`, "success");
      } else {
        $("submit-msg").className = "submit-msg err";
        $("submit-msg").textContent = `OCR check failed (${markersVerified}/${totalPages}). Run again.`;
        showToast("OCR integrity check failed", "error");
      }

      renderComparisonBars();
    } catch (err) {
      $("bench-stage").textContent = `Error: ${err.message}`;
      $("submit-msg").className = "submit-msg err";
      $("submit-msg").textContent = err.message;
      showToast(err.message, "error");
    } finally {
      if (timerHandle) clearInterval(timerHandle);
      await Promise.all(workers.map((w) => w.terminate().catch(() => {})));
      state.running = false;
      runBtn.disabled = false;
      runBtn.innerHTML = `<i data-lucide="play" class="icon"></i><span id="btn-run-label">Run Benchmark</span>`;
      refreshIcons();
      $("worker-seg").querySelectorAll(".seg-btn").forEach((b) => (b.disabled = false));
    }
  }

  /* ======================== LEADERBOARD & COMPARISON ======================== */

  async function loadLeaderboard() {
    try {
      const qs = state.lbFilterCategory
        ? `?device_category=${encodeURIComponent(state.lbFilterCategory)}`
        : "";
      const res = await fetch(`/api/leaderboard${qs}`, { cache: "no-store" });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const data = await res.json();
      state.lbEntries = data.entries || [];
      const count = data.summary ? data.summary.count : state.lbEntries.length;
      const fastest =
        data.summary && data.summary.fastest_seconds != null
          ? `, best ${data.summary.fastest_seconds.toFixed(2)}s`
          : "";
      $("lb-summary-badge").textContent = `${count} run${count === 1 ? "" : "s"}${fastest}`;
      renderComparisonBars();
      renderLeaderboardTable();
    } catch {
      $("lb-summary-badge").textContent = "Offline";
      $("lb-tbody").innerHTML = `<tr class="empty-row"><td colspan="6" data-label=""><div class="empty-state">Leaderboard unavailable.</div></td></tr>`;
    }
  }

  function displayDeviceName(entry) {
    if (entry.device_label) return entry.device_label;
    return `${entry.os}, ${entry.browser}`;
  }

  function renderComparisonBars() {
    const box = $("compare-bars");
    const rows = state.lbEntries.slice(0, 6).map((e) => ({
      name: displayDeviceName(e),
      pps: e.throughput_pps,
      self: Boolean(e.id && e.id === state.lastSubmittedId),
    }));

    if (state.latestResult && !rows.some((r) => r.self)) {
      const label = $("device-label").value.trim() || "This run";
      rows.push({
        name: label,
        pps: state.latestResult.throughput_pps,
        self: true,
      });
    }

    if (!rows.length) {
      box.innerHTML = `<div class="empty-state">Run a benchmark to compare throughput across devices.</div>`;
      return;
    }

    rows.sort((a, b) => b.pps - a.pps);
    const maxPps = Math.max(0.01, ...rows.map((r) => r.pps));
    box.innerHTML = rows
      .slice(0, 7)
      .map((r) => {
        const pct = Math.max(6, Math.round((r.pps / maxPps) * 100));
        return `<div class="bar-item">
          <div class="bar-meta">
            <span class="bar-name ${r.self ? "self" : ""}" title="${esc(r.name)}">${esc(r.name)}</span>
            <span class="bar-val">${r.pps.toFixed(2)} p/s</span>
          </div>
          <div class="bar-track"><div class="bar-fill ${r.self ? "self" : ""}" style="width:${pct}%"></div></div>
        </div>`;
      })
      .join("");
  }

  function renderLeaderboardTable() {
    const tbody = $("lb-tbody");
    if (!state.lbEntries.length) {
      tbody.innerHTML = `<tr class="empty-row"><td colspan="6" data-label=""><div class="empty-state">No submissions yet for this filter.</div></td></tr>`;
      return;
    }
    tbody.innerHTML = state.lbEntries
      .map((e, i) => {
        const isSelf = e.id === state.lastSubmittedId;
        const specs = [
          e.logical_cores ? `${e.logical_cores}c` : "?c",
          e.device_memory_gb
            ? e.device_memory_gb >= 8
              ? `>=${e.device_memory_gb}GB`
              : `${e.device_memory_gb}GB`
            : "mem n/a",
        ].join(", ");
        const sub = e.device_label
          ? `${e.device_category}, ${e.os}, ${e.browser}`
          : `${e.device_category}, ${e.architecture}`;
        return `<tr class="${isSelf ? "highlight-row" : ""}">
          <td data-label="Rank"><span class="rank-pill ${i === 0 ? "top" : ""}">${i + 1}</span></td>
          <td data-label="Device"><div><strong>${esc(displayDeviceName(e))}</strong><span class="sub-cell">${esc(sub)}</span></div></td>
          <td data-label="Specs">${esc(specs)}</td>
          <td data-label="Workers">${e.workers}w</td>
          <td data-label="Time">${e.total_seconds.toFixed(2)} s</td>
          <td data-label="Throughput"><strong>${e.throughput_pps.toFixed(2)} p/s</strong></td>
        </tr>`;
      })
      .join("");
  }

  async function submitLeaderboard() {
    if (!state.latestResult) return;
    $("btn-submit-lb").disabled = true;
    $("submit-msg").className = "submit-msg";
    $("submit-msg").textContent = "Submitting...";

    const payload = {
      ...state.latestResult,
      device_label: $("device-label").value.trim(),
    };

    try {
      const res = await fetch("/api/leaderboard", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(payload),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        throw new Error(data.detail || `Submit failed (HTTP ${res.status})`);
      }
      state.lastSubmittedId = data.entry ? data.entry.id : null;
      $("submit-msg").className = "submit-msg ok";
      $("submit-msg").textContent = "Published to public leaderboard.";
      showToast("Result published to leaderboard", "success");
      await loadLeaderboard();
    } catch (err) {
      $("submit-msg").className = "submit-msg err";
      $("submit-msg").textContent = err.message;
      showToast(err.message, "error");
      $("btn-submit-lb").disabled = false;
    }
  }

  /* ======================== DOCKER CLUSTER MODE ======================== */

  function formatBytes(bytes) {
    if (bytes < 1024) return `${bytes} B`;
    if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
    return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
  }

  function setSelectedPdf(file) {
    state.selectedPdfFile = file || null;
    if (file) {
      $("file-name").textContent = file.name;
      $("file-size").textContent = formatBytes(file.size);
      $("file-selected").hidden = false;
      $("dropzone-title").textContent = "PDF ready to process";
      $("docker-go").disabled = false;
    } else {
      $("docker-file").value = "";
      $("file-selected").hidden = true;
      $("dropzone-title").textContent = "Drop a scanned PDF here";
      $("docker-go").disabled = true;
    }
  }

  async function probeDocker() {
    try {
      const res = await fetch("/api/status", { cache: "no-store" });
      if (!res.ok) throw new Error("not available");
      const data = await res.json();
      if (!Array.isArray(data.workers)) throw new Error("unexpected payload");
      state.dockerAvailable = true;
      $("docker-dot").classList.add("online");
      $("docker-online-ui").hidden = false;
      $("docker-offline-ui").hidden = true;
      renderDockerStatus(data);
    } catch {
      state.dockerAvailable = false;
      $("docker-dot").classList.remove("online");
      $("docker-online-ui").hidden = true;
      $("docker-offline-ui").hidden = false;
    }
  }

  async function dockerUpload(file) {
    if (!file) {
      $("docker-msg").textContent = "Select a PDF file first.";
      return;
    }
    $("docker-go").disabled = true;
    $("docker-msg").textContent = `Uploading ${file.name}...`;
    try {
      const res = await fetch(`/api/jobs?name=${encodeURIComponent(file.name)}`, {
        method: "POST",
        body: file,
      });
      if (res.ok) {
        $("docker-msg").textContent = `Processing ${file.name} on Docker workers.`;
        showToast(`Uploaded ${file.name}`, "success");
        setSelectedPdf(null);
      } else {
        const err = await res.json().catch(() => ({}));
        const msg = err.detail || `Upload failed (${res.status})`;
        $("docker-msg").textContent = msg;
        showToast(msg, "error");
        $("docker-go").disabled = false;
      }
    } catch {
      $("docker-msg").textContent = "Coordinator unreachable.";
      showToast("Coordinator unreachable", "error");
      $("docker-go").disabled = false;
    }
  }

  function renderDockerPageMap(job, workers) {
    const done = new Map(job.pages.map((p) => [p.page, p]));
    const busy = new Map(
      workers
        .filter((w) => w.alive && w.state === "busy" && w.job === job.id)
        .map((w) => [Number(w.page), w.id])
    );
    const box = $("docker-pages");
    if (box.dataset.job !== job.id) {
      box.dataset.job = job.id;
      box.innerHTML = "";
    }
    while (box.children.length < job.total) {
      box.appendChild(document.createElement("div"));
    }
    for (let n = 1; n <= job.total; n++) {
      const el = box.children[n - 1];
      const p = done.get(n);
      let cls = "tile";
      let html = `<span class="tile-num">${n}</span><span class="tile-meta">Wait</span>`;
      let tip = `Page ${n}: waiting`;
      if (p && p.error) {
        cls = "tile failed";
        html = `<span class="tile-num">${n}</span><span class="tile-meta">Err</span>`;
        tip = `Page ${n}: failed`;
      } else if (p) {
        const slot = workerSlot(p.worker);
        cls = `tile done w-${slot}`;
        html = `<span class="tile-num">${n}</span><span class="tile-meta">W${slot}</span>`;
        tip = `Page ${n}: Worker ${slot} (${p.worker}) in ${p.seconds}s`;
      } else if (busy.has(n)) {
        const slot = workerSlot(busy.get(n));
        cls = `tile busy w-${slot}`;
        html = `<span class="tile-num">${n}</span><span class="tile-meta">W${slot}</span>`;
        tip = `Page ${n}: reading on Worker ${slot}`;
      }
      if (el.className !== cls) el.className = cls;
      if (el.innerHTML !== html) el.innerHTML = html;
      el.title = tip;
    }

    $("docker-job-title").textContent = job.name;
    $("docker-job-sub").textContent =
      job.status === "failed"
        ? `Failed: ${job.error}`
        : `${job.done} of ${job.total} pages read` +
          (job.requeued ? `, ${job.requeued} recovered` : "");
    $("docker-job-time").textContent = `${job.seconds.toFixed(1)} s`;
    if (
      job.status === "done" &&
      $("docker-msg").textContent === `Processing ${job.name} on Docker workers.`
    ) {
      $("docker-msg").textContent = "Done. Drop another PDF here.";
    }
  }

  function emptyChartSvg() {
    const W = 400, H = 160, L = 36, R = 16, B = 24, T = 18;
    let out = `<svg viewBox="0 0 ${W} ${H}" aria-hidden="true">`;
    for (let i = 0; i <= 3; i++) {
      const y = T + ((H - B - T) * i) / 3;
      out += `<line x1="${L}" x2="${W - R}" y1="${y}" y2="${y}" stroke="var(--border)" stroke-dasharray="3 3"/>`;
    }
    out += `<line x1="${L}" x2="${L}" y1="${T}" y2="${H - B}" stroke="var(--border-strong)"/>`;
    out += `<line x1="${L}" x2="${W - R}" y1="${H - B}" y2="${H - B}" stroke="var(--border-strong)"/>`;
    out += `<text x="${L}" y="${H - 6}">1w</text><text x="${W / 2}" y="${H - 6}">4w</text><text x="${W - R - 18}" y="${H - 6}">8w</text>`;
    out += `</svg>`;
    return `<div class="chart-box">${out}<p class="chart-empty-msg">Run the same PDF with 1 worker, then more workers, to plot scaling.</p></div>`;
  }

  function linearChartSvg(title, ns, series) {
    const W = 400, H = 170, L = 38, R = 16, B = 26, T = 26;
    const minN = Math.min(...ns);
    const maxN = Math.max(...ns);
    const maxY = Math.max(1, ...series.flatMap((s) => s.values)) * 1.12;
    const x = (n) =>
      maxN === minN ? L : L + ((n - minN) / (maxN - minN)) * (W - L - R);
    const y = (v) => H - B - (v / maxY) * (H - B - T);

    let out = `<svg viewBox="0 0 ${W} ${H}"><text x="0" y="14" style="font-weight:700;fill:var(--ink)">${title}</text>`;
    for (let i = 0; i <= 4; i++) {
      const v = (maxY * i) / 4;
      out += `<line x1="${L}" x2="${W - R}" y1="${y(v)}" y2="${y(v)}" stroke="var(--border)"/>`;
      out += `<text x="2" y="${y(v) + 4}">${v.toFixed(1)}</text>`;
    }
    ns.forEach((n) => {
      out += `<text x="${x(n) - 8}" y="${H - 6}">${n}w</text>`;
    });
    series.forEach((s, k) => {
      const pts = s.values.map((v, i) => `${x(ns[i]).toFixed(1)},${y(v).toFixed(1)}`).join(" ");
      out += `<polyline fill="none" stroke="${s.color}" stroke-width="2.2" ${s.dash ? 'stroke-dasharray="4 4"' : ""} points="${pts}"/>`;
      s.values.forEach((v, i) => {
        out += `<circle cx="${x(ns[i]).toFixed(1)}" cy="${y(v).toFixed(1)}" r="3.5" fill="${s.color}"/>`;
      });
      out += `<text x="${112 + 86 * k}" y="14" style="fill:${s.color};font-weight:600">${s.name}</text>`;
    });
    return `<div class="chart-box">${out}</svg></div>`;
  }

  function median(arr) {
    const s = [...arr].sort((a, b) => a - b);
    const m = Math.floor(s.length / 2);
    return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
  }

  function renderDockerBenchmarks(jobs) {
    const clean = jobs.filter(
      (j) => j.status === "done" && !j.requeued && !j.failed_pages && j.workers > 0
    );
    const base = clean.find((j) => j.workers === 1);
    const byWorkers = {};
    clean
      .filter((j) => base && j.doc === base.doc)
      .forEach((j) => {
        (byWorkers[j.workers] = byWorkers[j.workers] || []).push(j.seconds);
      });
    const ns = Object.keys(byWorkers).map(Number).sort((a, b) => a - b);
    if (ns.length < 2) {
      $("docker-bench-doc").textContent = "Needs 1w + multi-worker";
      $("docker-charts").innerHTML = emptyChartSvg();
      $("docker-bench-table").innerHTML = "";
      return;
    }

    const med = {};
    ns.forEach((n) => (med[n] = median(byWorkers[n])));
    const S = ns.map((n) => med[1] / med[n]);
    const fs = ns
      .map((n, i) => (n > 1 ? (1 / S[i] - 1 / n) / (1 - 1 / n) : null))
      .filter((v) => v !== null);
    const f = Math.min(1, Math.max(0, fs.reduce((a, b) => a + b, 0) / fs.length));

    $("docker-bench-doc").textContent = `${base.name}, f=${(f * 100).toFixed(1)}%`;
    $("docker-charts").innerHTML = linearChartSvg("Speedup", ns, [
      { name: "Measured", color: "var(--accent)", values: S },
      { name: "Amdahl", color: "var(--ink)", values: ns.map((n) => 1 / (f + (1 - f) / n)), dash: true },
      { name: "Ideal", color: "var(--text-3)", values: ns, dash: true },
    ]);

    $("docker-bench-table").innerHTML =
      `<table><thead><tr><th>Workers</th><th>Median</th><th>Throughput</th><th>Speedup</th><th>Efficiency</th></tr></thead><tbody>` +
      ns
        .map(
          (n, i) =>
            `<tr><td>${n}w</td><td>${med[n].toFixed(2)} s</td><td>${(base.total / med[n]).toFixed(2)} p/s</td><td>${S[i].toFixed(2)}x</td><td>${(
              (S[i] / n) *
              100
            ).toFixed(0)}%</td></tr>`
        )
        .join("") +
      `</tbody></table>`;
  }

  async function renderDockerStatus(s) {
    s.workers.forEach((w) => workerSlot(w.id));
    $("docker-queued").textContent = `${s.queued} queued`;
    $("docker-workers").innerHTML =
      s.workers
        .map((w) => {
          const slot = workerSlot(w.id);
          const st = !w.alive
            ? "Stopped"
            : w.state === "busy"
            ? `Page ${esc(w.page)}`
            : "Idle";
          return `<div class="w-card ${w.alive ? "" : "dead"} w-${slot}">
            <div class="w-card-head">
              <span class="w-badge">W${slot}</span>
              <span class="w-id mono-id" title="${esc(w.id)}">${esc(w.id)}</span>
            </div>
            <div class="w-meta">
              <span>${st}</span>
              <span>${w.pages_done || 0} pages</span>
            </div>
          </div>`;
        })
        .join("") || `<div class="empty-state">No Docker workers connected.</div>`;

    if (s.jobs.length) {
      try {
        const jobRes = await fetch(`/api/jobs/${s.jobs[0].id}`, { cache: "no-store" });
        if (jobRes.ok) {
          renderDockerPageMap(await jobRes.json(), s.workers);
        }
      } catch {}
    }

    $("docker-jobs").innerHTML =
      s.jobs
        .slice(0, 12)
        .map(
          (j) =>
            `<tr>
              <td data-label="Document"><strong>${esc(j.name)}</strong></td>
              <td data-label="Pages">${j.done}/${j.total}${j.status === "failed" ? " err" : ""}</td>
              <td data-label="Workers">${j.workers}w</td>
              <td data-label="Time">${j.seconds.toFixed(2)} s</td>
              <td data-label="Re-queued">${j.requeued}</td>
              <td data-label="Text">${j.status === "done" ? `<a href="/api/jobs/${j.id}/text" target="_blank" rel="noopener">Open</a>` : ""}</td>
            </tr>`
        )
        .join("") || `<tr class="empty-row"><td colspan="6" data-label=""><div class="empty-state">No jobs yet.</div></td></tr>`;

    renderDockerBenchmarks(s.jobs);
  }

  function startDockerPolling() {
    if (state.dockerPollTimer) return;
    const tick = async () => {
      if (state.mode !== "docker" || !state.dockerAvailable) {
        state.dockerPollTimer = null;
        return;
      }
      await probeDocker();
      state.dockerPollTimer = setTimeout(tick, 800);
    };
    tick();
  }

  /* ======================== MODE SWITCHING & EVENTS ======================== */

  function switchMode(mode) {
    state.mode = mode;
    $("tab-browser").classList.toggle("active", mode === "browser");
    $("tab-browser").setAttribute("aria-selected", String(mode === "browser"));
    $("tab-docker").classList.toggle("active", mode === "docker");
    $("tab-docker").setAttribute("aria-selected", String(mode === "docker"));
    $("view-browser").classList.toggle("active", mode === "browser");
    $("view-docker").classList.toggle("active", mode === "docker");

    if (mode === "docker") {
      probeDocker().then(() => {
        if (state.dockerAvailable) startDockerPolling();
      });
    }
  }

  function bindEvents() {
    $("tab-browser").addEventListener("click", () => switchMode("browser"));
    $("tab-docker").addEventListener("click", () => switchMode("docker"));
    $("btn-run-bench").addEventListener("click", runBrowserBenchmark);
    $("btn-submit-lb").addEventListener("click", submitLeaderboard);
    $("btn-refresh-lb").addEventListener("click", () => {
      loadLeaderboard();
      showToast("Leaderboard refreshed");
    });

    $("lb-filters").querySelectorAll(".pill").forEach((pill) => {
      pill.addEventListener("click", () => {
        state.lbFilterCategory = pill.dataset.cat || "";
        $("lb-filters")
          .querySelectorAll(".pill")
          .forEach((p) => p.classList.toggle("active", p === pill));
        loadLeaderboard();
      });
    });

    // Docker setup popover in header
    const helpBtn = $("btn-docker-help");
    const helpPop = $("docker-help-popover");
    const closeHelp = $("btn-close-docker-help");
    if (helpBtn && helpPop) {
      const setHelpOpen = (open) => {
        helpPop.hidden = !open;
        helpBtn.setAttribute("aria-expanded", String(open));
      };
      helpBtn.addEventListener("click", (e) => {
        e.stopPropagation();
        setHelpOpen(helpPop.hidden);
      });
      if (closeHelp) {
        closeHelp.addEventListener("click", () => setHelpOpen(false));
      }
      document.addEventListener("click", (e) => {
        if (!helpPop.hidden && !helpPop.contains(e.target) && e.target !== helpBtn) {
          setHelpOpen(false);
        }
      });
      document.addEventListener("keydown", (e) => {
        if (e.key === "Escape" && !helpPop.hidden) {
          setHelpOpen(false);
          helpBtn.focus();
        }
      });
    }

    // Custom accessible drag-and-drop file input
    const fileInput = $("docker-file");
    const drop = $("docker-drop");

    $("btn-browse-pdf").addEventListener("click", (e) => {
      e.stopPropagation();
      fileInput.click();
    });

    $("btn-remove-file").addEventListener("click", (e) => {
      e.stopPropagation();
      setSelectedPdf(null);
    });

    $("docker-go").addEventListener("click", (e) => {
      e.stopPropagation();
      dockerUpload(state.selectedPdfFile);
    });

    fileInput.addEventListener("change", () => {
      if (fileInput.files && fileInput.files[0]) {
        setSelectedPdf(fileInput.files[0]);
      }
    });

    drop.addEventListener("click", (e) => {
      if (e.target.closest("button")) return;
      fileInput.click();
    });

    drop.addEventListener("keydown", (e) => {
      if (e.key === "Enter" || e.key === " ") {
        if (e.target.closest("button")) return;
        e.preventDefault();
        fileInput.click();
      }
    });

    drop.addEventListener("dragover", (e) => {
      e.preventDefault();
      drop.classList.add("over");
    });
    drop.addEventListener("dragleave", () => drop.classList.remove("over"));
    drop.addEventListener("drop", (e) => {
      e.preventDefault();
      drop.classList.remove("over");
      const dropped = e.dataTransfer && e.dataTransfer.files && e.dataTransfer.files[0];
      if (dropped) {
        if (dropped.type && dropped.type !== "application/pdf" && !dropped.name.toLowerCase().endsWith(".pdf")) {
          showToast("Please select a PDF file", "error");
          return;
        }
        setSelectedPdf(dropped);
      }
    });
  }

  async function init() {
    refreshIcons();
    initBrowserMatrix();
    bindEvents();
    await detectHardware();
    await Promise.all([loadLeaderboard(), probeDocker()]);
  }

  init();
})();
