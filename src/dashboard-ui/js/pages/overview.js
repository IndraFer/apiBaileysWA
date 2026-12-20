/** Overview Page — session status and gateway analytics */
(() => {
  const POLL_MS = 20000;
  const FOCUS_MIN_GAP_MS = 5000;
  const EVENT_MIN_GAP_MS = 10000;

  const state = {
    days: 7,
    charts: {},
    timer: null,
    stream: null,
    view: null,
    onVisibility: null,
  };

  function isActive(view) {
    return (
      state.view === view &&
      view?.root.isConnected &&
      !view.root.closest("#dashboard")?.classList.contains("hidden")
    );
  }

  function setText(id, text) {
    const element = document.getElementById(id);
    if (element) element.textContent = text;
  }

  function destroyCharts() {
    for (const chart of Object.values(state.charts)) chart?.destroy?.();
    state.charts = {};
  }

  function escapeHtml(value) {
    return String(value ?? "")
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;")
      .replace(/'/g, "&#39;");
  }

  function formatUptime(seconds) {
    const numeric = Number(seconds);
    if (!Number.isFinite(numeric) || numeric < 0) return "—";
    const d = Math.floor(numeric / 86400);
    const h = Math.floor((numeric % 86400) / 3600);
    const m = Math.floor((numeric % 3600) / 60);
    if (d > 0) return `${d}d ${h}h`;
    if (h > 0) return `${h}h ${m}m`;
    return `${m}m`;
  }

  function chartColors() {
    const styles = getComputedStyle(document.documentElement);
    const read = (name, fallback) => (styles.getPropertyValue(name) || fallback).trim();
    return {
      accent: read("--accent", "#22c55e"),
      text: read("--text-secondary", "#6b7280"),
      grid: read("--border", "#e5e7eb"),
      info: "#3b82f6",
      warn: "#f59e0b",
      danger: "#ef4444",
    };
  }

  function dailyAxisLabels({ days, generatedAt }) {
    const end = new Date(generatedAt ?? Date.now());
    return Array.from({ length: days }, (_, index) => {
      const day = new Date(end);
      day.setUTCDate(end.getUTCDate() - days + index + 1);
      return day.toISOString().slice(5, 10);
    });
  }

  // Keep the chart frame visible without inserting an artificial slice.
  function emptyRoutingRing(color) {
    return {
      id: "emptyRoutingRing",
      beforeDatasetsDraw(chart) {
        const arc = chart.getDatasetMeta(0).data[0];
        if (!arc || arc.outerRadius <= arc.innerRadius) return;
        const { ctx } = chart;
        ctx.save();
        ctx.strokeStyle = color;
        ctx.lineWidth = arc.outerRadius - arc.innerRadius;
        ctx.beginPath();
        ctx.arc(arc.x, arc.y, (arc.outerRadius + arc.innerRadius) / 2, 0, 2 * Math.PI);
        ctx.stroke();
        ctx.restore();
      },
    };
  }

  window.OverviewPage = {
    async render() {
      UI.setHtml(
        document.getElementById("page-content"),
        `
        <div class="overview-page" id="overview-page">
          <section class="card" aria-labelledby="dash-status-heading">
            <div class="card-header dash-header">
              <h3 id="dash-status-heading">Session Status</h3>
              <button class="btn btn-outline btn-sm" id="dash-refresh" type="button">Refresh</button>
            </div>
            <p class="dash-load-status text-sm text-muted" id="dash-load-status" role="status">Loading overview…</p>
            <div id="dash-sessions" class="hidden">
              <dl class="dash-health">
                <div class="dash-health-item"><dt>Connected</dt><dd id="dash-connected">—</dd></div>
                <div class="dash-health-item"><dt>Disconnected</dt><dd id="dash-disconnected">—</dd></div>
                <div class="dash-health-item"><dt>Gateway Uptime</dt><dd id="dash-uptime">—</dd></div>
              </dl>
              <div class="dash-attention hidden" id="dash-attention">
                <div>
                  <h4 id="dash-attention-title"></h4>
                  <p class="text-sm text-muted" id="dash-attention-text"></p>
                </div>
                <button class="btn btn-outline btn-sm hidden" id="dash-view-sessions" type="button">View Sessions</button>
              </div>
              <p class="dash-note" id="dash-session-note">Counts cover active connections for your account.</p>
            </div>
          </section>

          <section class="card hidden" id="dash-activity" aria-labelledby="dash-activity-heading">
            <div class="card-header"><h3 id="dash-activity-heading">Routing Activity</h3></div>
            <dl class="dash-health">
              <div class="dash-health-item"><dt>AI Replies</dt><dd id="dash-ai-replies">—</dd></div>
              <div class="dash-health-item"><dt>Average AI Latency</dt><dd id="dash-ai-latency">—</dd></div>
              <div class="dash-health-item"><dt>Routing Failures</dt><dd id="dash-routing-failures">—</dd></div>
            </dl>
            <p class="dash-note">These counters reset when the gateway restarts.</p>
            <details class="dash-activity-details" id="dash-charts" open>
              <summary class="dash-disclosure">Routing Charts</summary>
              <div class="dash-chart-content">
                <div class="dash-controls">
                  <label for="dash-range" class="text-sm text-muted">History Range</label>
                  <select id="dash-range" class="input">
                    <option value="7">Last 7 Days</option>
                    <option value="30">Last 30 Days</option>
                  </select>
                </div>
                <p class="dash-chart-status hidden" id="dash-chart-status" role="status"></p>
                <div class="dash-grid hidden" id="dash-chart-grid">
                  <div class="card">
                    <div class="card-header"><h4>Routing Decisions</h4></div>
                    <div class="dash-chart"><canvas id="chart-routing" role="img" aria-label="Routing decisions since restart"></canvas></div>
                    <p class="dash-note">Since restart. Skipped means the router did not reply.</p>
                  </div>
                  <div class="card">
                    <div class="card-header"><h4>Hourly Activity (24h)</h4></div>
                    <div class="dash-chart"><canvas id="chart-hourly" role="img" aria-label="Hourly AI replies and skips"></canvas></div>
                  </div>
                  <div class="card">
                    <div class="card-header"><h4>Daily Trend</h4></div>
                    <div class="dash-chart"><canvas id="chart-daily" role="img" aria-label="Daily AI replies and skips"></canvas></div>
                  </div>
                  <div class="card">
                    <div class="card-header"><h4>Top Sessions</h4></div>
                    <div class="dash-chart"><canvas id="chart-top" role="img" aria-label="Top sessions by AI replies and skips"></canvas></div>
                  </div>
                </div>
              </div>
            </details>
          </section>

          <details class="card hidden dash-diagnostics" id="dash-diagnostics">
            <summary class="dash-disclosure">
              Gateway Diagnostics<span class="badge badge-warning hidden" id="dash-dlq-count"></span>
            </summary>
            <div class="dash-diagnostics-content">
              <section class="hidden" id="dash-server-health-card">
                <h4>Server Health</h4>
                <div id="dash-server-health"></div>
              </section>
              <section class="hidden" id="dash-health-card">
                <h4>Integration Health</h4>
                <div id="dash-health" class="dash-health"></div>
              </section>
              <section>
                <h4>Server Information</h4>
                <div id="dash-server"></div>
              </section>
            </div>
          </details>
        </div>`,
      );

      const view = {
        root: document.getElementById("overview-page"),
        data: null,
        lastAttempt: 0,
        loading: false,
      };
      state.view = view;
      const range = document.getElementById("dash-range");
      range.value = String(state.days);
      range.addEventListener("change", () => {
        state.days = Number(range.value) || 7;
        void this.refresh(true);
      });
      document.getElementById("dash-charts").addEventListener("toggle", (event) => {
        if (!isActive(view)) return;
        if (event.currentTarget.open && view.data) this.renderCharts(view.data);
        else destroyCharts();
      });
      document.getElementById("dash-refresh").addEventListener("click", () => void this.refresh(true));
      document.getElementById("dash-view-sessions").addEventListener("click", () => window.App.navigate("sessions"));

      await this.refresh(true);
      if (isActive(view)) this.startLive();
    },

    async refresh(force = false) {
      const view = state.view;
      if (!isActive(view) || view.loading) return;
      if (!force && Date.now() - view.lastAttempt < 2000) return;
      const days = state.days;
      view.loading = true;
      view.lastAttempt = Date.now();
      const status = document.getElementById("dash-load-status");
      try {
        const [overviewRequest, statsRequest] = await Promise.allSettled([
          API.get(`/overview?days=${days}`),
          API.get("/stats"),
        ]);
        if (!isActive(view) || days !== state.days) return;
        const overview = overviewRequest.status === "fulfilled" ? overviewRequest.value : null;
        if (!overview?.success) {
          status.textContent = view.data
            ? "Could not refresh the overview. Showing the last loaded data."
            : "Could not load the overview. Choose Refresh to try again.";
          status.classList.remove("hidden");
          return;
        }
        view.data = overview.data;
        status.classList.add("hidden");
        this.renderData(view.data);
        const stats = statsRequest.status === "fulfilled" ? statsRequest.value : null;
        if (stats?.success) this.renderServer(stats.data);
        else setText("dash-server", "Server information is currently unavailable.");
      } finally {
        view.loading = false;
        // A change made during an in-flight request wins over its old range.
        if (days !== state.days && isActive(view)) void this.refresh(true);
      }
    },

    renderData(data) {
      const k = data.kpis;
      setText("dash-connected", k.connected);
      setText("dash-disconnected", k.disconnected);
      setText("dash-uptime", formatUptime(k.uptimeSeconds));
      setText("dash-ai-replies", k.aiReplies);
      setText("dash-ai-latency", k.avgLatencyMs ? `${(k.avgLatencyMs / 1000).toFixed(1)}s` : "—");
      setText("dash-routing-failures", k.failures);
      this.renderAttention(data);
      for (const id of ["dash-sessions", "dash-activity", "dash-diagnostics"]) {
        document.getElementById(id).classList.remove("hidden");
      }
      this.renderServerHealth(data.serverHealth);
      this.renderHealth(data.health);
      if (document.getElementById("dash-charts").open) this.renderCharts(data);
    },

    renderAttention(data) {
      const { kpis, meta, serverHealth } = data;
      const canManageSessions = meta.role === "admin" || meta.role === "manager";
      const stopped = Number(serverHealth?.sessions.closed || 0);
      const offline = kpis.disconnected + stopped > 0;
      const needsAttention = kpis.connected === 0 || offline;
      const display = document.getElementById("dash-attention");
      display.classList.toggle("hidden", !needsAttention);
      document.getElementById("dash-view-sessions").classList.toggle("hidden", !canManageSessions || !needsAttention);
      setText("dash-attention-title", kpis.connected === 0 ? "No Connected Sessions" : "Some Sessions Are Offline");
      setText("dash-attention-text", canManageSessions
        ? "Check Sessions to connect a number or review offline connections."
        : "Ask an administrator or manager to check the connection.");
      setText("dash-session-note", stopped
        ? `Counts cover active connections. ${stopped} saved ${stopped === 1 ? "session is" : "sessions are"} not running.`
        : "Counts cover active connections for your account.");

      const deadLetters = Number(serverHealth?.queue.deadLetters || 0);
      const badge = document.getElementById("dash-dlq-count");
      badge.textContent = `${deadLetters >= 500 ? "500+" : deadLetters} Dead ${deadLetters === 1 ? "Letter" : "Letters"}`;
      badge.classList.toggle("hidden", deadLetters === 0);
    },

    renderServer(stats) {
      const target = document.getElementById("dash-server");
      if (!target) return;
      const mem = stats.memoryUsage;
      const restricted = Boolean(stats.infoRestricted);
      const row = (label, value) =>
        `<tr><td class="text-muted">${label}</td><td>${value}</td></tr>`;

      UI.setHtml(
        target,
        `<div class="table-wrapper"><table>
          ${restricted ? row("System Info", '<span class="badge badge-warning">ADMIN ONLY</span>') : row("Environment", `<span class="badge badge-info">${escapeHtml(stats.environment)}</span>`)}
          ${restricted ? "" : row("Redis", `<span class="badge ${stats.redisEnabled ? "badge-success" : "badge-warning"}">${stats.redisEnabled ? "ENABLED" : "DISABLED"}</span>`)}
          ${restricted ? "" : row("Memory (RSS)", `${(mem.rss / 1024 / 1024).toFixed(1)} MB`)}
          ${restricted ? "" : row("Memory (Heap)", `${(mem.heapUsed / 1024 / 1024).toFixed(1)} / ${(mem.heapTotal / 1024 / 1024).toFixed(1)} MB`)}
          ${row("Version", escapeHtml(stats.version))}
        </table></div>`,
      );
    },

    renderServerHealth(health) {
      const card = document.getElementById("dash-server-health-card");
      const body = document.getElementById("dash-server-health");
      if (!card || !body) return;
      if (!health) {
        card.classList.add("hidden");
        return;
      }
      card.classList.remove("hidden");

      const ms = (value) => (value > 0 ? `${value} ms` : "—");
      const availability = health.availability;
      const target = 99.5;
      const tone =
        availability.percent === null ? "muted" : availability.percent >= target ? "ok" : "bad";

      const tiles = [
        {
          label: `Availability (${availability.days}d)`,
          value: availability.percent === null ? "no data" : `${availability.percent}%`,
          tone,
          hint: `${availability.requests} call(s) · ${availability.serverErrors} 5xx`,
        },
        {
          label: "Send failures",
          value: String(health.failures.send),
          tone: health.failures.send > 0 ? "warn" : "ok",
          hint: `${health.failures.timeout} timeout`,
        },
        {
          label: "Reconnects",
          value: String(health.reconnects.attempts),
          tone: health.reconnects.attempts > 0 ? "warn" : "ok",
          hint:
            health.reconnects.successRate === null
              ? "no attempts"
              : `${health.reconnects.successRate}% ok · last ${Math.round(health.reconnects.lastDowntimeMs / 1000)}s`,
        },
        {
          label: "Queues",
          value: `${health.queue.broadcast} / ${health.queue.aiPending}`,
          tone: health.queue.deadLetters > 0 ? "warn" : "muted",
          hint: `broadcast / AI · ${health.queue.deadLetters} dead`,
        },
      ];

      const latencyRows = [
        ["API", health.api.latency],
        ["sendMessage", health.send],
        ["inbound", health.inbound],
      ];

      UI.setHtml(
        body,
        `
        <div class="dash-health">
          ${tiles
            .map(
              (tile) => `<div class="dash-health-item">
                <span class="text-muted text-xs">${escapeHtml(tile.label)}</span>
                <strong class="dash-health-${tile.tone}">${escapeHtml(tile.value)}</strong>
                <small class="text-muted text-xs">${escapeHtml(tile.hint)}</small>
              </div>`,
            )
            .join("")}
        </div>
        <div class="table-wrapper u-mt-05"><table>
          <thead><tr><th>Latency</th><th>P50</th><th>P95</th><th>P99</th><th>Samples</th></tr></thead>
          <tbody>
            ${latencyRows
              .map(
                ([label, values]) => `<tr>
                  <td>${escapeHtml(label)}</td>
                  <td>${escapeHtml(ms(values.p50))}</td>
                  <td>${escapeHtml(ms(values.p95))}</td>
                  <td>${escapeHtml(ms(values.p99))}</td>
                  <td class="text-muted text-xs">${values.count ?? health.api.requests}</td>
                </tr>`,
              )
              .join("")}
          </tbody>
        </table></div>
        <p class="dash-note">
          Sessions: ${health.sessions.open} open · ${health.sessions.connecting} connecting ·
          ${health.sessions.needsQr} need QR · ${health.sessions.closed} closed.
          Latency and failure counters are since restart; availability comes from the daily history.
        </p>`,
      );
    },

    renderHealth(health) {
      const card = document.getElementById("dash-health-card");
      const body = document.getElementById("dash-health");
      if (!card || !body) return;
      if (!health) {
        card.classList.add("hidden");
        return;
      }
      card.classList.remove("hidden");

      const ok = Number(health.webhookOk || 0);
      const failed = Number(health.webhookFailed || 0);
      const total = ok + failed;
      const rate = total > 0 ? Math.round((ok / total) * 100) : null;

      const items = [
        {
          label: "Webhook delivery",
          value: rate === null ? "no data" : `${rate}%`,
          tone: rate === null ? "muted" : rate >= 95 ? "ok" : rate >= 80 ? "warn" : "bad",
        },
        {
          label: "Dead letters",
          value: String(health.deadLetters),
          tone: health.deadLetters > 0 ? "warn" : "ok",
        },
        { label: "Memory scopes", value: String(health.memoryScopes), tone: "muted" },
        { label: "Redis", value: health.redis ? "enabled" : "file only", tone: "muted" },
      ];

      UI.setHtml(
        body,
        items
          .map(
            (item) => `<div class="dash-health-item">
              <span class="text-muted text-xs">${escapeHtml(item.label)}</span>
              <strong class="dash-health-${item.tone}">${escapeHtml(item.value)}</strong>
            </div>`,
          )
          .join(""),
      );
    },

    renderCharts(data) {
      destroyCharts();
      const routingTotals = [data.routing.ai, data.routing.static, data.routing.skipped, data.routing.failed];
      const hasDecisions = routingTotals.some(Boolean);
      const hasDaily = data.daily.some(({ ai, skipped }) => ai || skipped);
      const hasActivity = hasDecisions || hasDaily ||
        data.hourly.some(({ ai, skipped }) => ai || skipped) ||
        data.topSessions.some(({ ai, skipped }) => ai || skipped);
      const chartAvailable = typeof window.Chart === "function";
      const status = document.getElementById("dash-chart-status");
      status.textContent = !chartAvailable
        ? "Charts could not load. The counts above are still available."
        : hasActivity ? "" : "No routing data to plot yet.";
      status.classList.toggle("hidden", !status.textContent);
      document.getElementById("dash-chart-grid").classList.toggle("hidden", !chartAvailable);
      if (!chartAvailable) return;

      const color = chartColors();
      const base = {
        responsive: true,
        maintainAspectRatio: false,
        animation: window.matchMedia("(prefers-reduced-motion: reduce)").matches ? false : { duration: 250 },
        plugins: { legend: { labels: { color: color.text, boxWidth: 12 } } },
      };

      const routingCanvas = document.getElementById("chart-routing");
      if (routingCanvas) {
        state.charts.routing = new window.Chart(routingCanvas, {
          type: "doughnut",
          data: {
            labels: ["AI", "Static", "Skipped", "Failed"],
            datasets: [
              {
                data: routingTotals,
                backgroundColor: [color.accent, color.info, color.warn, color.danger],
                borderWidth: 0,
              },
            ],
          },
          options: { ...base, cutout: "62%" },
          plugins: hasDecisions ? [] : [emptyRoutingRing(color.grid)],
        });
      }

      const hourlyCanvas = document.getElementById("chart-hourly");
      if (hourlyCanvas) {
        state.charts.hourly = new window.Chart(hourlyCanvas, {
          type: "bar",
          data: {
            labels: data.hourly.map((bucket) => `${String(bucket.hour).padStart(2, "0")}:00`),
            datasets: [
              {
                label: "AI",
                data: data.hourly.map((bucket) => bucket.ai),
                backgroundColor: color.accent,
                stack: "s",
              },
              {
                label: "Skipped",
                data: data.hourly.map((bucket) => bucket.skipped),
                backgroundColor: color.warn,
                stack: "s",
              },
            ],
          },
          options: {
            ...base,
            scales: {
              x: {
                stacked: true,
                ticks: { color: color.text, maxRotation: 0 },
                grid: { display: false },
              },
              y: {
                stacked: true,
                beginAtZero: true,
                ticks: { color: color.text, precision: 0 },
                grid: { color: color.grid },
              },
            },
          },
        });
      }

      const dailyCanvas = document.getElementById("chart-daily");
      if (dailyCanvas) {
        state.charts.daily = new window.Chart(dailyCanvas, {
          type: "line",
          data: {
            labels: data.daily.length ? data.daily.map((row) => row.day.slice(5)) : dailyAxisLabels(data.meta),
            datasets: [
              {
                label: "AI",
                data: data.daily.map((row) => row.ai),
                borderColor: color.accent,
                backgroundColor: `${color.accent}33`,
                fill: true,
                tension: 0.3,
              },
              {
                label: "Skipped",
                data: data.daily.map((row) => row.skipped),
                borderColor: color.warn,
                backgroundColor: "transparent",
                tension: 0.3,
              },
            ],
          },
          options: {
            ...base,
            scales: {
              x: { ticks: { color: color.text }, grid: { display: false } },
              y: {
                beginAtZero: true,
                ticks: { color: color.text, precision: 0 },
                grid: { color: color.grid },
              },
            },
          },
        });
      }

      const topCanvas = document.getElementById("chart-top");
      if (topCanvas) {
        state.charts.top = new window.Chart(topCanvas, {
          type: "bar",
          data: {
            labels: data.topSessions.map((row) => window.App.getSessionLabel(row.sessionId)),
            datasets: [
              {
                label: "AI + skipped",
                data: data.topSessions.map((row) => row.ai + row.skipped),
                backgroundColor: color.info,
              },
            ],
          },
          options: {
            ...base,
            indexAxis: "y",
            plugins: { legend: { display: false } },
            scales: {
              x: {
                beginAtZero: true,
                ticks: { color: color.text, precision: 0 },
                grid: { color: color.grid },
              },
              y: { ticks: { color: color.text }, grid: { display: false } },
            },
          },
        });
      }
    },

    /**
     * Live updates without hammering the API: SSE events and a poll while the
     * page is visible, both coalesced. Hidden tab stops everything, and coming
     * back refreshes at most once every few seconds.
     */
    startLive() {
      this.stopLive();
      const view = state.view;
      if (!isActive(view)) return;

      if (!state.onVisibility) {
        state.onVisibility = () => {
          if (document.hidden) {
            this.stopLive();
            return;
          }
          if (Date.now() - view.lastAttempt >= FOCUS_MIN_GAP_MS) void this.refresh(true);
          this.startLive();
        };
        document.addEventListener("visibilitychange", state.onVisibility);
      }
      if (document.hidden) return;

      state.timer = setInterval(() => {
        if (!isActive(view)) this.stopLive();
        else if (!document.hidden) void this.refresh();
      }, POLL_MS);

      if (!window.App.hasCapability({ role: view.data?.meta.role }, "viewEvents")) return;
      try {
        state.stream = new EventSource("/dashboard/api/events/stream");
        state.stream.addEventListener("baileys-event", () => {
          if (document.hidden || !isActive(view)) return;
          if (Date.now() - view.lastAttempt < EVENT_MIN_GAP_MS) return;
          void this.refresh(true);
        });
      } catch {
        state.stream = null;
      }
    },

    stopLive() {
      if (state.timer) clearInterval(state.timer);
      state.timer = null;
      if (state.stream) state.stream.close();
      state.stream = null;
    },

    destroy() {
      state.view = null;
      this.stopLive();
      if (state.onVisibility) document.removeEventListener("visibilitychange", state.onVisibility);
      state.onVisibility = null;
      destroyCharts();
    },
  };
})();
