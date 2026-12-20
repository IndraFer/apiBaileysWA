/** Messaging Page — single messages and reviewed text broadcasts */
(() => {
  const MAX_BULK_ROWS = 1000;
  const MAX_BULK_TEXT = 2000;
  const PREVIEW_LIMIT = 8;
  const BULK_POLL_MS = 3000;
  const BULK_RETRY_MS = 10000;
  const BULK_TIMEOUT_MS = 8000;
  let activeRoot = null;
  let disposeProgress = null;

  function readUser() {
    try {
      return JSON.parse(localStorage.getItem("wa-dashboard-user") || "{}") || {};
    } catch {
      return {};
    }
  }

  function isActive(root) {
    return activeRoot === root && root.isConnected && !root.closest("#dashboard")?.classList.contains("hidden");
  }

  function destroy() {
    activeRoot = null;
    disposeProgress?.();
    disposeProgress = null;
  }

  function singlePanel(options, bulk) {
    return `<section class="card" id="messaging-single" ${bulk ? 'role="tabpanel" aria-labelledby="messaging-tab-single"' : ""}>
      <div class="card-header"><h3>Send Message</h3></div>
      <form id="send-msg-form">
        <div class="messaging-fields">
          <div class="form-group">
            <label for="msg-session">Session</label>
            <select id="msg-session" required>${options}</select>
          </div>
          <div class="form-group">
            <label for="msg-receiver">Receiver</label>
            <input type="text" id="msg-receiver" placeholder="6281234567890" required />
          </div>
        </div>
        <div class="form-group">
          <label class="toggle-row">
            <input type="checkbox" id="msg-is-group" class="toggle-input" role="switch" />
            <span class="toggle-track" aria-hidden="true"><span class="toggle-thumb"></span></span>
            <span class="toggle-copy"><strong>Send to Group (Use Group JID)</strong></span>
          </label>
        </div>
        <div class="form-group">
          <label for="msg-type">Message Type</label>
          <select id="msg-type">
            <option value="text">Text</option>
            <option value="image">Image (URL)</option>
            <option value="document">Document (URL)</option>
            <option value="location">Location</option>
          </select>
        </div>
        <div class="form-group" id="msg-text-group">
          <label for="msg-text">Message</label>
          <textarea id="msg-text" placeholder="Type your message…" rows="3"></textarea>
        </div>
        <div class="form-group" id="msg-url-group" hidden>
          <label for="msg-url">Media URL</label>
          <input type="url" id="msg-url" placeholder="https://example.com/image.jpg" disabled />
        </div>
        <div class="form-group" id="msg-caption-group" hidden>
          <label for="msg-caption">Caption (Optional)</label>
          <input type="text" id="msg-caption" placeholder="Image caption" disabled />
        </div>
        <div class="messaging-fields" id="msg-location-group" hidden>
          <div class="form-group">
            <label for="msg-lat">Latitude</label>
            <input type="text" id="msg-lat" placeholder="Latitude" disabled />
          </div>
          <div class="form-group">
            <label for="msg-lng">Longitude</label>
            <input type="text" id="msg-lng" placeholder="Longitude" disabled />
          </div>
        </div>
        <div class="messaging-actions"><button type="submit" class="btn btn-primary" id="msg-send">Send Message</button></div>
        <p class="messaging-notice text-danger" id="msg-error" role="alert" hidden></p>
      </form>
    </section>`;
  }

  function bulkForms(options) {
    return `<form id="bulk-msg-form">
        <div class="card-header"><h3>Prepare Bulk Send</h3></div>
        <div class="form-group">
          <label for="bulk-session">Session</label>
          <select id="bulk-session" required>${options}</select>
        </div>
        <div class="form-group">
          <label for="bulk-data">Recipients and Messages</label>
          <textarea id="bulk-data" rows="5" placeholder="6281234567890,Hello!&#10;6281234567891,Hi there!" aria-describedby="bulk-data-help bulk-data-error" required></textarea>
          <p class="text-sm messaging-hint messaging-notice" id="bulk-data-help">Paste one <code>phone,message</code> row per message. Use international numbers with the country code and no header row.</p>
          <p class="messaging-notice text-danger" id="bulk-data-error" role="alert" hidden></p>
        </div>
        <div class="messaging-actions"><button type="submit" class="btn btn-primary">Review Bulk Send</button></div>
      </form>
      <form id="bulk-review-form" hidden>
        <div class="card-header"><h3 id="bulk-review-title" tabindex="-1">Review Bulk Send</h3></div>
        <dl class="messaging-review-summary">
          <div><dt>Sender Session</dt><dd id="bulk-review-session"></dd></div>
          <div><dt>Recipients</dt><dd id="bulk-review-recipients"></dd></div>
          <div><dt>Messages</dt><dd id="bulk-review-count"></dd></div>
        </dl>
        <p class="messaging-notice messaging-warning" id="bulk-review-duplicates" hidden>Some numbers appear more than once. Each row queues a separate message.</p>
        <p class="messaging-notice text-sm messaging-hint" id="bulk-review-preview-label"></p>
        <ol class="messaging-preview" id="bulk-review-preview" aria-labelledby="bulk-review-preview-label" tabindex="0"></ol>
        <p class="messaging-notice text-danger" id="bulk-review-error" role="alert" hidden></p>
        <div class="messaging-actions">
          <button type="button" class="btn btn-outline" id="bulk-back">Back to Edit</button>
          <button type="submit" class="btn btn-primary" id="bulk-send">Send Bulk</button>
        </div>
      </form>`;
  }

  function bulkPanel(options, emptyState) {
    return `<section class="card" role="tabpanel" id="messaging-bulk" aria-labelledby="messaging-tab-bulk" hidden>
      ${options ? bulkForms(options) : `<p class="text-muted">${emptyState}</p>`}
      <section class="messaging-broadcast" id="bulk-progress" aria-labelledby="bulk-progress-title" hidden>
        <h3 id="bulk-progress-title" tabindex="-1">Broadcast Progress</h3>
        <p class="text-sm messaging-hint" id="bulk-progress-sender"></p>
        <p class="text-sm messaging-hint" id="bulk-progress-job"></p>
        <p class="messaging-broadcast-summary" role="status">
          <span class="badge" id="bulk-progress-state" hidden></span>
          <span id="bulk-result"></span>
        </p>
        <progress id="bulk-progress-bar" aria-labelledby="bulk-progress-title" hidden></progress>
        <p class="messaging-notice text-sm messaging-hint" id="bulk-progress-note" role="status" hidden></p>
      </section>
    </section>`;
  }

  function bindTabs(root, onChange) {
    const tabs = [...root.querySelectorAll('[role="tab"]')];
    const activate = (selected) => {
      for (const tab of tabs) {
        const active = tab === selected;
        tab.setAttribute("aria-selected", String(active));
        tab.tabIndex = active ? 0 : -1;
        root.querySelector(`#${tab.getAttribute("aria-controls")}`).hidden = !active;
      }
      onChange();
    };
    tabs.forEach((tab, index) => {
      tab.addEventListener("click", () => activate(tab));
      tab.addEventListener("keydown", (event) => {
        const targets = { ArrowLeft: index - 1, ArrowRight: index + 1, Home: 0, End: tabs.length - 1 };
        if (!Object.hasOwn(targets, event.key)) return;
        event.preventDefault();
        const next = tabs[(targets[event.key] + tabs.length) % tabs.length];
        activate(next);
        next.focus();
      });
    });
  }

  function notice(target, text = "") {
    if (target.textContent !== text) target.textContent = text;
    target.hidden = !text;
  }

  function singleMessage(get, type) {
    switch (type) {
      case "image": return { image: { url: get("msg-url").value }, caption: get("msg-caption").value || undefined };
      case "document": return { document: { url: get("msg-url").value }, fileName: "file" };
      case "location": return { location: {
        degreesLatitude: Number.parseFloat(get("msg-lat").value),
        degreesLongitude: Number.parseFloat(get("msg-lng").value),
      } };
      default: return { text: get("msg-text").value };
    }
  }

  function bindSingle(root, get) {
    const type = get("msg-type");
    const send = get("msg-send");
    const error = get("msg-error");
    type.addEventListener("change", () => {
      const visible = {
        text: type.value === "text",
        url: ["image", "document"].includes(type.value),
        caption: type.value === "image",
        location: type.value === "location",
      };
      for (const [kind, active] of Object.entries(visible)) {
        const group = get(`msg-${kind}-group`);
        group.hidden = !active;
        for (const input of group.querySelectorAll("input, textarea")) input.disabled = !active;
      }
    });

    get("send-msg-form").addEventListener("submit", async (event) => {
      event.preventDefault();
      const session = get("msg-session").value;
      if (!isActive(root) || get("messaging-single").hidden || !session || send.disabled) return;
      send.disabled = true;
      notice(error);
      try {
        const result = await API.post(`/sessions/${encodeURIComponent(session)}/send`, {
          receiver: get("msg-receiver").value.trim(),
          message: singleMessage(get, type.value),
          isGroup: get("msg-is-group").checked,
        });
        if (!isActive(root)) return;
        if (result.success) Toast.success("Message sent");
        else if (result.message === "Network error") notice(error, "Delivery could not be confirmed. Check the conversation before sending again.");
        else notice(error, result.message || "Could not send the message");
      } catch {
        if (isActive(root)) notice(error, "Delivery could not be confirmed. Check the conversation before sending again.");
      } finally {
        send.disabled = false;
      }
    });
  }

  function parseBulkRows(value) {
    if (value.length > MAX_BULK_ROWS * (MAX_BULK_TEXT + 64)) {
      return { error: "The pasted list is too large. Split it into smaller batches." };
    }
    const rows = value.split(/\r\n?|\n/);
    const messages = [];
    const issues = [];
    let invalid = 0;
    let count = 0;
    for (const [index, row] of rows.entries()) {
      if (!row.trim()) continue;
      if (++count > MAX_BULK_ROWS) return { error: `Use at most ${MAX_BULK_ROWS} rows in one broadcast.` };
      const separator = row.indexOf(",");
      const phone = row.slice(0, separator).trim();
      const receiver = phone.replace(/\D/g, "");
      const text = row.slice(separator + 1).trim();
      let issue = "";
      if (separator < 0) issue = "expected phone,message";
      else if (!/^\+?[\d ().-]+$/.test(phone) || !/^[1-9]\d{6,14}$/.test(receiver)) issue = "use an international phone number";
      else if (!text) issue = "message is empty";
      else if (text.length > MAX_BULK_TEXT) issue = `message exceeds ${MAX_BULK_TEXT} characters`;
      if (issue) {
        invalid++;
        if (issues.length < 4) issues.push(`Line ${index + 1}: ${issue}`);
      } else messages.push({ receiver, message: { text } });
    }
    if (invalid) {
      const more = invalid > issues.length ? ` Plus ${invalid - issues.length} more.` : "";
      return { error: `Fix ${invalid} ${invalid === 1 ? "row" : "rows"} before reviewing. ${issues.join("; ")}.${more}` };
    }
    return messages.length ? { messages } : { error: "Enter at least one phone,message row." };
  }

  function paintReview(get, messages) {
    const unique = new Set(messages.map(({ receiver }) => receiver)).size;
    get("bulk-review-session").textContent = get("bulk-session").selectedOptions[0]?.textContent;
    get("bulk-review-recipients").textContent = unique;
    get("bulk-review-count").textContent = messages.length;
    get("bulk-review-duplicates").hidden = unique === messages.length;
    const preview = messages.slice(0, PREVIEW_LIMIT);
    get("bulk-review-preview-label").textContent = preview.length === messages.length
      ? "Message Preview"
      : `Message Preview — First ${preview.length} of ${messages.length}. Go back to edit the full list.`;
    const items = preview.map(({ receiver, message }) => {
      const item = document.createElement("li");
      const number = document.createElement("strong");
      const text = document.createElement("span");
      number.textContent = receiver;
      text.textContent = message.text;
      item.append(number, text);
      return item;
    });
    get("bulk-review-preview").replaceChildren(...items);
  }

  // Store only one job reference per account in this browser tab. Counts and
  // permissions are always read from the current gateway, including on reload.
  function restoreJob(key) {
    try {
      const ref = JSON.parse(sessionStorage.getItem(key) || "null");
      if (typeof ref?.jobId !== "string" || typeof ref.sessionId !== "string") return null;
      return /^[A-Za-z0-9_-]{1,96}$/.test(ref.jobId) && /^[A-Za-z0-9_-]{1,64}$/.test(ref.sessionId) ? ref : null;
    } catch {
      return null;
    }
  }

  function saveJob(key, ref) {
    if (!key) return;
    try {
      if (ref) sessionStorage.setItem(key, JSON.stringify(ref));
      else sessionStorage.removeItem(key);
    } catch {
      // The current page can still track the job without storage.
    }
  }

  function broadcastState({ status, failed }) {
    switch (status) {
      case "pending": return ["Queued", "badge-info", false];
      case "running": return ["In Progress", "badge-info", false];
      case "completed": return failed
        ? ["Completed with Errors", "badge-warning", true]
        : ["Completed", "badge-success", true];
      case "failed": return ["Failed", "badge-danger", true];
      case "cancelled": return ["Cancelled", "badge-warning", true];
      default: throw new Error("Unknown broadcast state");
    }
  }

  function broadcastProgressView(get, sessions) {
    const badge = get("bulk-progress-state");
    const bar = get("bulk-progress-bar");
    const result = get("bulk-result");
    const hint = get("bulk-progress-note");
    const showMessage = (text) => {
      badge.hidden = true;
      bar.hidden = true;
      notice(result, text);
      notice(hint);
    };
    return {
      showStatus(data) {
        const [label, style, terminal] = broadcastState(data);
        notice(badge, label);
        badge.className = `badge ${style}`;
        bar.max = data.total;
        bar.value = data.processed;
        bar.hidden = false;
        notice(result, `${data.processed} of ${data.total} processed · ${data.failed} failed`);
        const unprocessed = data.total - data.processed;
        notice(hint, terminal && unprocessed > 0 ? `${unprocessed} ${unprocessed === 1 ? "message was" : "messages were"} not processed.` : "");
        return terminal;
      },
      showUnavailable(code) {
        showMessage(code === "FORBIDDEN" ? "You no longer have access to this broadcast." : "Broadcast status is no longer available. It may have expired or the gateway may have restarted.");
      },
      showRetry() { notice(hint, "Could not refresh progress. Retrying…"); },
      showJob(ref, queued) {
        const sender = sessions.find((session) => (session.sessionId || session.id) === ref.sessionId);
        const label = sender ? UI.sessionLabel(sender, sessions) : ref.sessionId;
        get("bulk-progress-sender").textContent = `Sender: ${label}`;
        get("bulk-progress-job").textContent = `Job: ${ref.jobId}`;
        get("bulk-progress").hidden = false;
        showMessage(queued ? "Broadcast queued. Checking progress…" : "Checking progress…");
        if (queued && !get("messaging-bulk").hidden) get("bulk-progress-title").focus();
      },
    };
  }

  function bindBroadcastProgress(root, get, key, restored, sessions) {
    const panel = get("messaging-bulk");
    const view = broadcastProgressView(get, sessions);
    let ref = null;
    let done = false;
    let timer;
    let request;

    const visible = () => isActive(root) && !panel.hidden && !document.hidden;
    const stop = () => {
      clearTimeout(timer);
      request?.abort();
      request = null;
    };

    async function poll(current) {
      const controller = new AbortController();
      request = controller;
      const timeout = setTimeout(() => controller.abort(), BULK_TIMEOUT_MS);
      let delay = BULK_POLL_MS;
      try {
        const path = `/sessions/${encodeURIComponent(current.sessionId)}/broadcast/${encodeURIComponent(current.jobId)}`;
        const response = await API.request(path, { signal: controller.signal, cache: "no-store" });
        if (request !== controller || !visible()) return;
        if (response.success) done = view.showStatus(response.data);
        else if (["BROADCAST_JOB_NOT_FOUND", "FORBIDDEN"].includes(response.code)) {
          view.showUnavailable(response.code);
          saveJob(key, null);
          done = true;
        } else throw new Error("Broadcast status unavailable");
      } catch {
        if (request !== controller || !visible()) return;
        view.showRetry();
        delay = BULK_RETRY_MS;
      } finally {
        clearTimeout(timeout);
        if (request === controller) {
          request = null;
          if (visible() && !done) timer = setTimeout(sync, delay);
        }
      }
    }

    function sync() {
      clearTimeout(timer);
      if (!visible()) stop();
      else if (ref && !done && !request) void poll(ref);
    }

    function track(next, queued = false) {
      stop();
      ref = next;
      done = false;
      view.showJob(next, queued);
      if (queued) saveJob(key, next);
      sync();
    }

    document.addEventListener("visibilitychange", sync);
    if (restored) track(restored);
    return {
      sync,
      track,
      dispose() {
        document.removeEventListener("visibilitychange", sync);
        stop();
      },
    };
  }

  function bindBulk(root, get, trackBroadcast) {
    const editor = get("bulk-msg-form");
    const reviewForm = get("bulk-review-form");
    const session = get("bulk-session");
    const csv = get("bulk-data");
    const dataError = get("bulk-data-error");
    const reviewError = get("bulk-review-error");
    const send = get("bulk-send");
    const back = get("bulk-back");
    let reviewed = null;
    let pending = false;

    const edit = (focus = false) => {
      if (pending) return;
      reviewed = null;
      reviewForm.hidden = true;
      editor.hidden = false;
      notice(reviewError);
      if (focus) csv.focus();
    };
    csv.addEventListener("input", () => {
      csv.removeAttribute("aria-invalid");
      notice(dataError);
    });
    back.addEventListener("click", () => edit(true));
    editor.addEventListener("submit", (event) => {
      event.preventDefault();
      if (!isActive(root) || editor.closest("[hidden]") || !session.value || pending) return;
      const parsed = parseBulkRows(csv.value);
      if (parsed.error) {
        notice(dataError, parsed.error);
        csv.setAttribute("aria-invalid", "true");
        csv.focus();
        return;
      }
      csv.removeAttribute("aria-invalid");
      notice(dataError);
      reviewed = { sessionId: session.value, messages: parsed.messages };
      paintReview(get, reviewed.messages);
      editor.hidden = true;
      reviewForm.hidden = false;
      send.disabled = false;
      get("bulk-review-title").focus();
    });

    reviewForm.addEventListener("submit", async (event) => {
      event.preventDefault();
      if (!isActive(root) || pending || !reviewed || reviewForm.closest("[hidden]") || reviewed.sessionId !== session.value) return;
      const { sessionId, messages } = reviewed;
      pending = true;
      send.disabled = true;
      back.disabled = true;
      notice(reviewError);
      const uncertain = () => {
        reviewed = null;
        notice(reviewError, "Could not confirm whether the broadcast was queued. Check before reviewing and sending again.");
      };
      try {
        const result = await API.post(`/sessions/${encodeURIComponent(sessionId)}/send-bulk`, { messages });
        if (!isActive(root)) return;
        if (!result.success) {
          if (result.message === "Network error") uncertain();
          else notice(reviewError, result.message || "Could not queue the broadcast");
          return;
        }
        const jobId = result.data?.jobId;
        if (!jobId) {
          uncertain();
          return;
        }
        pending = false;
        csv.value = "";
        edit(false);
        trackBroadcast({ sessionId, jobId }, true);
      } catch {
        if (isActive(root)) uncertain();
      } finally {
        pending = false;
        back.disabled = false;
        if (reviewed && reviewed.sessionId !== session.value) edit(false);
        send.disabled = !reviewed;
      }
    });
    return () => { if (!reviewForm.hidden) edit(false); };
  }

  window.MessagingPage = {
    destroy,
    async render() {
      destroy();
      const container = document.getElementById("page-content");
      UI.setHtml(container, '<div class="messaging-page"><div class="card text-muted" role="status">Loading sessions…</div></div>');
      const root = container.querySelector(".messaging-page");
      activeRoot = root;
      const user = readUser();
      const bulk = window.App?.hasCapability?.(user, "sendBulk");
      const account = user?.id || user?.username;
      const key = bulk && account ? `wa-dashboard-broadcast:${account}` : null;
      const restored = key ? restoreJob(key) : null;
      let sessions;
      try {
        const result = await API.get("/sessions");
        if (!result.success) throw new Error("Could not load sessions");
        sessions = result.data || [];
      } catch {
        if (isActive(root)) root.firstElementChild.textContent = "Could not load sessions. Reopen Messaging to try again.";
        return;
      }
      if (!isActive(root)) return;
      const connected = sessions.filter((session) => session.connected);
      const emptyState = bulk
        ? "No connected sessions. Connect a session from Sessions before sending."
        : "No connected sessions. Ask an administrator or manager to connect a session.";
      if (!connected.length && !restored) {
        root.firstElementChild.textContent = emptyState;
        return;
      }
      const options = connected.map((session) =>
        `<option value="${UI.escapeHtml(session.sessionId || session.id)}">${UI.escapeHtml(UI.sessionLabel(session, sessions))}</option>`,
      ).join("");
      UI.setHtml(root, `
        ${bulk ? `<div class="messaging-tabs" role="tablist" aria-label="Send Mode">
          <button type="button" role="tab" id="messaging-tab-single" aria-selected="true" aria-controls="messaging-single">Single Message</button>
          <button type="button" role="tab" id="messaging-tab-bulk" aria-selected="false" aria-controls="messaging-bulk" tabindex="-1">Bulk Send</button>
        </div>` : ""}
        ${options ? singlePanel(options, bulk) : `<section class="card text-muted" id="messaging-single" role="tabpanel" aria-labelledby="messaging-tab-single">${emptyState}</section>`}
        ${bulk ? bulkPanel(options, emptyState) : ""}`);

      const get = (id) => root.querySelector(`#${id}`);
      const progress = bulk ? bindBroadcastProgress(root, get, key, restored, sessions) : null;
      if (progress) {
        disposeProgress = progress.dispose;
        bindTabs(root, progress.sync);
      }
      if (!connected.length) return;
      const resetBulk = progress ? bindBulk(root, get, progress.track) : null;
      const preferred = window.App?.resolveSelectedSession?.(connected) || connected[0].sessionId || connected[0].id;
      const picks = [...root.querySelectorAll("#msg-session, #bulk-session")];
      for (const pick of picks) {
        pick.value = preferred;
        pick.addEventListener("change", () => {
          const value = pick.value;
          window.App?.setSelectedSessionId?.(value);
          for (const other of picks) other.value = value;
          resetBulk?.();
        });
      }
      bindSingle(root, get);
    },
  };
})();
