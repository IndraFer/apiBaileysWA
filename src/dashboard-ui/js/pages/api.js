/** REST API page: scoped API keys and the inbound request audit log. */
(() => {
  // Cannot collide with a session ID or replace the dashboard's active session.
  const GLOBAL_SESSION = "scope:global-send";
  const state = {
    keys: [],
    logs: [],
    sessions: [],
    timer: null,
    creating: false,
    canCreateGlobal: false,
  };

  const esc = (value) => window.UI.escapeHtml(value);

  function scopeLabel(sessions) {
    if (!Array.isArray(sessions) || sessions.length === 0 || sessions.includes("*"))
      return "Legacy global — cannot send";
    return sessions
      .map((id) => {
        const session = state.sessions.find((entry) => entry.sessionId === id);
        return session ? UI.sessionLabel(session, state.sessions) : window.App.getSessionLabel(id);
      })
      .join(", ");
  }

  function statusBadge(status) {
    const tone =
      status >= 200 && status < 300
        ? "badge-success"
        : status >= 500
          ? "badge-danger"
          : "badge-warning";
    return `<span class="badge ${tone}">${esc(status)}</span>`;
  }

  function formatTime(value) {
    if (!value) return "—";
    const date = new Date(value);
    return Number.isNaN(date.getTime()) ? esc(value) : date.toLocaleString();
  }

  /** Sessions that already have a key are not offered twice. */
  function boundSessions() {
    const used = new Set();
    for (const key of state.keys) {
      for (const id of key.sessions || []) {
        if (id && id !== "*") used.add(id);
      }
    }
    return used;
  }

  function updateCreateForm() {
    const select = document.getElementById("key-session");
    const button = document.getElementById("btn-create-key");
    const help = document.getElementById("key-session-help");
    if (!select || !button || !help) return;
    button.disabled = state.creating || !select.value;
    help.textContent =
      select.value === GLOBAL_SESSION
        ? "Use this key for unified send. Each request must specify a session ID or its exact, unique name."
        : "A Session Key is bound to one session. Sessions that already have a key are not listed.";
  }

  function refreshSessionOptions() {
    const select = document.getElementById("key-session");
    if (!select) return;

    const previous = select.value;
    const used = boundSessions();
    const available = state.sessions.filter(({ sessionId }) => !used.has(sessionId));
    const placeholder =
      available.length || state.canCreateGlobal
        ? "Select a session…"
        : state.sessions.length
          ? "All sessions already have a key"
          : "No session available";
    const options = [`<option value="" disabled>${placeholder}</option>`];
    if (state.canCreateGlobal) {
      options.push(`<option value="${GLOBAL_SESSION}">Global Session</option>`);
    }
    for (const session of available) {
      options.push(
        `<option value="${esc(session.sessionId)}">${esc(UI.sessionLabel(session, state.sessions))}</option>`,
      );
    }
    UI.setHtml(select, options.join(""));

    const preferred = window.App?.getSelectedSessionId?.();
    const validSession = (id) => available.some(({ sessionId }) => sessionId === id);
    if ((state.canCreateGlobal && previous === GLOBAL_SESSION) || validSession(previous)) {
      select.value = previous;
    } else {
      select.value = (validSession(preferred) ? preferred : available[0]?.sessionId) || "";
    }
    updateCreateForm();
  }

  async function loadSessions() {
    const result = await window.API.get("/sessions");
    state.sessions = result.success ? result.data : [];
    refreshSessionOptions();
    const filter = document.getElementById("log-filter-session");
    UI.setHtml(
      filter,
      '<option value="">All Sessions</option>' +
        state.sessions
          .map(
            (session) =>
              `<option value="${esc(session.sessionId)}">${esc(UI.sessionLabel(session, state.sessions))}</option>`,
          )
          .join(""),
    );
  }

  function recordRows(columns, rows) {
    return `<thead role="rowgroup"><tr role="row">${columns
      .map((label) => `<th role="columnheader" scope="col">${label}</th>`)
      .join("")}</tr></thead><tbody role="rowgroup">${rows}</tbody>`;
  }

  function recordCell(label, content, classes = "") {
    return `<td role="cell" class="${classes}">${label ? `<span class="record-label" aria-hidden="true">${label}</span>` : ""}${content}</td>`;
  }

  async function loadKeys() {
    const table = document.getElementById("api-keys-table");
    if (!table) return;

    const result = await window.API.get("/api-keys");
    if (!result.success) {
      window.UI.setHtml(
        table,
        `<tr><td class="text-danger">${esc(result.message || "Failed to load keys")}</td></tr>`,
      );
      return;
    }

    state.keys = result.data || [];
    refreshSessionOptions();
    if (state.keys.length === 0) {
      window.UI.setHtml(
        table,
        `<tr><td class="text-muted">No API keys yet. Create one above for your widget or chatbot.</td></tr>`,
      );
      return;
    }

    const rows = state.keys
      .map(
        (key) => `
        <tr role="row">
          ${recordCell("", `<strong>${esc(key.label)}</strong><div class="text-muted text-xs font-mono">ID: ${esc(key.id)}</div><div class="text-muted text-xs font-mono">Key prefix: ${key.tokenPrefix ? `${esc(key.tokenPrefix)}…` : "unavailable (legacy key)"}</div>`, "record-title record-wide")}
          ${recordCell("Scope", esc(key.scope === "global-send" ? "Global Send" : scopeLabel(key.sessions)), "text-sm record-wide")}
          ${recordCell("Created", formatTime(key.createdAt), "text-muted text-sm")}
          ${recordCell("Last Used", formatTime(key.lastUsedAt), "text-muted text-sm")}
          ${recordCell(
            "",
            `<div class="record-actions">
            ${key.scope === "global-send" || (key.sessions?.length === 1 && key.sessions[0] !== "*") ? `<button class="btn btn-outline btn-sm btn-key-snippet" data-scope="${key.scope === "global-send" ? "global-send" : "session"}">Snippet</button>` : ""}
            <button class="btn btn-danger btn-sm" data-revoke-key="${esc(key.id)}">Revoke</button>
          </div>`,
            "record-action-cell",
          )}
        </tr>`,
      )
      .join("");

    window.UI.setHtml(
      table,
      recordRows(["Label", "Scope", "Created", "Last Used", "Actions"], rows),
    );

    table.querySelectorAll(".btn-key-snippet").forEach((button) => {
      button.addEventListener("click", () => openIntegrationSnippet(button.dataset.scope === "global-send"));
    });

    table.querySelectorAll("[data-revoke-key]").forEach((button) => {
      button.addEventListener("click", async () => {
        const id = button.dataset.revokeKey;
        if (!confirm(`Revoke API key ${id}? Requests using it will start failing immediately.`))
          return;
        const response = await window.API.del(`/api-keys/${id}`);
        if (response.success) {
          window.Toast.success("API key revoked");
          loadKeys();
        } else {
          window.Toast.error(response.message);
        }
      });
    });
  }

  async function loadLogs() {
    const table = document.getElementById("api-logs-table");
    if (!table) return;

    const params = new URLSearchParams({ limit: "100" });
    const session = document.getElementById("log-filter-session")?.value?.trim();
    const status = document.getElementById("log-filter-status")?.value;
    if (session) params.set("session", session);
    if (status) params.set("status", status);

    const result = await window.API.get(`/api-logs?${params.toString()}`);
    if (!result.success) {
      window.UI.setHtml(
        table,
        `<tr><td class="text-danger">${esc(result.message || "Failed to load log")}</td></tr>`,
      );
      return;
    }

    state.logs = result.data || [];
    if (state.logs.length === 0) {
      window.UI.setHtml(table, `<tr><td class="text-muted">No API calls recorded yet.</td></tr>`);
      return;
    }

    const rows = state.logs
      .map(
        (entry) => `
        <tr role="row">
          ${recordCell("Time", formatTime(entry.timestamp), "text-muted text-xs")}
          ${recordCell("Key", `${esc(entry.keyLabel || "—")}<div class="text-muted text-xs font-mono">${esc(entry.keyId || "")}</div>`, "text-sm")}
          ${recordCell("Session", esc(entry.session ? scopeLabel([entry.session]) : "—"), "text-sm")}
          ${recordCell("Receiver", esc(entry.receiver || "—"), "text-sm font-mono")}
          ${recordCell("Type", esc(entry.type || "—"), "text-sm")}
          ${recordCell("Status", statusBadge(entry.status))}
          ${recordCell("Latency", `${esc(entry.latencyMs)} ms`, "text-muted text-sm")}
          ${recordCell("IP", esc(entry.ip || "—"), "text-muted text-xs font-mono")}
        </tr>`,
      )
      .join("");

    window.UI.setHtml(
      table,
      recordRows(["Time", "Key", "Session", "Receiver", "Type", "Status", "Latency", "IP"], rows),
    );
  }

  async function createKey(event) {
    event.preventDefault();
    if (state.creating) return;
    const form = event.currentTarget;
    const input = form.querySelector("#key-label");
    const label = input.value.trim();
    const session = form.querySelector("#key-session").value;
    const global = session === GLOBAL_SESSION;

    if (label.length < 2) {
      window.Toast.error("Label must be at least 2 characters");
      return;
    }
    if (!session || (global && !state.canCreateGlobal)) {
      window.Toast.error("Select the session this key may send from");
      return;
    }

    const button = form.querySelector("#btn-create-key");
    const original = button.textContent;
    state.creating = true;
    button.disabled = true;
    button.textContent = "Creating...";
    let result;
    try {
      result = await window.API.post(
        "/api-keys",
        global ? { label, scope: "global-send" } : { label, session },
      );
    } catch {
      window.Toast.error("Could not confirm key creation. Refresh the key list before retrying.");
      return;
    } finally {
      state.creating = false;
      button.textContent = original;
      updateCreateForm();
    }

    if (!result.success) {
      window.Toast.error(result.message);
      return;
    }

    const token = result.data?.token || "";
    window.Modal.show(
      global ? "Global Send Key Created" : "API Key Created",
      `<p class="text-sm">Copy this token now. Only its hash is stored, so it cannot be shown again.</p>
       ${global ? '<p class="text-sm">For unified send only. Include exactly one sender selector: <code>sessionId</code> or an exact, unique <code>sessionName</code>.</p>' : ""}
       <pre class="webhook-ref-code" id="new-key-token"></pre>
       <div class="u-mt-075">
         <button class="btn btn-primary btn-sm" id="btn-copy-key">Copy Token</button>
       </div>`,
    );

    const tokenElement = document.getElementById("new-key-token");
    if (tokenElement) tokenElement.textContent = token;
    document.getElementById("btn-copy-key")?.addEventListener("click", async () => {
      try {
        await navigator.clipboard.writeText(token);
        window.Toast.success("Token copied");
      } catch {
        window.Toast.error("Copy failed — select the token manually");
      }
    });

    input.value = "";
    loadKeys();
  }

  /** Copy-paste blocks for a third-party chatbot tool configuration. */
  function openIntegrationSnippet(global = false) {
    const endpoint = `${window.location.origin}/api/v1/messages`;
    const schema = {
      description: global
        ? "Send a WhatsApp message from the connected session identified by sessionId. Requires a Global Send Key."
        : "Send a WhatsApp message from the connected session linked to the API key. Use text for plain messages, image/document with media.url, and location with latitude/longitude.",
      type: "object",
      properties: {
        ...(global ? { sessionId: { type: "string", description: "The sending session ID shown on the Sessions page." } } : {}),
        receiver: {
          type: "string",
          description:
            "Recipient in international digits (e.g. 628123456789), a JID, or a group id ending with @g.us.",
        },
        type: {
          type: "string",
          enum: ["text", "image", "document", "location"],
          description: "Message kind. Defaults to text.",
        },
        messages: {
          type: "string",
          description: "Text body, or the caption for image and document.",
        },
        media: {
          type: "object",
          required: ["url"],
          description: "Required for image and document.",
          properties: {
            url: { type: "string", description: "Public file URL." },
            filename: { type: "string", description: "Displayed file name." },
            mimetype: { type: "string", description: "MIME type, e.g. application/pdf." },
          },
        },
        location: {
          type: "object",
          required: ["latitude", "longitude"],
          description: "Required for location.",
          properties: {
            latitude: { type: "number", description: "Decimal degrees." },
            longitude: { type: "number", description: "Decimal degrees." },
            name: { type: "string", description: "Place name." },
            address: { type: "string", description: "Street address." },
          },
        },
        isGroup: {
          type: "boolean",
          description: "Force group semantics when receiver is not an @g.us JID.",
        },
      },
      required: global ? ["sessionId", "receiver"] : ["receiver"],
    };
    const example = {
      ...(global ? { sessionId: "<SESSION_ID>" } : {}),
      receiver: "628123456789",
      type: "text",
      messages: "Halo, ini pesan dari bot.",
    };

    const tool = {
      name: "send_whatsapp_message",
      description: schema.description,
      method: "POST",
      url: endpoint,
      headers: {
        Authorization: "Bearer <API_KEY>",
        "Content-Type": "application/json",
      },
      parameters: schema,
      example,
    };

    document.getElementById("modal").style.maxWidth = "860px";

    window.Modal.show(
      "Integration snippet",
      `<p class="text-sm text-muted">Copy each block into your chatbot's external tool configuration. ${global ? "Replace <code>&lt;API_KEY&gt;</code> with a Global Send Key and <code>&lt;SESSION_ID&gt;</code> with the ID on the Sessions page." : "Replace <code>&lt;API_KEY&gt;</code> with the key for the session that should send the message."}</p>
       <h4>Method &amp; URL</h4>
       <pre class="webhook-ref-code" id="snippet-url"></pre>
       <div class="u-mb-05"><button class="btn btn-outline btn-sm" data-copy-snippet="snippet-url">Copy URL</button></div>
       <h4>Headers (JSON)</h4>
       <pre class="webhook-ref-code" id="snippet-headers"></pre>
       <div class="u-mb-05"><button class="btn btn-outline btn-sm" data-copy-snippet="snippet-headers">Copy Headers</button></div>
       <h4>JSON Schema (Tool Parameters)</h4>
       <pre class="webhook-ref-code" id="snippet-schema"></pre>
       <div class="u-mb-05"><button class="btn btn-outline btn-sm" data-copy-snippet="snippet-schema">Copy Schema</button></div>
       <h4>Example Body</h4>
       <pre class="webhook-ref-code" id="snippet-body"></pre>
       <div class="u-mb-05"><button class="btn btn-outline btn-sm" data-copy-snippet="snippet-body">Copy Body</button></div>
       <h4>Full Tool Definition</h4>
       <pre class="webhook-ref-code" id="snippet-tool"></pre>
       <div>
         <button class="btn btn-outline btn-sm" data-copy-snippet="snippet-tool">Copy Full JSON</button>
         <button class="btn btn-primary btn-sm" id="btn-download-tool">Download JSON</button>
       </div>`,
    );

    const setText = (id, text) => {
      const element = document.getElementById(id);
      if (element) element.textContent = text;
    };
    setText("snippet-url", `POST ${endpoint}`);
    setText(
      "snippet-headers",
      JSON.stringify(
        {
          Authorization: "Bearer <API_KEY>",
          "Content-Type": "application/json",
        },
        null,
        2,
      ),
    );
    setText("snippet-schema", JSON.stringify(schema, null, 2));
    setText("snippet-body", JSON.stringify(example, null, 2));
    setText("snippet-tool", JSON.stringify(tool, null, 2));

    document.getElementById("btn-download-tool")?.addEventListener("click", () => {
      const source = document.getElementById("snippet-tool");
      if (!source) return;
      const blob = new Blob([source.textContent || ""], { type: "application/json" });
      const url = URL.createObjectURL(blob);
      const link = document.createElement("a");
      link.href = url;
      link.download = "whatsapp-tool.json";
      document.body.appendChild(link);
      link.click();
      link.remove();
      setTimeout(() => URL.revokeObjectURL(url), 1000);
      window.Toast.success("Tool definition downloaded");
    });

    document.querySelectorAll("[data-copy-snippet]").forEach((button) => {
      button.addEventListener("click", async () => {
        const source = document.getElementById(button.dataset.copySnippet);
        if (!source) return;
        try {
          await navigator.clipboard.writeText(source.textContent || "");
          window.Toast.success("Copied");
        } catch {
          window.Toast.error("Copy failed — select the text manually");
        }
      });
    });
  }

  window.ApiPage = {
    async render() {
      const container = document.getElementById("page-content");
      let admin = false;
      try {
        admin = JSON.parse(localStorage.getItem("wa-dashboard-user") || "{}")?.role === "admin";
      } catch {
        // The server checks the current role independently.
      }
      state.canCreateGlobal = admin;
      window.UI.setHtml(
        container,
        `
        <div class="page-header">
          <div>
            <h1>REST API</h1>
            <p class="text-muted">Send WhatsApp messages from widgets, chatbots and other services. ${admin ? "Use a Session Key or a Global Send Key." : "Your keys are scoped per session."}</p>
          </div>
          <button class="btn btn-outline btn-sm" id="btn-integration">Integration Snippet</button>
        </div>

        <form id="create-key-form" class="card">
          <h3 class="u-mt-0">Create API Key</h3>
          <div class="u-row-create">
            <div class="form-group u-mb-0">
              <label for="key-session">Session</label>
              <select id="key-session" class="input" aria-describedby="key-session-help" required>
                <option value="">Loading sessions…</option>
              </select>
            </div>
            <div class="form-group u-mb-0">
              <label for="key-label">Label</label>
              <input id="key-label" class="input" placeholder="app-title" autocomplete="off" required>
            </div>
            <button type="submit" class="btn btn-primary btn-sm" id="btn-create-key" disabled>Create Key</button>
          </div>
          <p id="key-session-help" class="text-muted text-xs u-mt-05"></p>
        </form>

        <div class="card">
          <div class="u-between-center u-mb-075">
            <h3 class="u-mt-0">Keys</h3>
            <button class="btn btn-outline btn-sm" id="btn-refresh-keys">Refresh</button>
          </div>
          <div class="record-list"><div class="table-wrapper record-table-shell"><table class="record-table" role="table" aria-label="API Keys" id="api-keys-table"></table></div></div>
        </div>

        <div class="card">
          <div class="u-between-center u-mb-075">
            <h3 class="u-mt-0">Request Log</h3>
            <div class="log-filters">
              <select id="log-filter-session" class="input input-sm" aria-label="Filter by Session"></select>
              <select id="log-filter-status" class="input input-sm" aria-label="Filter by Status">
                <option value="">all status</option>
                <option value="200">200</option>
                <option value="400">400</option>
                <option value="403">403</option>
                <option value="404">404</option>
                <option value="409">409</option>
                <option value="500">500</option>
              </select>
              <button class="btn btn-outline btn-sm" id="btn-refresh-logs">Refresh</button>
            </div>
          </div>
          <div class="record-list"><div class="table-wrapper record-table-shell"><table class="record-table" role="table" aria-label="API Call Logs" id="api-logs-table"></table></div></div>
          <p class="text-muted text-xs u-mt-05">Bodies are not stored unless AUDIT_LOG_BODY=true; tokens never appear in the log.</p>
        </div>
      `,
      );

      document.getElementById("create-key-form").addEventListener("submit", createKey);
      document.getElementById("key-session").addEventListener("change", ({ target }) => {
        if (target.value && target.value !== GLOBAL_SESSION) {
          window.App?.setSelectedSessionId?.(target.value);
        }
        updateCreateForm();
      });
      document
        .getElementById("btn-integration")
        .addEventListener("click", () => openIntegrationSnippet());
      document.getElementById("btn-refresh-keys").addEventListener("click", loadKeys);
      document.getElementById("btn-refresh-logs").addEventListener("click", loadLogs);
      document.getElementById("log-filter-status").addEventListener("change", loadLogs);

      document.getElementById("log-filter-session").addEventListener("change", loadLogs);

      await loadSessions();
      await Promise.all([loadKeys(), loadLogs()]);
      state.timer = setInterval(loadLogs, 15000);
    },

    destroy() {
      if (state.timer) clearInterval(state.timer);
      state.timer = null;
    },
  };
})();
