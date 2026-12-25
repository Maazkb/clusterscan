"use strict";

(function () {
  const $ = (id) => document.getElementById(id);
  const esc = (s) =>
    String(s ?? "").replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);

  const WORKER_COLORS = [
    "#1d5fd6",
    "#d9480f",
    "#0b7a75",
    "#7c3aed",
    "#be185d",
    "#4d7c0f",
    "#0369a1",
    "#b45309",
  ];

  const BROWSER_BENCH = {
    version: "browser-v1",
    env: "browser-wasm",
    docId: "356388c20333",
    pages: 10,
    pdfUrl: "/benchmark-sample.pdf",
    renderScale: 2.0, // ~144 DPI: crisp for OCR & memory-safe on mobile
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
    lastSubmittedId: null,
    lbEntries: [],
    lbFilterCategory: "",
    dockerAvailable: false,
    dockerPollTimer: null,
    dockerSeenWorkers: [],
  };

  function workerColor(indexOrId) {
    if (typeof indexOrId === "number") {
      return WORKER_COLORS[indexOrId % WORKER_COLORS.length];
    }
    if (!state.dockerSeenWorkers.includes(indexOrId)) {
      state.dockerSeenWorkers.push(indexOrId);
    }
    return WORKER_COLORS[state.dockerSeenWorkers.indexOf(indexOrId) % WORKER_COLORS.length];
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
      const preferred = brands.find(
        (b) => !/not.?a.?brand|chromium/i.test(b.brand)
      ) || brands.find((b) => /chromium/i.test(b.brand));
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
    if (isIpad || /Tablet|PlayBook|Silk/i.test(ua) || (/Android/i.test(ua) && !/Mobile/i.test(ua))) {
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
    if (mem >= 8) return `≥ ${mem} GB (cap)`;
    return `${mem} GB`;
  }

  function renderHardwareSpecs(hw) {
    $("hw-cat").textContent = hw.device_category;
    $("hw-os").textContent = hw.os;
    $("hw-browser").textContent = hw.browser;
    $("hw-arch").textContent = hw.architecture;
    $("hw-cores").textContent = hw.logical_cores ? `${hw.logical_cores}` : "Unavailable";
    $("hw-mem").textContent = formatMemory(hw.device_memory_gb);

    const coreText = hw.logical_cores ? `${hw.logical_cores} logical cores` : "Cores n/a";
    $("top-hw-pill").textContent = `${coreText} · ${hw.device_category} · ${hw.os}`;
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
          `<button type="button" class="seg-btn ${n === state.selectedWorkers ? "active" : ""}" data-w="${n}">${n}w</button>`
      )
      .join("");

    seg.querySelectorAll(".seg-btn").forEach((btn) => {
      btn.addEventListener("click", () => {
        if (state.running) return;
        state.selectedWorkers = Number(btn.dataset.w);
        seg.querySelectorAll(".seg-btn").forEach((b) =>
          b.classList.toggle("active", Number(b.dataset.w) === state.selectedWorkers)
        );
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
      tile.innerHTML = `<span>${i}</span><span class="tile-sub">wait</span>`;
      tile.title = `Page ${i}: waiting`;
      box.appendChild(tile);
    }
  }

  function setBrowserTile(pageNum, status, workerIdx, sec) {
    const tile = $(`btile-${pageNum}`);
    if (!tile) return;
    if (status === "busy") {
      const col = workerColor(workerIdx);
      tile.className = "tile busy";
      tile.style.borderColor = col;
      tile.style.background = "#ffffff";
      tile.style.color = "#13181e";
      tile.innerHTML = `<span>${pageNum}</span><span class="tile-sub">W${workerIdx + 1}</span>`;
      tile.title = `Page ${pageNum}: reading on Web Worker ${workerIdx + 1}`;
    } else if (status === "done") {
      const col = workerColor(workerIdx);
      tile.className = "tile done";
      tile.style.borderColor = col;
      tile.style.background = col;
      tile.style.color = "#ffffff";
      tile.innerHTML = `<span>${pageNum}</span><span class="tile-sub">${sec.toFixed(1)}s</span>`;
      tile.title = `Page ${pageNum}: completed by Web Worker ${workerIdx + 1} in ${sec.toFixed(2)}s`;
    } else if (status === "failed") {
      tile.className = "tile failed";
      tile.style.borderColor = "";
      tile.style.background = "";
      tile.style.color = "";
      tile.innerHTML = `<span>${pageNum}</span><span class="tile-sub">err</span>`;
      tile.title = `Page ${pageNum}: OCR failed`;
    }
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
    // Cross-origin safe Blob worker for PDF.js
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

    $("btn-run-bench").disabled = true;
    $("btn-submit-lb").disabled = true;
    $("worker-seg").querySelectorAll(".seg-btn").forEach((b) => (b.disabled = true));
    $("submit-msg").className = "submit-msg";
    $("submit-msg").textContent = "Benchmark in progress...";
    $("bench-progress").style.width = "0%";
    $("bench-timer").textContent = "0.00 s";
    initBrowserMatrix();

    let workers = [];
    let timerHandle = null;

    try {
      $("bench-stage").textContent = "Preloading PDF.js, Tesseract.js WASM & standard 10-page PDF (not timed)...";
      await ensureBrowserLibs();

      if (!state.pdfBytesCache) {
        const res = await fetch(BROWSER_BENCH.pdfUrl, { cache: "force-cache" });
        if (!res.ok) throw new Error(`Failed to fetch benchmark PDF (${res.status})`);
        state.pdfBytesCache = await res.arrayBuffer();
      }

      $("bench-stage").textContent = `Initializing ${workerCount} Tesseract Web Worker${workerCount > 1 ? "s" : ""} (not timed)...`;
      workers = await Promise.all(
        Array.from({ length: workerCount }, () =>
          window.Tesseract.createWorker("eng", 1, { logger: () => {} })
        )
      );

      // Copy buffer because PDF.js transfers/detaches ArrayBuffer to its worker
      const pdfDoc = await window.pdfjsLib.getDocument({
        data: state.pdfBytesCache.slice(0),
      }).promise;
      const totalPages = pdfDoc.numPages;

      // Start genuine execution timer AFTER downloads & worker initialization
      $("bench-stage").textContent = `Running OCR on ${totalPages} pages with ${workerCount} Web Worker${workerCount > 1 ? "s" : ""}...`;
      const benchStart = performance.now();
      timerHandle = setInterval(() => {
        $("bench-timer").textContent = `${((performance.now() - benchStart) / 1000).toFixed(2)} s`;
      }, 80);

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

      // Producer: render pages sequentially via PDF.js and enqueue blobs immediately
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
          const blob = await new Promise((resolve) =>
            canvas.toBlob(resolve, "image/png")
          );
          renderSeconds += (performance.now() - t0) / 1000;
          queue.push({ pageNum, blob });
          notifyWorkers();
        }
        producerDone = true;
        notifyWorkers();
      })();

      // Consumers: idle Web Workers dynamically pull rendered pages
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
            $("bench-progress").style.width = `${Math.round((completed / totalPages) * 100)}%`;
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

      $("bench-timer").textContent = `${totalSeconds.toFixed(2)} s`;
      $("bench-stage").textContent = `Completed ${totalPages} pages on ${workerCount} Web Worker${workerCount > 1 ? "s" : ""}.`;
      $("res-total").textContent = `${totalSeconds.toFixed(2)} s`;
      $("res-pps").textContent = `${throughput.toFixed(2)} p/s`;
      $("res-split").textContent = `${renderSeconds.toFixed(1)}s / ${ocrSeconds.toFixed(1)}s`;
      $("res-markers").textContent = `${markersVerified}/${totalPages}`;

      $("btn-submit-lb").disabled = markersVerified < 8;
      if (markersVerified >= 8) {
        $("submit-msg").className = "submit-msg ok";
        $("submit-msg").textContent = "Run verified. Add an optional device label and click Submit Result.";
      } else {
        $("submit-msg").className = "submit-msg err";
        $("submit-msg").textContent = `OCR integrity below threshold (${markersVerified}/${totalPages} markers). Please re-run.`;
      }

      renderComparisonBars();
    } catch (err) {
      $("bench-stage").textContent = `Benchmark error: ${err.message}`;
      $("submit-msg").className = "submit-msg err";
      $("submit-msg").textContent = err.message;
    } finally {
      if (timerHandle) clearInterval(timerHandle);
      await Promise.all(workers.map((w) => w.terminate().catch(() => {})));
      state.running = false;
      $("btn-run-bench").disabled = false;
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
          ? ` · best ${data.summary.fastest_seconds.toFixed(2)}s`
          : "";
      $("lb-summary-badge").textContent = `${count} run${count === 1 ? "" : "s"}${fastest}`;
      renderComparisonBars();
      renderLeaderboardTable();
    } catch {
      $("lb-summary-badge").textContent = "Offline";
      $("lb-tbody").innerHTML =
        `<tr><td colspan="6" class="empty-state">Could not reach /api/leaderboard.</td></tr>`;
    }
  }

  function displayDeviceName(entry) {
    if (entry.device_label) return entry.device_label;
    return `${entry.os} · ${entry.browser}`;
  }

  function renderComparisonBars() {
    const box = $("compare-bars");
    const rows = state.lbEntries.slice(0, 5).map((e) => ({
      name: displayDeviceName(e),
      pps: e.throughput_pps,
      sec: e.total_seconds,
      self: e.id && e.id === state.lastSubmittedId,
    }));

    if (state.latestResult && !rows.some((r) => r.self)) {
      const label = $("device-label").value.trim() || "Your latest run";
      rows.push({
        name: `${label} (this run)`,
        pps: state.latestResult.throughput_pps,
        sec: state.latestResult.total_seconds,
        self: true,
      });
    }

    if (!rows.length) {
      box.innerHTML = `<div class="empty-state">Run the benchmark or submit a device to see live comparisons.</div>`;
      return;
    }

    rows.sort((a, b) => b.pps - a.pps);
    const maxPps = Math.max(0.01, ...rows.map((r) => r.pps));
    box.innerHTML = rows
      .slice(0, 6)
      .map((r) => {
        const pct = Math.max(4, Math.round((r.pps / maxPps) * 100));
        return `<div class="bar-row">
          <div class="bar-name ${r.self ? "self" : ""}" title="${esc(r.name)}">${esc(r.name)}</div>
          <div class="bar-track"><div class="bar-fill ${r.self ? "self" : ""}" style="width:${pct}%"></div></div>
          <div class="bar-val mono">${r.pps.toFixed(2)} p/s</div>
        </div>`;
      })
      .join("");
  }

  function renderLeaderboardTable() {
    const tbody = $("lb-tbody");
    if (!state.lbEntries.length) {
      tbody.innerHTML = `<tr><td colspan="6" class="empty-state">No submissions yet for this filter. Be the first to run &amp; submit!</td></tr>`;
      return;
    }
    tbody.innerHTML = state.lbEntries
      .map((e, i) => {
        const isSelf = e.id === state.lastSubmittedId;
        const specs = [
          e.logical_cores ? `${e.logical_cores}c` : "?c",
          e.device_memory_gb ? (e.device_memory_gb >= 8 ? `≥${e.device_memory_gb}GB` : `${e.device_memory_gb}GB`) : "mem n/a",
        ].join(" · ");
        const sub = e.device_label
          ? `${e.device_category} · ${e.os} · ${e.browser}`
          : `${e.device_category} · ${e.architecture}`;
        return `<tr class="${isSelf ? "highlight-row" : ""}">
          <td class="mono">${i + 1}</td>
          <td><strong>${esc(displayDeviceName(e))}</strong><span class="sub-cell">${esc(sub)}</span></td>
          <td class="mono">${esc(specs)}</td>
          <td class="mono">${e.workers}w</td>
          <td class="mono">${e.total_seconds.toFixed(2)} s</td>
          <td class="mono"><strong>${e.throughput_pps.toFixed(2)} p/s</strong></td>
        </tr>`;
      })
      .join("");
  }

  async function submitLeaderboard() {
    if (!state.latestResult) return;
    $("btn-submit-lb").disabled = true;
    $("submit-msg").className = "submit-msg";
    $("submit-msg").textContent = "Submitting to public leaderboard...";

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
        throw new Error(data.detail || `Submission failed (HTTP ${res.status})`);
      }
      state.lastSubmittedId = data.entry ? data.entry.id : null;
      $("submit-msg").className = "submit-msg ok";
      $("submit-msg").textContent = "Published to public leaderboard!";
      await loadLeaderboard();
    } catch (err) {
      $("submit-msg").className = "submit-msg err";
      $("submit-msg").textContent = err.message;
      $("btn-submit-lb").disabled = false;
    }
  }

  /* ======================== DOCKER CLUSTER MODE ======================== */

  async function probeDocker() {
    try {
      const res = await fetch("/api/status", { cache: "no-store" });
      if (!res.ok) throw new Error("not available");
      const data = await res.json();
      if (!Array.isArray(data.workers)) throw new Error("unexpected payload");
      state.dockerAvailable = true;
      $("docker-dot").classList.add("online");
      $("docker-online-ui").style.display = "grid";
      $("docker-offline-ui").style.display = "none";
      renderDockerStatus(data);
    } catch {
      state.dockerAvailable = false;
      $("docker-dot").classList.remove("online");
      $("docker-online-ui").style.display = "none";
      $("docker-offline-ui").style.display = "grid";
    }
  }

  async function dockerUpload(file) {
    if (!file) {
      $("docker-msg").textContent = "Choose a PDF first.";
      return;
    }
    $("docker-msg").textContent = `Uploading ${file.name}...`;
    try {
      const res = await fetch(`/api/jobs?name=${encodeURIComponent(file.name)}`, {
        method: "POST",
        body: file,
      });
      if (res.ok) {
        $("docker-msg").textContent = `Processing ${file.name} on Docker workers...`;
      } else {
        const err = await res.json().catch(() => ({}));
        $("docker-msg").textContent = err.detail || `Upload failed (${res.status})`;
      }
    } catch {
      $("docker-msg").textContent = "Coordinator unreachable.";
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
      let style = "";
      let tip = `Page ${n}: waiting`;
      if (p && p.error) {
        cls += " failed";
        tip = `Page ${n}: failed`;
      } else if (p) {
        const c = workerColor(p.worker);
        cls += " done";
        style = `background:${c};border-color:${c}`;
        tip = `Page ${n}: read by ${p.worker} in ${p.seconds}s`;
      } else if (busy.has(n)) {
        const c = workerColor(busy.get(n));
        cls += " busy";
        style = `border-color:${c}`;
        tip = `Page ${n}: reading on ${busy.get(n)}`;
      }
      if (el.className !== cls) el.className = cls;
      if (el.getAttribute("style") !== style) el.setAttribute("style", style);
      el.title = tip;
      el.textContent = n;
    }

    $("docker-job-title").textContent = job.name;
    $("docker-job-sub").textContent =
      job.status === "failed"
        ? `Failed: ${job.error}`
        : `${job.done} of ${job.total} pages read` +
          (job.requeued ? `, ${job.requeued} recovered` : "");
    $("docker-job-time").textContent = `${job.seconds.toFixed(1)} s`;
  }

  function linearChartSvg(title, ns, series) {
    const W = 360, H = 175, L = 36, R = 14, B = 24, T = 24;
    const minN = Math.min(...ns);
    const maxN = Math.max(...ns);
    const maxY = Math.max(1, ...series.flatMap((s) => s.values)) * 1.12;
    const x = (n) =>
      maxN === minN ? L : L + ((n - minN) / (maxN - minN)) * (W - L - R);
    const y = (v) => H - B - (v / maxY) * (H - B - T);

    let out = `<svg viewBox="0 0 ${W} ${H}"><text x="0" y="13" style="font-weight:600;fill:#13181e">${title}</text>`;
    for (let i = 0; i <= 4; i++) {
      const v = (maxY * i) / 4;
      out += `<line x1="${L}" x2="${W - R}" y1="${y(v)}" y2="${y(v)}" stroke="#e6e1d6"/>`;
      out += `<text x="2" y="${y(v) + 4}">${v.toFixed(1)}</text>`;
    }
    ns.forEach((n) => {
      out += `<text x="${x(n) - 7}" y="${H - 6}">${n}w</text>`;
    });
    series.forEach((s, k) => {
      const pts = s.values.map((v, i) => `${x(ns[i]).toFixed(1)},${y(v).toFixed(1)}`).join(" ");
      out += `<polyline fill="none" stroke="${s.color}" stroke-width="2.2" points="${pts}"/>`;
      s.values.forEach((v, i) => {
        out += `<circle cx="${x(ns[i]).toFixed(1)}" cy="${y(v).toFixed(1)}" r="3.2" fill="${s.color}"/>`;
      });
      out += `<text x="${105 + 82 * k}" y="13" style="fill:${s.color}">${s.name}</text>`;
    });
    return out + "</svg>";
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
      $("docker-bench-doc").textContent = "Run same PDF with 1w + multi-worker";
      $("docker-charts").innerHTML = "";
      $("docker-bench-table").innerHTML =
        `<div class="empty-state">Upload the same PDF with 1 worker, then more workers, to compare Docker Native scaling.</div>`;
      return;
    }

    const med = {};
    ns.forEach((n) => (med[n] = median(byWorkers[n])));
    const S = ns.map((n) => med[1] / med[n]);
    const fs = ns
      .map((n, i) => (n > 1 ? (1 / S[i] - 1 / n) / (1 - 1 / n) : null))
      .filter((v) => v !== null);
    const f = Math.min(1, Math.max(0, fs.reduce((a, b) => a + b, 0) / fs.length));

    $("docker-bench-doc").textContent = `${base.name} · f=${(f * 100).toFixed(1)}%`;
    $("docker-charts").innerHTML =
      linearChartSvg("Speedup", ns, [
        { name: "Measured", color: "#1d5fd6", values: S },
        { name: "Amdahl", color: "#d9480f", values: ns.map((n) => 1 / (f + (1 - f) / n)) },
        { name: "Ideal", color: "#8a94a0", values: ns },
      ]) +
      linearChartSvg("Efficiency", ns, [
        { name: "S / N", color: "#0b7a75", values: ns.map((n, i) => S[i] / n) },
      ]);

    $("docker-bench-table").innerHTML =
      `<table><thead><tr><th>Workers</th><th>Median</th><th>Throughput</th><th>Speedup</th><th>Efficiency</th></tr></thead><tbody class="mono">` +
      ns
        .map(
          (n, i) =>
            `<tr><td>${n}w</td><td>${med[n].toFixed(2)} s</td><td>${(base.total / med[n]).toFixed(2)} p/s</td><td>${S[i].toFixed(2)}&times;</td><td>${(
              (S[i] / n) *
              100
            ).toFixed(0)}%</td></tr>`
        )
        .join("") +
      `</tbody></table>`;
  }

  async function renderDockerStatus(s) {
    s.workers.forEach((w) => workerColor(w.id));
    $("docker-queued").textContent = `${s.queued} queued`;
    $("docker-workers").innerHTML =
      s.workers
        .map((w) => {
          const st = !w.alive
            ? "Stopped"
            : w.state === "busy"
            ? `Page ${esc(w.page)}`
            : "Idle";
          return `<div class="w-card ${w.alive ? "" : "dead"}" style="border-left-color:${workerColor(w.id)}">
            <div class="w-id mono">${esc(w.id)}</div>
            <div>${st} · <span class="mono">${w.pages_done || 0}p</span></div>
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
              <td>${esc(j.name)}</td>
              <td class="mono">${j.done}/${j.total}${j.status === "failed" ? " err" : ""}</td>
              <td class="mono">${j.workers}w</td>
              <td class="mono">${j.seconds.toFixed(2)} s</td>
              <td class="mono">${j.requeued}</td>
              <td>${j.status === "done" ? `<a href="/api/jobs/${j.id}/text" target="_blank">Open</a>` : ""}</td>
            </tr>`
        )
        .join("") || `<tr><td colspan="6" class="empty-state">No jobs yet.</td></tr>`;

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
      state.dockerPollTimer = setTimeout(tick, 750);
    };
    tick();
  }

  /* ======================== MODE SWITCHING & INIT ======================== */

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

    $("lb-filters").querySelectorAll(".pill").forEach((pill) => {
      pill.addEventListener("click", () => {
        state.lbFilterCategory = pill.dataset.cat || "";
        $("lb-filters").querySelectorAll(".pill").forEach((p) => p.classList.toggle("active", p === pill));
        loadLeaderboard();
      });
    });

    $("docker-go").addEventListener("click", () => dockerUpload($("docker-file").files[0]));
    const drop = $("docker-drop");
    drop.addEventListener("dragover", (e) => {
      e.preventDefault();
      drop.classList.add("over");
    });
    drop.addEventListener("dragleave", () => drop.classList.remove("over"));
    drop.addEventListener("drop", (e) => {
      e.preventDefault();
      drop.classList.remove("over");
      dockerUpload(e.dataTransfer.files[0]);
    });
  }

  async function init() {
    if (window.lucide && typeof window.lucide.createIcons === "function") {
      window.lucide.createIcons();
    }
    initBrowserMatrix();
    bindEvents();
    await detectHardware();
    await Promise.all([loadLeaderboard(), probeDocker()]);
  }

  init();
})();
