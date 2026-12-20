/** Messaging Page — single messages and reviewed text broadcasts */
(() => {
  const MAX_BULK_ROWS = 1000;
  const MAX_BULK_TEXT = 2000;
  const PREVIEW_LIMIT = 8;

  function canSendBulk() {
    try {
      const user = JSON.parse(localStorage.getItem("wa-dashboard-user") || "{}");
      return Boolean(window.App?.hasCapability?.(user, "sendBulk"));
    } catch {
      return false;
    }
  }

  function isActive(root) {
    return root?.isConnected && !root.closest("#dashboard")?.classList.contains("hidden");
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
          <label class="checkbox-label"><input type="checkbox" id="msg-is-group" /> Send to Group (Use Group JID)</label>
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

  function bulkPanel(options) {
    return `<section class="card" role="tabpanel" id="messaging-bulk" aria-labelledby="messaging-tab-bulk" hidden>
      <form id="bulk-msg-form">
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
      </form>
      <p class="messaging-notice text-accent" id="bulk-result" role="status" tabindex="-1" hidden></p>
    </section>`;
  }

  function bindTabs(root) {
    const tabs = [...root.querySelectorAll('[role="tab"]')];
    const activate = (selected) => {
      for (const tab of tabs) {
        const active = tab === selected;
        tab.setAttribute("aria-selected", String(active));
        tab.tabIndex = active ? 0 : -1;
        root.querySelector(`#${tab.getAttribute("aria-controls")}`).hidden = !active;
      }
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
    target.textContent = text;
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

  function bindBulk(root, get) {
    const editor = get("bulk-msg-form");
    const reviewForm = get("bulk-review-form");
    const session = get("bulk-session");
    const csv = get("bulk-data");
    const dataError = get("bulk-data-error");
    const reviewError = get("bulk-review-error");
    const receipt = get("bulk-result");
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
      notice(receipt);
    });
    back.addEventListener("click", () => edit(true));
    editor.addEventListener("submit", (event) => {
      event.preventDefault();
      if (!isActive(root) || editor.closest("[hidden]") || !session.value || pending) return;
      notice(receipt);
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
        notice(receipt, `Broadcast queued. Job: ${jobId} · ${result.data.total} messages.`);
        if (!get("messaging-bulk").hidden) receipt.focus();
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
    async render() {
      const container = document.getElementById("page-content");
      UI.setHtml(container, '<div class="messaging-page"><div class="card text-muted" role="status">Loading sessions…</div></div>');
      const root = container.querySelector(".messaging-page");
      const bulk = canSendBulk();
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
      if (!connected.length) {
        root.firstElementChild.textContent = bulk
          ? "No connected sessions. Connect a session from Sessions before sending."
          : "No connected sessions. Ask an administrator or manager to connect a session.";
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
        ${singlePanel(options, bulk)}
        ${bulk ? bulkPanel(options) : ""}`);

      const get = (id) => root.querySelector(`#${id}`);
      const resetBulk = bulk ? bindBulk(root, get) : null;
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
      if (bulk) bindTabs(root);
      bindSingle(root, get);
    },
  };
})();
