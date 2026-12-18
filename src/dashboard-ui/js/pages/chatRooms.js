/** Chat Rooms Page — WhatsApp Web style 1-on-1 conversations */
(() => {
  let selectedSessionId = "";
  let selectedJid = "";
  const compactChat = window.matchMedia("(max-width: 768px)");
  let selectedMode = "personal";
  let chatCache = [];
  let roomState = {};
  let listRequest = 0;
  const seenHandovers = new Map();

  function handoverLabel(handover) {
    if (!handover) return "";
    if (handover.status === "needs_human") return "Needs Human";
    return handover.waitingSince ? "Waiting for Staff" : "Human Handling";
  }

  function needsStaff(handover) {
    const label = handoverLabel(handover);
    return label === "Needs Human" || label === "Waiting for Staff" || Boolean(handover && !handover.lastHumanReplyAt);
  }
  let groupInventoryCache = { sessionId: "", at: 0, groups: [] };
  const GROUP_INVENTORY_TTL_MS = 5 * 60 * 1000;
  let refreshTimer = null;
  let eventSource = null;
  let activeSelfJid = "";
  let activeSelfLid = "";
  let isWindowFocused = true;
  let isSending = false;
  const draftByJid = new Map();
  const memberStatusCache = new Map();
  /** jid → epoch ms of an active manual takeover, for this session. */
  let takeoverMap = {};
  let takeoverTicker = null;
  let takeoverJid = "";
  const typingTimers = new Map();
  let outgoingTypingPauseTimer = null;
  let outgoingTypingStartTimer = null;
  let outgoingTypingKeepAliveTimer = null;
  let outgoingTypingActive = false;
  let outgoingTypingComposingSent = false;
  let outgoingTypingSessionId = "";
  let outgoingTypingJid = "";
  const outgoingPresenceState = new Map();
  const lastReadSyncAt = new Map();
  const sentMessageStatus = new Map(); // Track sent message status: "text:timestamp" → "sent"|"read"|"delivered"
  let latestSessions = [];
  let pendingBubbleSeq = 0;

  const POLL_CONFIG_KEY = "wa-dashboard-chatrooms-polling";
  const DEFAULT_POLL_ACTIVE_MS = 5000;
  const DEFAULT_POLL_IDLE_MS = 20000;
  const READ_SYNC_COOLDOWN_MS = 12000;
  const TYPING_COMPOSING_START_MIN_MS = 280;
  const TYPING_COMPOSING_START_MAX_MS = 900;
  const TYPING_PAUSE_AFTER_IDLE_MIN_MS = 2200;
  const TYPING_PAUSE_AFTER_IDLE_MAX_MS = 3600;
  const TYPING_KEEPALIVE_MIN_MS = 5200;
  const TYPING_KEEPALIVE_MAX_MS = 9000;
  const OUTGOING_PRESENCE_THROTTLE_MIN_MS = 900;
  const OUTGOING_PRESENCE_THROTTLE_MAX_MS = 1800;

  function randomBetween(min, max) {
    const floorMin = Math.ceil(Number(min) || 0);
    const floorMax = Math.floor(Number(max) || floorMin);
    if (floorMax <= floorMin) return floorMin;
    return Math.floor(Math.random() * (floorMax - floorMin + 1)) + floorMin;
  }

  function loadPollingConfig() {
    try {
      const raw = localStorage.getItem(POLL_CONFIG_KEY);
      if (!raw) {
        return {
          activeMs: DEFAULT_POLL_ACTIVE_MS,
          idleMs: DEFAULT_POLL_IDLE_MS,
        };
      }
      const parsed = JSON.parse(raw);
      return {
        activeMs: Math.min(
          Math.max(Number(parsed.activeMs) || DEFAULT_POLL_ACTIVE_MS, 1500),
          20000,
        ),
        idleMs: Math.min(Math.max(Number(parsed.idleMs) || DEFAULT_POLL_IDLE_MS, 5000), 120000),
      };
    } catch {
      return {
        activeMs: DEFAULT_POLL_ACTIVE_MS,
        idleMs: DEFAULT_POLL_IDLE_MS,
      };
    }
  }

  function savePollingConfig(activeMs, idleMs) {
    const payload = {
      activeMs: Math.min(Math.max(Number(activeMs) || DEFAULT_POLL_ACTIVE_MS, 1500), 20000),
      idleMs: Math.min(Math.max(Number(idleMs) || DEFAULT_POLL_IDLE_MS, 5000), 120000),
    };
    localStorage.setItem(POLL_CONFIG_KEY, JSON.stringify(payload));
    return payload;
  }

  function isOneToOneJid(jid) {
    // Newer WhatsApp accounts address DMs with @lid as well as @s.whatsapp.net.
    return typeof jid === "string" && (jid.endsWith("@s.whatsapp.net") || jid.endsWith("@lid"));
  }

  function isGroupJid(jid) {
    return typeof jid === "string" && jid.endsWith("@g.us");
  }

  function normalizeJid(jid) {
    return String(jid || "").replace(/:\d+(?=@)/, "");
  }

  function jidPhoneOnly(jid) {
    return normalizeJid(jid)
      .replace(/@s\.whatsapp\.net$/, "")
      .replace(/@g\.us$/, "");
  }

  function currentDashboardUser() {
    try {
      return JSON.parse(localStorage.getItem("wa-dashboard-user") || "{}");
    } catch {
      return {};
    }
  }

  function can(capability) {
    return Boolean(window.App?.hasCapability?.(currentDashboardUser(), capability));
  }

  function escapeHtml(value) {
    return String(value || "")
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;")
      .replace(/'/g, "&#39;");
  }

  function normalizeContactName(chat) {
    // contactName is resolved from both PN/LID records and is the saved name,
    // so it must win over a chat.name that may only be the push name.
    const savedName = chat.contactName || chat.name || chat.subject;
    if (savedName) return String(savedName);
    const pushName = chat.notify || chat.pushName;
    if (pushName) return String(pushName);

    const id = String(chat.id || "");
    if (id.endsWith("@s.whatsapp.net")) return id.slice(0, -"@s.whatsapp.net".length);
    if (id.endsWith("@lid")) return id;
    if (id.endsWith("@g.us")) return id.slice(0, -"@g.us".length);
    return id || "Unknown";
  }

  function displayNameForJid(jid) {
    const target = normalizeJid(jid);
    const chat = chatCache.find((entry) => normalizeJid(entry.id) === target);
    if (chat) return normalizeContactName(chat);
    if (String(jid).endsWith("@lid")) return String(jid);
    return jidPhoneOnly(jid) || String(jid);
  }

  function chatIdentity(jid) {
    const target = normalizeJid(jid);
    const chat = chatCache.find((entry) => normalizeJid(entry.id) === target);
    const foundName = String(
      chat?.contactName || chat?.name || chat?.notify || chat?.pushName || "",
    ).trim();
    const phone = String(
      chat?.phoneNumber ||
        (String(jid).endsWith("@s.whatsapp.net")
          ? String(jid).slice(0, -"@s.whatsapp.net".length)
          : ""),
    ).trim();
    const lid = String(chat?.lid || (String(jid).endsWith("@lid") ? jid : "")).trim();

    let title;
    if (foundName && phone) title = `${foundName} (${phone})`;
    else if (foundName && foundName !== lid) title = foundName;
    else if (phone) title = phone;
    else if (lid) title = lid;
    else title = displayNameForJid(jid);

    // Only show the LID label when a real contact name is the title and the
    // title itself is not already the LID.
    const showLid = Boolean(lid) && Boolean(foundName) && title !== lid;
    return { title, lid: showLid ? lid : "" };
  }

  /**
   * Name shown on an incoming bubble. Same fallback chain as the chat header:
   * saved/contact name, then phone, then LID, and finally the raw JID.
   */
  function bubbleSenderName(msg, chatJid) {
    const ident = chatIdentity(chatJid);
    const senderJid = String(msg?.senderJid || msg?.key?.participant || chatJid || "");
    const own = String(msg?.senderName || "").trim();
    if (own) return { label: own, jid: senderJid };
    const phone = String(msg?.senderPhone || "").trim();
    if (phone) return { label: phone, jid: senderJid };
    if (senderJid && !isGroupJid(senderJid)) {
      const resolved = chatIdentity(senderJid);
      if (resolved.title) return { label: resolved.title, jid: senderJid };
    }
    return { label: ident.title, jid: senderJid };
  }

  function renderTextWithMarkdown(raw) {
    // WhatsApp-first parser with safe Markdown enrichment; see lib/messageFormat.js.
    return window.MessageFormat?.render(raw) ?? escapeHtml(raw);
  }

  const attachmentIcons = {
    image:
      '<rect x="3" y="3" width="18" height="18" rx="3"/><circle cx="8.5" cy="8.5" r="1.5"/><path d="m21 15-5-5L5 21"/>',
    video: '<rect x="3" y="4" width="18" height="16" rx="3"/><path d="m10 8 6 4-6 4Z"/>',
    document: '<path d="M5 21V3h9l5 5v13ZM14 3v6h5M8 13h8m-8 4h6"/>',
    audio:
      '<path d="M9 18V5l11-2v13M9 9l11-2"/><ellipse cx="6" cy="18" rx="3" ry="2"/><ellipse cx="17" cy="16" rx="3" ry="2"/>',
    play: '<path d="m9 5 11 7-11 7Z" fill="currentColor" stroke="none"/>',
    pause: '<path d="M9 5v14m6-14v14" stroke-width="3"/>',
    download: '<path d="M12 3v12m-4-4 4 4 4-4M5 16v4h14v-4"/>',
  };

  function attachmentIcon(kind) {
    return `<svg aria-hidden="true" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round">${attachmentIcons[kind]}</svg>`;
  }

  function attachmentButton(action, id, label, content) {
    return `<button type="button" class="msg-attachment-button" data-attachment="${action}" data-id="${escapeHtml(id)}" aria-label="${label}" title="${label}">${content}</button>`;
  }

  function audioTime(seconds) {
    const time = Number.isFinite(seconds) ? Math.max(0, Math.floor(seconds)) : 0;
    return `${Math.floor(time / 60)}:${String(time % 60).padStart(2, "0")}`;
  }

  function attachmentUrl(sessionId, jid, id) {
    return `/dashboard/api/sessions/${encodeURIComponent(sessionId)}/chats/${encodeURIComponent(jid)}/media/${encodeURIComponent(id)}`;
  }

  function attachmentView(media, id, url) {
    if (media.preview === "pdf") {
      return `<a class="msg-attachment-button" href="${escapeHtml(url)}" target="_blank" rel="noopener noreferrer" aria-label="View PDF in a New Tab" title="View PDF in a New Tab">View</a>`;
    }
    return media.preview ? attachmentButton("view", id, "View", "View") : "";
  }

  function renderAttachment(media, id, sessionId, jid) {
    if (!media) return "";
    const available = media.available && Boolean(id);
    const type =
      media.kind === "video" ? "video" : media.kind === "document" ? "document" : "image";
    const download = available
      ? attachmentButton("download", id, "Download", attachmentIcon("download"))
      : "";
    const audio = media.kind === "audio";
    const controls = audio
      ? `<div class="msg-attachment-tray msg-audio-tray" data-audio-id="${escapeHtml(id)}">
          ${available && media.preview ? attachmentButton("play", id, `Play ${escapeHtml(media.name)}`, attachmentIcon("play")) : attachmentIcon("audio")}
          <div class="msg-audio-track">
            <input type="range" min="0" max="${Number(media.duration) || 1}" step="0.1" value="0" aria-label="Audio Progress" disabled>
            <span class="msg-audio-time" aria-live="off">${available ? audioTime(media.duration) : "Media Unavailable"}</span>
          </div>
          ${download}
        </div>`
      : `<div class="msg-attachment-tray" data-media-kind="${type}">
          <div class="msg-attachment-symbol">${attachmentIcon(type)}${media.preview === "pdf" ? "<span>PDF</span>" : ""}</div>
          ${available ? attachmentView(media, id, attachmentUrl(sessionId, jid, id)) : ""}
          ${download}
          ${available ? "" : '<span class="msg-attachment-unavailable">Media Unavailable</span>'}
        </div>`;
    return `<figure class="msg-attachment">${controls}<figcaption>${escapeHtml(media.name)}</figcaption></figure>`;
  }

  function renderActions(actions) {
    if (!actions?.length) return "";
    const pills = actions.map(({ label, href }) =>
      href
        ? `<a class="msg-action-pill msg-action-link" href="${escapeHtml(href)}" target="_blank" rel="noopener noreferrer">${escapeHtml(label)}</a>`
        : `<span class="msg-action-pill">${escapeHtml(label)}</span>`,
    );
    return `<div class="msg-actions">${pills.join("")}</div>`;
  }

  function renderReactions(reactions) {
    if (!Array.isArray(reactions)) return "";
    const counts = new Map();
    for (const reaction of reactions) {
      const emoji = typeof reaction?.text === "string" ? reaction.text.trim() : "";
      if (emoji) counts.set(emoji, (counts.get(emoji) || 0) + 1);
    }
    if (!counts.size) return "";
    return `<div class="msg-reactions" role="group" aria-label="Reactions">${[...counts]
      .map(([emoji, count]) => `<span class="msg-reaction">${escapeHtml(emoji)}${count > 1 ? ` ${count}` : ""}</span>`)
      .join("")}</div>`;
  }

  function isCurrentRoom(sessionId, jid) {
    return sessionId === selectedSessionId && jid === selectedJid;
  }

  let activeMediaPreview = null;
  let activeAudio = null;

  function updateAudioControls(state) {
    const { audio, tray, media } = state;
    if (!tray?.isConnected) return;
    const button = tray.querySelector('[data-attachment="play"]');
    const seek = tray.querySelector('input[type="range"]');
    const time = tray.querySelector(".msg-audio-time");
    const playing = !audio.paused && !audio.ended;
    const label = `${playing ? "Pause" : "Play"} ${media.name}`;
    if (button.getAttribute("aria-label") !== label) {
      button.setAttribute("aria-label", label);
      button.title = label;
      UI.setHtml(button, attachmentIcon(playing ? "pause" : "play"));
    }
    const ready = Number.isFinite(audio.duration) && audio.duration > 0;
    seek.disabled = !ready;
    seek.max = String(ready ? audio.duration : Number(media.duration) || 1);
    seek.value = String(audio.currentTime);
    time.textContent = state.error
      ? "Media Unavailable"
      : `${audioTime(audio.currentTime)} / ${audioTime(ready ? audio.duration : media.duration)}`;
  }

  function stopAudio() {
    if (!activeAudio) return;
    const state = activeAudio;
    activeAudio = null;
    state.audio.pause();
    state.audio.removeAttribute("src");
    state.audio.load();
    updateAudioControls(state);
  }

  function bindAudio(state, tray) {
    state.tray = tray;
    tray.querySelector('input[type="range"]').oninput = (event) => {
      state.audio.currentTime = Number(event.target.value);
    };
    updateAudioControls(state);
  }

  function toggleAudio(button, sessionId, jid, media, url) {
    const id = button.dataset.id;
    if (
      activeAudio?.id === id &&
      activeAudio.sessionId === sessionId &&
      activeAudio.jid === jid &&
      !activeAudio.error
    ) {
      if (!activeAudio.audio.paused) activeAudio.audio.pause();
      else playAudio(activeAudio);
      return;
    }
    stopAudio();
    const audio = new Audio();
    const state = { id, sessionId, jid, media, audio, tray: null, error: false };
    activeAudio = state;
    for (const event of ["play", "pause", "ended", "loadedmetadata", "timeupdate"]) {
      audio.addEventListener(event, () => {
        if (activeAudio === state) updateAudioControls(state);
      });
    }
    audio.addEventListener("error", () => showAudioError(state));
    bindAudio(state, button.closest(".msg-audio-tray"));
    // Reuse the player across polling renders; no source exists until Play.
    audio.src = url;
    playAudio(state);
  }

  function showAudioError(state) {
    if (activeAudio !== state) return;
    state.error = true;
    updateAudioControls(state);
  }

  function playAudio(state) {
    state.audio.play().catch((error) => {
      if (error.name !== "AbortError") showAudioError(state);
    });
  }

  function showMediaPreview(url, media) {
    const tag = { image: "img", video: "video", audio: "audio" }[media.preview];
    if (!tag) return;
    activeMediaPreview?.();
    window.Modal.show(media.name, '<div class="chat-media-preview" id="chat-media-preview"></div>');
    const container = document.getElementById("chat-media-preview");
    const overlay = document.getElementById("modal-overlay");
    if (!container || !overlay) return;

    const element = document.createElement(tag);
    if (tag === "img") {
      element.alt = media.name;
    } else {
      element.controls = true;
      element.preload = "metadata";
      if (tag === "video") element.playsInline = true;
    }
    element.addEventListener(
      "error",
      () => {
        if (!container.isConnected) return;
        container.textContent = "Preview unavailable. Try Download or retry later.";
      },
      { once: true },
    );
    const observer = new MutationObserver(() => {
      if (!container.isConnected || overlay.classList.contains("hidden")) stop();
    });
    const stop = () => {
      observer.disconnect();
      element.removeAttribute("src");
      if (tag !== "img") element.load();
      container.replaceChildren();
      if (activeMediaPreview === stop) activeMediaPreview = null;
    };
    activeMediaPreview = stop;
    observer.observe(overlay, {
      attributes: true,
      attributeFilter: ["class"],
      childList: true,
      subtree: true,
    });
    container.append(element);
    // Assigning src is the first request for this attachment, after View.
    element.src = url;
  }

  function formatMessageTime(ts) {
    if (!ts) return "";
    const numeric = typeof ts === "object" && ts.low ? ts.low : Number(ts);
    if (!numeric || Number.isNaN(numeric)) return "";
    const date = new Date(numeric * 1000);
    if (Number.isNaN(date.getTime())) return "";
    return date.toLocaleTimeString([], {
      hour: "2-digit",
      minute: "2-digit",
    });
  }

  /** Calendar day of a message timestamp, or "" when it cannot be read. */
  function dayKeyOf(seconds) {
    if (!seconds) return "";
    const date = new Date(seconds * 1000);
    if (Number.isNaN(date.getTime())) return "";
    return `${date.getFullYear()}-${date.getMonth() + 1}-${date.getDate()}`;
  }

  /** WhatsApp-style separator: Today, Yesterday, then the full date. */
  function formatDayLabel(seconds) {
    const date = new Date(seconds * 1000);
    const today = new Date();
    const yesterday = new Date();
    yesterday.setDate(today.getDate() - 1);
    const sameDay = (a, b) =>
      a.getFullYear() === b.getFullYear() &&
      a.getMonth() === b.getMonth() &&
      a.getDate() === b.getDate();

    if (sameDay(date, today)) return "Today";
    if (sameDay(date, yesterday)) return "Yesterday";
    return date.toLocaleDateString(undefined, {
      weekday: "long",
      day: "numeric",
      month: "long",
      year: "numeric",
    });
  }

  /** Full date and time, shown on hover so an old bubble is never ambiguous. */
  function formatFullTimestamp(seconds) {
    if (!seconds) return "";
    const date = new Date(seconds * 1000);
    if (Number.isNaN(date.getTime())) return "";
    return date.toLocaleString(undefined, {
      weekday: "short",
      day: "numeric",
      month: "short",
      year: "numeric",
      hour: "2-digit",
      minute: "2-digit",
    });
  }

  function normalizeTimestampSeconds(ts) {
    if (!ts) return null;
    if (typeof ts === "number" && !Number.isNaN(ts)) return ts;
    if (typeof ts === "string" && ts.trim() && !Number.isNaN(Number(ts))) {
      return Number(ts);
    }
    if (typeof ts === "object") {
      if (typeof ts.low === "number") return ts.low;
      if (typeof ts.toNumber === "function") {
        const n = ts.toNumber();
        if (!Number.isNaN(n)) return n;
      }
    }
    return null;
  }

  /**
   * Map a participant JID to the direct-chat room that already exists. A group
   * member may be addressed by LID while the room is stored under the phone
   * number (or the reverse), so opening "message privately" must land on the
   * existing conversation instead of an empty duplicate.
   */
  function resolveExistingRoom(rawJid) {
    const target = normalizeJid(rawJid);
    const isPn = (value) => String(value).endsWith("@s.whatsapp.net");
    const targetIsPn = isPn(target);
    const targetPhone = jidPhoneOnly(target);

    const match = chatCache.find((chat) => {
      const id = normalizeJid(chat.id);
      if (id === target) return true;
      // Room stored as PN, participant given as its LID alias.
      if (chat.lid && normalizeJid(chat.lid) === target) return true;
      // Room stored as LID, participant given as its PN: phoneNumber is the PN
      // alias, so it matches in both directions.
      if (chat.phoneNumber && targetIsPn && jidPhoneOnly(chat.phoneNumber) === targetPhone) {
        return true;
      }
      return isPn(id) && targetIsPn && jidPhoneOnly(id) === targetPhone;
    });

    return match?.id ? normalizeJid(match.id) : target;
  }

  /** Fetch a download endpoint with the session cookie and save the result. */
  async function downloadFile(url, fallbackName, attachment = false) {
    try {
      const token = window.API.getToken();
      const response = await fetch(url, {
        credentials: "same-origin",
        headers: token ? { Authorization: `Bearer ${token}` } : {},
      });
      if (!response.ok) {
        const failure = attachment ? await response.json().catch(() => ({})) : {};
        Toast.error(failure.message || (attachment ? "Media Unavailable" : "Download failed"));
        return false;
      }
      const blob = await response.blob();
      const disposition = response.headers.get("content-disposition") || "";
      const match = /filename="([^"]+)"/.exec(disposition);
      const href = URL.createObjectURL(blob);
      const link = document.createElement("a");
      link.href = href;
      link.download = match?.[1] || fallbackName;
      document.body.appendChild(link);
      link.click();
      link.remove();
      URL.revokeObjectURL(href);
      return true;
    } catch {
      Toast.error(attachment ? "Media Unavailable" : "Download failed");
      return false;
    }
  }

  function handleAttachmentAction(button, sessionId, jid, attachments) {
    if (!isCurrentRoom(sessionId, jid)) return;
    const { id, attachment: action } = button.dataset;
    const media = attachments.get(id);
    if (!media) return;
    const url = attachmentUrl(sessionId, jid, id);
    if (action === "view") showMediaPreview(url, media);
    if (action === "play") toggleAudio(button, sessionId, jid, media, url);
    if (action === "download") void downloadFile(`${url}?download=1`, media.name, true);
  }

  let chatMenuElement = null;
  let chatMenuCleanup = null;

  function closeChatMenu() {
    chatMenuElement?.remove();
    chatMenuElement = null;
    if (chatMenuCleanup) {
      chatMenuCleanup();
      chatMenuCleanup = null;
    }
  }

  function openChatMenu(anchor, jid) {
    closeChatMenu();

    const isGroup = isGroupJid(jid) || selectedMode === "groups";
    const canClear = can("manageSessions");
    const canManageGroup = can("manageGroups");
    const room = roomState[normalizeJid(jid)];
    const handover = room?.handover;
    const items = [
      {
        action: "reload",
        label: "Reload",
        icon: '<path d="M21 12a9 9 0 1 1-2.64-6.36"/><polyline points="21 3 21 9 15 9"/>',
      },
      ...(isGroup
        ? [
            {
              action: "members",
              label: "Members",
              icon: '<path d="M17 21v-2a4 4 0 0 0-4-4H5a4 4 0 0 0-4 4v2"/><circle cx="9" cy="7" r="4"/><path d="M23 21v-2a4 4 0 0 0-3-3.87"/><path d="M16 3.13a4 4 0 0 1 0 7.75"/>',
            },
          ]
        : []),
      {
        action: "read",
        label: "Mark Read",
        icon: '<polyline points="20 6 9 17 4 12"/>',
      },
      {
        action: room?.pinned ? "unpin" : "pin",
        label: room?.pinned ? "Unpin Chat" : "Pin Chat",
        icon: '<path d="m16 3 5 5-4 2-2 5-3 1-4-4 1-3 5-2zM10 14l-6 6"/>',
      },
      ...(handover && can("replyIncoming") ? [{
        action: "resolve-handover",
        label: "Resolve & Resume AI",
        icon: '<polyline points="20 6 9 17 4 12"/>',
      }] : []),
      { separator: true },
      {
        action: "memory",
        label: "View Memory",
        icon: '<path d="M12 8v4l3 3"/><circle cx="12" cy="12" r="9"/>',
      },
      {
        action: "exportchat",
        label: "Export Chat",
        icon: '<path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"/><polyline points="7 10 12 15 17 10"/><line x1="12" y1="15" x2="12" y2="3"/>',
      },
      ...(canClear ? [{ separator: true }] : []),
      ...(canClear
        ? [
            {
              action: "end",
              label: "End Chat",
              icon: '<circle cx="12" cy="12" r="9"/><line x1="9" y1="9" x2="15" y2="15"/><line x1="15" y1="9" x2="9" y2="15"/>',
            },
            {
              action: "clear",
              label: "Clear Chat",
              icon: '<path d="M21 15a2 2 0 0 1-2 2H7l-4 4V5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2z"/><line x1="9" y1="9" x2="15" y2="15"/><line x1="15" y1="9" x2="9" y2="15"/>',
            },
          ]
        : []),
      ...(isGroup && canManageGroup
        ? [
            {
              action: "exit",
              label: "Exit & Delete",
              danger: true,
              icon: '<path d="M9 21H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h4"/><polyline points="16 17 21 12 16 7"/><line x1="21" y1="12" x2="9" y2="12"/>',
            },
          ]
        : []),
      ...(!isGroup && canClear
        ? [
            {
              action: "delete",
              label: "Delete Chat",
              danger: true,
              icon: '<polyline points="3 6 5 6 21 6"/><path d="M19 6l-1 14a2 2 0 0 1-2 2H8a2 2 0 0 1-2-2L5 6"/><path d="M10 11v6M14 11v6"/><path d="M9 6V4a1 1 0 0 1 1-1h4a1 1 0 0 1 1 1v2"/>',
            },
          ]
        : []),
    ];

    const rect = anchor.getBoundingClientRect();
    const menu = document.createElement("div");
    menu.className = "chat-action-menu";
    UI.setHtml(
      menu,
      items
        .map((item) => {
          if (item.separator) return '<div class="chat-action-sep" role="separator"></div>';
          return `<button type="button" class="chat-action-item ${item.danger ? "chat-action-danger" : ""}" data-action="${item.action}"><svg aria-hidden="true" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">${item.icon}</svg><span>${item.label}</span></button>`;
        })
        .join(""),
    );
    menu.style.top = `${Math.max(8, Math.min(rect.bottom + 6, window.innerHeight - (items.length * 42 + 20)))}px`;
    menu.style.left = `${Math.min(rect.left, window.innerWidth - 190)}px`;
    document.body.appendChild(menu);
    chatMenuElement = menu;

    menu.querySelectorAll("[data-action]").forEach((button) => {
      button.addEventListener("click", async (event) => {
        event.stopPropagation();
        const action = button.dataset.action;
        closeChatMenu();
        await runChatAction(action, jid);
      });
    });

    const onOutside = (event) => {
      if (!menu.contains(event.target)) closeChatMenu();
    };
    const onKey = (event) => {
      if (event.key === "Escape") closeChatMenu();
    };
    setTimeout(() => document.addEventListener("click", onOutside), 0);
    document.addEventListener("keydown", onKey);
    chatMenuCleanup = () => {
      document.removeEventListener("click", onOutside);
      document.removeEventListener("keydown", onKey);
    };
  }

  async function runChatAction(action, jid) {
    const page = window.ChatRoomsPage;
    if (!page || !selectedSessionId) return;

    if (action === "pin" || action === "unpin") {
      const sessionId = selectedSessionId;
      const result = await API.post(
        `/sessions/${encodeURIComponent(sessionId)}/chats/${encodeURIComponent(jid)}/pin`,
        { pinned: action === "pin" },
      );
      if (!result.success) Toast.error(result.message || "Could not update chat pin");
      else if (sessionId === selectedSessionId) await page.loadChatList(false);
      return;
    }

    if (action === "resolve-handover") {
      const handover = roomState[normalizeJid(jid)]?.handover;
      if (handover) await page.updateHandover(jid, handover, true);
      return;
    }

    if (action === "reload") {
      selectedJid = jid;
      await page.loadConversation(jid, false, true);
      await page.loadChatList(false);
      return;
    }

    if (action === "members") {
      await page.showGroupMembers(jid);
      return;
    }

    if (action === "read") {
      await page.markRoomAsRead(jid, true, true);
      return;
    }

    if (action === "memory") {
      await page.showMemory(jid);
      return;
    }

    if (action === "exportchat") {
      await downloadFile(
        `/dashboard/api/sessions/${encodeURIComponent(selectedSessionId)}/chats/${encodeURIComponent(jid)}/export`,
        `chat-${selectedSessionId}-${jid.replace(/[^a-zA-Z0-9._-]/g, "_")}.json`,
      );
      return;
    }

    if (action === "end") {
      const confirmed = await window.Modal.confirm(
        "End Chat",
        "Clear assistant memory and cached attachments? Messages stay, and attachments can be fetched again if WhatsApp still has them.",
        { confirmText: "End Chat", cancelText: "Cancel", variant: "danger" },
      );
      if (!confirmed) return;
      const result = await API.post(
        `/sessions/${encodeURIComponent(selectedSessionId)}/chats/end`,
        {
          jid,
        },
      );
      if (!result.success) {
        Toast.error(result.message || "Failed to end chat");
        return;
      }
      if (activeAudio?.jid === jid && activeAudio.sessionId === selectedSessionId) stopAudio();
      Toast.success("Chat ended; memory and attachments cleared");
      return;
    }

    if (action === "exit") {
      const confirmed = await window.Modal.confirm(
        "Exit & Delete Group",
        `Leave this group and delete its chat on WhatsApp and in the dashboard?<br><br><strong>${escapeHtml(jidPhoneOnly(jid))}</strong><br><br>You will stop receiving messages from this group. This cannot be undone.`,
        { confirmText: "Exit & delete", variant: "danger" },
      );
      if (!confirmed) return;

      const result = await API.post(
        `/groups/${encodeURIComponent(selectedSessionId)}/leave-and-delete/${encodeURIComponent(jid)}`,
        {},
      );
      if (!result.success) {
        Toast.error(result.message || "Failed to exit the group");
        return;
      }

      groupInventoryCache.at = 0;
      Toast.success("Left and deleted the group");
      if (jid === selectedJid) {
        stopAudio();
        page.backToChatList();
      }
      await page.loadChatList(true, true);
      return;
    }

    const isClear = action === "clear";
    const confirmed = await window.Modal.confirm(
      isClear ? "Clear Chat" : "Delete Chat",
      `${
        isClear
          ? "Clear this chat's history on WhatsApp and in the dashboard?"
          : "Delete this chat on WhatsApp and in the dashboard?"
      }<br><br><strong>${escapeHtml(jidPhoneOnly(jid))}</strong><br><br>${
        isClear
          ? "This cannot be undone."
          : "The chat and its history will be removed. This cannot be undone."
      }`,
      { confirmText: isClear ? "Clear chat" : "Delete chat", variant: "danger" },
    );
    if (!confirmed) return;

    const result = await API.post(
      `/sessions/${encodeURIComponent(selectedSessionId)}/chats/${isClear ? "clear" : "delete"}`,
      { jid },
    );
    if (!result.success) {
      Toast.error(result.message || "Action failed");
      return;
    }

    if (activeAudio?.jid === jid && activeAudio.sessionId === selectedSessionId) stopAudio();
    if (isClear) {
      Toast.success(`Cleared ${result.data?.clearedMessages ?? 0} messages in this chat`);
      if (jid === selectedJid) await page.loadConversation(jid, false);
      await page.loadChatList(false);
      return;
    }

    Toast.success("Chat deleted on WhatsApp and in the dashboard");
    if (jid === selectedJid) {
      page.backToChatList();
    }
    await page.loadChatList(false);
  }

  window.ChatRoomsPage = {
    setReadSyncStatus(text = "", kind = "") {
      const el = document.getElementById("chatroom-read-status");
      if (!el) return;

      if (!text) {
        el.textContent = "";
        el.className = "chatroom-read-status";
        el.classList.add("is-hidden");
        return;
      }

      el.textContent = text;
      el.className = `chatroom-read-status ${kind}`;
      el.classList.remove("is-hidden");
    },

    async sendChatPresence(type, jid, sessionId = selectedSessionId, force = false) {
      if (!sessionId || !jid) return;

      const targetKey = `${sessionId}:${normalizeJid(jid)}`;
      const now = Date.now();
      const last = outgoingPresenceState.get(targetKey);
      if (!force && last && last.type === type && now - last.at < Number(last.cooldownMs || 0)) {
        return;
      }

      try {
        const nextCooldownMs = randomBetween(
          OUTGOING_PRESENCE_THROTTLE_MIN_MS,
          OUTGOING_PRESENCE_THROTTLE_MAX_MS,
        );
        await API.post(`/sessions/${encodeURIComponent(sessionId)}/chats/presence`, { type, jid });
        outgoingPresenceState.set(targetKey, {
          type,
          at: now,
          cooldownMs: nextCooldownMs,
        });
      } catch {
        // Presence send is best-effort for UX only.
      }
    },

    armOutgoingTypingKeepAlive() {
      if (outgoingTypingKeepAliveTimer) {
        clearTimeout(outgoingTypingKeepAliveTimer);
        outgoingTypingKeepAliveTimer = null;
      }

      if (!outgoingTypingActive || !outgoingTypingComposingSent) return;

      const keepAliveMs = randomBetween(TYPING_KEEPALIVE_MIN_MS, TYPING_KEEPALIVE_MAX_MS);

      outgoingTypingKeepAliveTimer = setTimeout(() => {
        if (!outgoingTypingActive || !outgoingTypingSessionId || !outgoingTypingJid) {
          return;
        }

        void this.sendChatPresence("composing", outgoingTypingJid, outgoingTypingSessionId);
        this.armOutgoingTypingKeepAlive();
      }, keepAliveMs);
    },

    scheduleOutgoingTypingPresence(jid) {
      if (!selectedSessionId || !jid || isSending) return;

      const sameTarget =
        outgoingTypingActive &&
        outgoingTypingSessionId === selectedSessionId &&
        normalizeJid(outgoingTypingJid) === normalizeJid(jid);

      if (!sameTarget && outgoingTypingActive) {
        void this.pauseOutgoingTypingPresence();
      }

      if (!sameTarget) {
        outgoingTypingSessionId = selectedSessionId;
        outgoingTypingJid = jid;
        outgoingTypingActive = true;
        outgoingTypingComposingSent = false;
        if (outgoingTypingStartTimer) {
          clearTimeout(outgoingTypingStartTimer);
          outgoingTypingStartTimer = null;
        }
        if (outgoingTypingKeepAliveTimer) {
          clearTimeout(outgoingTypingKeepAliveTimer);
          outgoingTypingKeepAliveTimer = null;
        }

        const startDelayMs = randomBetween(
          TYPING_COMPOSING_START_MIN_MS,
          TYPING_COMPOSING_START_MAX_MS,
        );
        const startSessionId = selectedSessionId;
        const startJid = jid;
        outgoingTypingStartTimer = setTimeout(() => {
          outgoingTypingStartTimer = null;
          if (
            !outgoingTypingActive ||
            outgoingTypingSessionId !== startSessionId ||
            normalizeJid(outgoingTypingJid) !== normalizeJid(startJid)
          ) {
            return;
          }

          void this.sendChatPresence("composing", startJid, startSessionId);
          outgoingTypingComposingSent = true;
          this.armOutgoingTypingKeepAlive();
        }, startDelayMs);
      } else if (outgoingTypingComposingSent && !outgoingTypingKeepAliveTimer) {
        this.armOutgoingTypingKeepAlive();
      }

      if (outgoingTypingPauseTimer) {
        clearTimeout(outgoingTypingPauseTimer);
      }

      const idlePauseMs = randomBetween(
        TYPING_PAUSE_AFTER_IDLE_MIN_MS,
        TYPING_PAUSE_AFTER_IDLE_MAX_MS,
      );
      outgoingTypingPauseTimer = setTimeout(() => {
        void this.pauseOutgoingTypingPresence();
      }, idlePauseMs);
    },

    async pauseOutgoingTypingPresence(forceSendPaused = false) {
      if (outgoingTypingPauseTimer) {
        clearTimeout(outgoingTypingPauseTimer);
        outgoingTypingPauseTimer = null;
      }
      if (outgoingTypingStartTimer) {
        clearTimeout(outgoingTypingStartTimer);
        outgoingTypingStartTimer = null;
      }
      if (outgoingTypingKeepAliveTimer) {
        clearTimeout(outgoingTypingKeepAliveTimer);
        outgoingTypingKeepAliveTimer = null;
      }

      const hasActiveTyping = outgoingTypingActive;
      const hadComposingSent = outgoingTypingComposingSent;
      const sessionId = outgoingTypingSessionId;
      const jid = outgoingTypingJid;

      outgoingTypingActive = false;
      outgoingTypingComposingSent = false;
      outgoingTypingSessionId = "";
      outgoingTypingJid = "";

      if (!sessionId || !jid) return;
      if (!hasActiveTyping && !forceSendPaused) return;
      if (!hadComposingSent && !forceSendPaused) return;

      await this.sendChatPresence("paused", jid, sessionId, forceSendPaused);
    },

    async render() {
      const pollCfg = loadPollingConfig();
      const sessions = await this.getSessions();
      latestSessions = sessions;
      selectedSessionId =
        window.App?.resolveSelectedSession?.(sessions) ||
        sessions[0]?.sessionId ||
        sessions[0]?.id ||
        "";
      selectedJid = "";
      selectedMode = "personal";
      chatCache = [];
      const activeSession =
        sessions.find((session) => (session.sessionId || session.id) === selectedSessionId) ||
        sessions[0];
      activeSelfJid = normalizeJid(activeSession?.user?.id || "");
      activeSelfLid = normalizeJid(activeSession?.user?.lid || "");

      UI.setHtml(
        document.getElementById("page-content"),
        `
			<div class="chatrooms-page">
				<div class="chatrooms-toolbar">
					<div class="chatrooms-toolbar-controls">
						<div class="form-group chatrooms-session-group">
							<label for="chatrooms-session">Session</label>
							<select id="chatrooms-session" ${selectedSessionId ? "" : "disabled"}>
							${
                sessions.length
                  ? sessions
                      .map(
                        (s) =>
                          `<option value="${escapeHtml(s.sessionId || s.id)}">${escapeHtml(UI.sessionLabel(s, sessions))}</option>`,
                      )
                      .join("")
                  : "<option>No connected sessions</option>"
              }
							</select>
						</div>
						<div class="chatrooms-mode-toggle" id="chatrooms-mode-toggle">
							<button class="chatrooms-mode-btn active" data-mode="personal">Personal</button>
							<button class="chatrooms-mode-btn" data-mode="groups">Groups</button>
						</div>
						<div class="form-group chatrooms-search-group">
							<label for="chatrooms-search">Search Chat</label>
							<input type="text" id="chatrooms-search" placeholder="Search by name / JID" />
						</div>

						<div class="chatrooms-toolbar-actions">
						<div class="chatrooms-action-buttons">
							<button class="btn btn-outline btn-icon" id="chatrooms-polling-toggle" type="button" title="Polling settings" aria-label="Polling settings" ${selectedSessionId ? "" : "disabled"}>
								<svg aria-hidden="true" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round">
									<line x1="4" y1="21" x2="4" y2="14"/><line x1="4" y1="10" x2="4" y2="3"/>
									<line x1="12" y1="21" x2="12" y2="12"/><line x1="12" y1="8" x2="12" y2="3"/>
									<line x1="20" y1="21" x2="20" y2="16"/><line x1="20" y1="12" x2="20" y2="3"/>
									<line x1="1" y1="14" x2="7" y2="14"/><line x1="9" y1="8" x2="15" y2="8"/><line x1="17" y1="16" x2="23" y2="16"/>
								</svg>
							</button>
							<button class="btn btn-outline btn-icon" id="chatrooms-refresh" title="Refresh chat list" aria-label="Refresh chat list" ${selectedSessionId ? "" : "disabled"}>
								<svg aria-hidden="true" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round">
									<polyline points="23 4 23 10 17 10"/><path d="M20.49 15a9 9 0 1 1-2.12-9.36L23 10"/>
								</svg>
							</button>
							${can("manageGroups") ? `<button class="btn btn-outline hidden" id="chatrooms-create-group" type="button" title="Create group" aria-label="Create group" ${selectedSessionId ? "" : "disabled"}>+ Group</button>` : ""}
						</div>
							<span class="badge badge-info" id="polling-mode-badge" title="Polling interval">POLL 5 sec</span>
						</div>
					</div>

					<div class="chatrooms-toolbar-primary">
						<button class="btn btn-primary" id="chatrooms-new-message" type="button" ${selectedSessionId ? "" : "disabled"}>+ New Message</button>
					</div>
				</div>

				<div class="chatrooms-polling-panel-row" id="chatrooms-polling-panel-row" hidden>
					<div class="chatrooms-polling-panel" id="chatrooms-polling-panel">
						<div class="form-group chatrooms-polling-group">
							<label>Polling (ms)</label>
							<div class="chatrooms-polling-controls">
								<div class="chatrooms-polling-inputs">
									<input type="number" id="poll-active-ms" min="1500" max="20000" value="${pollCfg.activeMs}" title="Active tab interval" placeholder="Active" />
									<input type="number" id="poll-idle-ms" min="5000" max="120000" value="${pollCfg.idleMs}" title="Background tab interval" placeholder="Idle" />
								</div>
								<button class="btn btn-outline btn-sm" id="poll-apply-btn" type="button">Apply</button>
							</div>
							<p class="chatrooms-polling-help">Left input is for active tab interval, right input is for background interval.</p>
						</div>
					</div>
				</div>

				<div class="chatrooms-layout">
					<aside class="chatrooms-sidebar" id="chatrooms-sidebar"></aside>
					<section class="chatrooms-main" id="chatrooms-main"></section>
				</div>
			</div>`,
      );

      const sessionSelect = document.getElementById("chatrooms-session");
      const refreshBtn = document.getElementById("chatrooms-refresh");
      const searchInput = document.getElementById("chatrooms-search");
      const pollToggleBtn = document.getElementById("chatrooms-polling-toggle");
      const pollPanelRow = document.getElementById("chatrooms-polling-panel-row");
      const pollPanel = document.getElementById("chatrooms-polling-panel");
      const pollApplyBtn = document.getElementById("poll-apply-btn");
      const pollActiveInput = document.getElementById("poll-active-ms");
      const pollIdleInput = document.getElementById("poll-idle-ms");

      document.getElementById("chatrooms-new-message")?.addEventListener("click", () => {
        this.openNewMessageModal();
      });

      if (!selectedSessionId) {
        UI.setHtml(
          document.getElementById("chatrooms-sidebar"),
          '<div class="chatrooms-empty">No session available. Please create and connect a session first.</div>',
        );
        UI.setHtml(
          document.getElementById("chatrooms-main"),
          '<div class="chatrooms-empty">Select a session to start testing chat rooms.</div>',
        );
        return;
      }

      document.querySelectorAll(".chatrooms-mode-btn").forEach((btn) => {
        btn.addEventListener("click", async () => {
          stopAudio();
          selectedMode = btn.dataset.mode;
          selectedJid = "";
          btn.closest(".chatrooms-page")?.classList.remove("is-conversation-open");
          document.querySelectorAll(".chatrooms-mode-btn").forEach((b) => {
            b.classList.remove("active");
          });
          btn.classList.add("active");
          document
            .getElementById("chatrooms-create-group")
            ?.classList.toggle("hidden", selectedMode !== "groups");
          await this.loadChatList(true, true);
        });
      });

      sessionSelect.value = selectedSessionId;
      sessionSelect.addEventListener("change", async (e) => {
        stopAudio();
        selectedSessionId = e.target.value;
        roomState = {};
        seenHandovers.clear();
        window.App?.setSelectedSessionId?.(selectedSessionId);
        selectedJid = "";
        sessionSelect.closest(".chatrooms-page")?.classList.remove("is-conversation-open");
        const currentSession = latestSessions.find(
          (s) => (s.sessionId || s.id) === selectedSessionId,
        );
        activeSelfJid = normalizeJid(currentSession?.user?.id || "");
        activeSelfLid = normalizeJid(currentSession?.user?.lid || "");
        this.startPresenceStream();
        await this.loadChatList(true, true);
      });

      searchInput.addEventListener("input", async () => {
        await this.renderChatListFromCache(searchInput.value.trim().toLowerCase());
      });

      refreshBtn.addEventListener("click", async () => {
        await this.loadChatList(true, selectedMode === "groups");
        if (selectedJid) {
          await this.loadConversation(selectedJid);
        }
      });

      pollToggleBtn.addEventListener("click", () => {
        const isOpen = pollPanelRow && !pollPanelRow.hasAttribute("hidden");
        if (!isOpen) {
          pollPanelRow?.removeAttribute("hidden");
          requestAnimationFrame(() => pollPanel.classList.add("is-open"));
          pollToggleBtn.classList.add("active");
          pollActiveInput?.focus();
          return;
        }
        pollPanel.classList.remove("is-open");
        pollToggleBtn.classList.remove("active");
        setTimeout(() => {
          pollPanelRow?.setAttribute("hidden", "hidden");
        }, 170);
      });

      pollApplyBtn.addEventListener("click", () => {
        const next = savePollingConfig(pollActiveInput.value, pollIdleInput.value);
        pollActiveInput.value = String(next.activeMs);
        pollIdleInput.value = String(next.idleMs);
        this.restartPollingSoon();
        Toast.success("Polling interval updated");
      });

      document.getElementById("chatrooms-create-group")?.addEventListener("click", () => {
        this.showCreateGroupModal();
      });
      document
        .getElementById("chatrooms-create-group")
        ?.classList.toggle("hidden", selectedMode !== "groups");

      await this.loadChatList(true, selectedMode === "groups");
      this.bindPollingLifecycle();
      this.startPolling();
      this.startPresenceStream();
    },

    bindPollingLifecycle() {
      window.removeEventListener("focus", this.onWindowFocus);
      window.removeEventListener("blur", this.onWindowBlur);
      document.removeEventListener("visibilitychange", this.onVisibilityChange);

      window.addEventListener("focus", this.onWindowFocus);
      window.addEventListener("blur", this.onWindowBlur);
      document.addEventListener("visibilitychange", this.onVisibilityChange);
    },

    onWindowFocus: () => {
      isWindowFocused = true;
      window.ChatRoomsPage?.updatePollingModeBadge();
      window.ChatRoomsPage?.restartPollingSoon();
    },

    onWindowBlur: () => {
      isWindowFocused = false;
      window.ChatRoomsPage?.updatePollingModeBadge();
      window.ChatRoomsPage?.restartPollingSoon();
    },

    onVisibilityChange: () => {
      window.ChatRoomsPage?.updatePollingModeBadge();
      window.ChatRoomsPage?.restartPollingSoon();
    },

    getPollingIntervalMs() {
      const cfg = loadPollingConfig();
      if (!isWindowFocused || document.hidden) {
        return cfg.idleMs;
      }
      return cfg.activeMs;
    },

    updatePollingModeBadge() {
      const badge = document.getElementById("polling-mode-badge");
      if (!badge) return;
      const cfg = loadPollingConfig();
      // Seconds above 1000 ms ("5 sec", "1.5 sec"), milliseconds below ("500 ms").
      const interval = (ms) => {
        const value = Math.max(0, Number(ms) || 0);
        if (value >= 1000) {
          const seconds = value / 1000;
          const text = Number.isInteger(seconds) ? String(seconds) : seconds.toFixed(1);
          return `${text} sec`;
        }
        return `${Math.round(value)} ms`;
      };

      if (!isWindowFocused || document.hidden) {
        badge.className = "badge badge-warning";
        badge.textContent = `POLL ${interval(cfg.idleMs)}`;
        badge.title = `Tab in background: polling every ${cfg.idleMs} ms`;
        badge.setAttribute(
          "aria-label",
          `Polling every ${cfg.idleMs} milliseconds while the tab is in background`,
        );
        return;
      }

      badge.className = "badge badge-info";
      badge.textContent = `POLL ${interval(cfg.activeMs)}`;
      badge.title = `Tab focused: polling every ${cfg.activeMs} ms`;
      badge.setAttribute("aria-label", `Polling every ${cfg.activeMs} milliseconds`);
    },

    restartPollingSoon() {
      this.startPolling(400);
    },

    startPolling(delayMs = 0) {
      this.stopPolling();
      this.updatePollingModeBadge();
      refreshTimer = setTimeout(async () => {
        try {
          if (!selectedSessionId) return;
          await this.loadChatList(false);
          if (selectedJid) {
            await this.refreshCurrentConversation(false);
          }
        } catch (error) {
          // A disconnected socket or a failed request must not stop the loop:
          // without this the page silently stopped updating until a reload.
          console.warn("[chatrooms] polling round failed:", error);
        } finally {
          if (selectedSessionId) this.startPolling();
        }
      }, delayMs || this.getPollingIntervalMs());
    },

    stopPolling() {
      if (refreshTimer) {
        clearTimeout(refreshTimer);
        refreshTimer = null;
      }
    },

    startPresenceStream() {
      this.stopPresenceStream();
      if (!selectedSessionId) return;
      // Cookie-authenticated stream; only presence and receipts for this session.
      eventSource = new EventSource(
        `/dashboard/api/sessions/${encodeURIComponent(selectedSessionId)}/chat-events`,
      );

      eventSource.addEventListener("baileys-event", (e) => {
        try {
          const ev = JSON.parse(e.data);
          if (ev?.event === "presence.update") {
            this.handlePresenceEvent(ev);
          } else if (ev?.event === "message-receipt.update") {
            this.handleReceiptUpdate(ev);
          }
        } catch {
          // Ignore malformed event payload.
        }
      });

      eventSource.onerror = () => {
        // Keep silent for dashboard lightweight mode.
      };
    },

    stopPresenceStream() {
      if (eventSource) {
        eventSource.close();
        eventSource = null;
      }
      typingTimers.forEach((timer) => {
        clearTimeout(timer);
      });
      typingTimers.clear();
    },

    handlePresenceEvent(ev) {
      if (!selectedJid || ev?.sessionId !== selectedSessionId) return;
      if (ev?.event !== "presence.update") return;

      const data = ev?.data || {};
      const presences = data.presences || {};
      const isGroupMode = selectedMode === "groups";

      let typingLabel = "";
      Object.entries(presences).forEach(([participantJid, p]) => {
        const presence = p?.lastKnownPresence || p?.presence;
        if (!["composing", "recording"].includes(presence)) return;

        if (normalizeJid(participantJid) === normalizeJid(activeSelfJid)) return;

        if (!isGroupMode) {
          if (normalizeJid(participantJid) === normalizeJid(selectedJid)) {
            typingLabel = "Typing...";
          }
          return;
        }

        typingLabel = `${jidPhoneOnly(participantJid)} is typing...`;
      });

      if (!typingLabel) return;

      const indicator = document.getElementById("chatroom-typing-indicator");
      if (!indicator) return;

      indicator.textContent = typingLabel;
      indicator.classList.remove("is-hidden");

      const key = `${selectedSessionId}:${selectedJid}`;
      if (typingTimers.has(key)) clearTimeout(typingTimers.get(key));
      typingTimers.set(
        key,
        setTimeout(() => {
          const current = document.getElementById("chatroom-typing-indicator");
          if (current) current.classList.add("is-hidden");
        }, 3500),
      );
    },

    handleReceiptUpdate(ev) {
      if (!selectedJid || ev?.sessionId !== selectedSessionId) return;
      if (ev?.event !== "message-receipt.update") return;

      const data = ev?.data || {};
      const receipts = data.receipts || {};

      // receipts[jid] = { keys: [{ remoteJid, id, fromMe }], receipt: { type, timestamp } }
      // Example: 62XXXXX@s.whatsapp.net = { keys: [...], receipt: { type: "read|delivered|watched", ... } }
      Object.entries(receipts).forEach(([jid, receiptData]) => {
        if (normalizeJid(jid) !== normalizeJid(selectedJid)) return;

        const receipt = receiptData?.receipt || {};
        const receiptType = receipt?.type; // "read", "delivered", "watched", etc
        const keys = receiptData?.keys || [];

        keys.forEach((msgKey) => {
          if (!msgKey?.id) return;
          // Update bubble status based on receipt type
          this.updateMessageBubbleStatus(msgKey.id, receiptType);
        });
      });
    },

    updateMessageBubbleStatus(messageId, receiptType) {
      if (!receiptType) return;
      if (!messageId) return;

      // Update bubble status in DOM if visible
      const bubbles = document.querySelectorAll(".msg-bubble-wrap.from-me");
      bubbles.forEach((bubble) => {
        const msgKey = bubble.dataset.messageKey;
        if (!msgKey) return; // Only update tracked messages
        if (msgKey !== messageId) return;

        const msgBubble = bubble.querySelector(".msg-bubble");
        const timeEl = bubble.querySelector(".msg-time");
        if (!msgBubble || !timeEl) return;

        // Update in tracking map
        if (sentMessageStatus.has(msgKey)) {
          const current = sentMessageStatus.get(msgKey);
          sentMessageStatus.set(msgKey, {
            ...current,
            status: receiptType,
          });
        }

        // Update in DOM
        const timestamp = timeEl.textContent.match(/^[^•]+/)?.[0] || "Now";

        if (receiptType === "read") {
          msgBubble.classList.add("msg-bubble-read");
          timeEl.textContent = `${timestamp} • Read`;
        } else if (receiptType === "delivered" || receiptType === "watched") {
          timeEl.textContent = `${timestamp} • ${receiptType.charAt(0).toUpperCase() + receiptType.slice(1)}`;
        }
      });
    },

    async getSessions() {
      const result = await API.get("/sessions");
      if (!result.success) return [];
      return (result.data || []).filter((s) => s.connected);
    },

    async loadGroupInventory(force = false) {
      const now = Date.now();
      if (
        !force &&
        groupInventoryCache.sessionId === selectedSessionId &&
        now - groupInventoryCache.at < GROUP_INVENTORY_TTL_MS
      ) {
        return groupInventoryCache.groups;
      }

      const result = await API.get(`/groups/${encodeURIComponent(selectedSessionId)}/list`);
      const groups = result.success ? result.data || [] : [];
      groupInventoryCache = { sessionId: selectedSessionId, at: now, groups };
      return groups;
    },

    async loadChatList(showToastOnError = true, forceGroupInventory = false) {
      if (!selectedSessionId) return;
      const sessionId = selectedSessionId;
      const mode = selectedMode;
      const request = ++listRequest;
      const isCurrent = () => sessionId === selectedSessionId && mode === selectedMode && request === listRequest;
      // Refresh takeover state with the list so row markers and the header
      // button agree without a second round trip per row.
      void this.refreshTakeoverState(selectedJid || "");
      const searchInput = document.getElementById("chatrooms-search");
      const query = (searchInput?.value || "").trim().toLowerCase();
      const isGroupMode = selectedMode === "groups";

      const result = await API.get(
        `/sessions/${encodeURIComponent(sessionId)}/chats?isGroup=${isGroupMode}`,
      );
      if (!isCurrent()) return;
      if (!result.success) {
        if (showToastOnError) Toast.error(result.message || "Failed to load chats");
        return;
      }

      const localChats = (result.data || [])
        .filter((chat) => (isGroupMode ? isGroupJid(chat.id) : isOneToOneJid(chat.id)))
        .filter((chat) => normalizeJid(chat.id) !== normalizeJid(activeSelfJid))
        .filter((chat) => !activeSelfLid || normalizeJid(chat.id) !== normalizeJid(activeSelfLid))
        .filter((chat) => normalizeJid(chat.id) !== "status@broadcast");

      let chats = localChats;
      if (isGroupMode) {
        // Local chats are shown first; the WhatsApp inventory adds groups that
        // have no message history/room yet. Fetched once per session/tab, not
        // on every poll.
        const inventory = await this.loadGroupInventory(forceGroupInventory);
        if (!isCurrent()) return;
        const merged = new Map(localChats.map((chat) => [normalizeJid(chat.id), chat]));
        for (const group of inventory) {
          const id = String(group.id || group.jid || "");
          if (!isGroupJid(id)) continue;
          const key = normalizeJid(id);
          if (merged.has(key)) continue;
          merged.set(key, {
            id,
            subject: group.subject || group.name || "",
            name: group.subject || group.name || "",
            participants: group.participants || [],
            size: group.size,
            conversationTimestamp: 0,
            inventoryOnly: true,
          });
        }
        chats = [...merged.values()];
      }

      roomState = result.roomState || {};
      const loadedJids = new Set(chats.map((chat) => normalizeJid(chat.id)));
      for (const [jid, state] of Object.entries(roomState)) {
        if (state.handover && !loadedJids.has(jid)) chats.push({ id: jid, conversationTimestamp: 0 });
      }
      const timestamp = (chat) => Number(chat.conversationTimestamp || 0);
      const rank = (chat) => {
        const room = roomState[normalizeJid(chat.id)];
        if (needsStaff(room?.handover)) return 0;
        return room?.pinned ? 1 : 2;
      };
      chatCache = chats.sort((a, b) => {
        const priority = rank(a) - rank(b);
        if (priority) return priority;
        const at = timestamp(a);
        const bt = timestamp(b);
        if (at === 0 && bt === 0) {
          return normalizeContactName(a).localeCompare(normalizeContactName(b));
        }
        if (at === 0) return 1;
        if (bt === 0) return -1;
        return bt - at;
      });

      if (selectedJid) {
        chatCache = chatCache.map((chat) =>
          chat.id === selectedJid ? { ...chat, unreadCount: 0 } : chat,
        );
      }

      await this.renderChatListFromCache(query);
    },

    async renderChatListFromCache(query = "") {
      const sidebar = document.getElementById("chatrooms-sidebar");
      if (!sidebar) return;

      const filtered = chatCache.filter((chat) => {
        if (!query) return true;
        const haystack = `${normalizeContactName(chat)} ${chat.id || ""}`.toLowerCase();
        return haystack.includes(query);
      });

      if (!filtered.length) {
        UI.setHtml(
          sidebar,
          query
            ? '<div class="chatrooms-empty">No chat matched your search.</div>'
            : selectedMode === "groups"
              ? '<div class="chatrooms-empty">No groups found for this session.</div>'
              : '<div class="chatrooms-empty">No 1-on-1 chat found in store yet.</div>',
        );
        if (!selectedJid || !compactChat.matches) {
          UI.setHtml(
            document.getElementById("chatrooms-main"),
            '<div class="chatrooms-empty">Send or receive at least one message to populate rooms.</div>',
          );
        }
        return;
      }

      UI.setHtml(
        sidebar,
        filtered
          .map((chat) => {
            const jid = chat.id;
            const room = normalizeJid(jid);
            const state = roomState[room];
            const handover = state?.handover;
            const label = handoverLabel(handover);
            const attention = needsStaff(handover);
            const overdue = Boolean(handover?.overdueAt && handover.overdueAt <= Date.now());
            const isNew = attention && seenHandovers.get(room) !== handover.requestedAt;
            if (isNew) {
              if (seenHandovers.size >= 1000) seenHandovers.delete(seenHandovers.keys().next().value);
              seenHandovers.set(room, handover.requestedAt);
            }
            const rawName = normalizeContactName(chat);
            const name = escapeHtml(rawName);
            const unread = Number(chat.unreadCount || 0);
            const time = formatMessageTime(chat.conversationTimestamp);
            const active = jid === selectedJid ? "active" : "";
            const subtitle = chat.inventoryOnly
              ? "Group · No local messages yet"
              : chat.lastMessageRecvTimestamp
                ? `Last activity: ${formatMessageTime(chat.lastMessageRecvTimestamp)}`
                : "Open room to load messages";
            return `
            <div class="chatroom-row">
              <button class="chatroom-item ${active}${attention ? " needs-staff" : ""}${isNew ? " new-handover" : ""}" data-jid="${escapeHtml(jid)}">
                ${Avatar.markup({ sessionId: selectedSessionId, jid, name: rawName })}
                <div class="chatroom-item-body">
                  <div class="chatroom-item-header">
                    <span class="chatroom-name">${name}</span>
                    <span class="chatroom-time">${time}</span>
                  </div>
                  <div class="chatroom-item-sub">${escapeHtml(subtitle)}</div>
                  ${label || state?.pinned ? `<div class="chatroom-flags">
                    ${label ? `<span class="badge ${attention ? "chatroom-handover-badge" : "badge-info"}">${label}</span>` : ""}
                    ${overdue ? '<span class="badge chatroom-handover-badge">Overdue</span>' : ""}
                    ${state?.pinned ? '<span class="badge badge-info">Pinned</span>' : ""}
                  </div>` : ""}
                </div>
                ${unread > 0 ? `<span class="chatroom-unread">${unread}</span>` : ""}
              </button>
              <button class="chatroom-kebab chat-menu-trigger" type="button" data-jid="${escapeHtml(jid)}" aria-label="Actions for ${name}" title="Chat actions">⋯</button>
            </div>`;
          })
          .join(""),
      );

      Avatar.hydrate(sidebar);
      this.markTakeoverRows();
      this.paintTakeover(selectedJid);

      sidebar.querySelectorAll(".chatroom-kebab").forEach((btn) => {
        btn.addEventListener("click", (event) => {
          event.stopPropagation();
          openChatMenu(btn, btn.dataset.jid);
        });
      });

      sidebar.querySelectorAll(".chatroom-item").forEach((btn) => {
        btn.addEventListener("click", async () => {
          selectedJid = btn.dataset.jid;
          sidebar.querySelectorAll(".chatroom-item").forEach((b) => {
            b.classList.remove("active");
          });
          btn.classList.add("active");
          await this.loadConversation(selectedJid, true, true);
        });
      });

      // A phone opens the inbox first. List refreshes must not select or mark
      // another room read behind the user's back.
      if (compactChat.matches) return;
      if (!selectedJid || !filtered.some((chat) => chat.id === selectedJid)) {
        selectedJid = filtered[0].id;
        await this.loadConversation(selectedJid);
        const first = sidebar.querySelector(`[data-jid="${selectedJid}"]`);
        first?.classList.add("active");
      }
    },

    async markRoomAsRead(jid, showToastOnError = true, force = false) {
      if (!selectedSessionId || !jid) return;
      const key = `${selectedSessionId}:${jid}`;
      const now = Date.now();
      const last = lastReadSyncAt.get(key) || 0;
      if (!force && now - last < READ_SYNC_COOLDOWN_MS) {
        return;
      }

      const result = await API.post(
        `/sessions/${encodeURIComponent(selectedSessionId)}/chats/${encodeURIComponent(jid)}/read?limit=160`,
        {},
      );
      if (!result.success && showToastOnError) {
        Toast.error(result.message || "Failed to mark as read");
        this.setReadSyncStatus("Read sync failed", "error");
        return;
      }

      lastReadSyncAt.set(key, now);

      // Optimistic unread reset in dashboard list, because store chat unreadCount may update asynchronously.
      let changed = false;
      chatCache = chatCache.map((chat) => {
        if (chat.id !== jid) return chat;
        if (Number(chat.unreadCount || 0) === 0) return chat;
        changed = true;
        return { ...chat, unreadCount: 0 };
      });

      if (changed) {
        const searchInput = document.getElementById("chatrooms-search");
        const query = (searchInput?.value || "").trim().toLowerCase();
        await this.renderChatListFromCache(query);
      }

      this.setReadSyncStatus("Read synced", "success");
      setTimeout(() => {
        this.setReadSyncStatus();
      }, 1500);
    },

    appendOutgoingMessage(text) {
      const messagesEl = document.getElementById("chatroom-messages");
      if (!messagesEl) return null;
      pendingBubbleSeq += 1;
      const pendingId = `pending-${Date.now()}-${pendingBubbleSeq}`;
      const currentTimeTs = Math.floor(Date.now() / 1000);

      // Track this message by its text content and timestamp for status tracking
      const msgKey = `${selectedJid}:${text}:${currentTimeTs}`;
      sentMessageStatus.set(msgKey, {
        status: "sending",
        timestamp: currentTimeTs,
      });

      const bubble = document.createElement("div");
      bubble.className = "msg-bubble-wrap from-me";
      bubble.dataset.pendingId = pendingId;
      bubble.dataset.messageKey = msgKey;
      UI.setHtml(
        bubble,
        `
        <div class="msg-bubble from-me msg-bubble-pending">
          <div class="msg-text">${renderTextWithMarkdown(text)}</div>
          <div class="msg-time">${formatMessageTime(currentTimeTs)} • Sending...</div>
        </div>`,
      );

      const emptyState = messagesEl.querySelector(".chatrooms-empty");
      if (emptyState) emptyState.remove();
      messagesEl.appendChild(bubble);
      messagesEl.scrollTop = messagesEl.scrollHeight;

      return pendingId;
    },

    markPendingBubbleSent(pendingId, serverTimestamp) {
      if (!pendingId) return;
      const wrap = document.querySelector(`[data-pending-id="${pendingId}"]`);
      if (!wrap) return;
      const bubble = wrap.querySelector(".msg-bubble");
      const time = wrap.querySelector(".msg-time");
      const ts = normalizeTimestampSeconds(serverTimestamp) || Math.floor(Date.now() / 1000);
      bubble?.classList.remove("msg-bubble-pending");
      time.textContent = `${formatMessageTime(ts)} • Sent`;

      // Update tracking status to "sent"
      const msgKey = wrap.dataset.messageKey;
      if (msgKey && sentMessageStatus.has(msgKey)) {
        const status = sentMessageStatus.get(msgKey);
        sentMessageStatus.set(msgKey, {
          ...status,
          status: "sent",
          timestamp: ts,
        });
      }
    },

    removePendingBubble(pendingId) {
      if (!pendingId) return;
      const wrap = document.querySelector(`[data-pending-id="${pendingId}"]`);
      wrap?.remove();
    },

    appendFailedOutgoingMessage(jid, text) {
      const messagesEl = document.getElementById("chatroom-messages");
      if (!messagesEl) return;

      const bubble = document.createElement("div");
      bubble.className = "msg-bubble-wrap from-me";
      UI.setHtml(
        bubble,
        `
        <div class="msg-bubble from-me msg-bubble-failed">
          <div class="msg-text">${renderTextWithMarkdown(text)}</div>
          <div class="msg-failed-actions">
            <span class="text-xs text-danger">Failed to send</span>
            <button class="btn btn-outline btn-sm" type="button">Retry</button>
          </div>
        </div>`,
      );

      const retryBtn = bubble.querySelector("button");
      retryBtn?.addEventListener("click", () => {
        const input = document.getElementById("chatroom-text");
        if (!input) return;
        input.value = text;
        draftByJid.set(jid, text);
        input.focus();
        bubble.remove();
      });

      messagesEl.appendChild(bubble);
      messagesEl.scrollTop = messagesEl.scrollHeight;
    },

    showCreateGroupModal() {
      if (!can("manageGroups")) {
        Toast.warning("Your role cannot create groups");
        return;
      }
      if (!selectedSessionId) {
        Toast.warning("Select a session first");
        return;
      }

      Modal.show(
        "Create Group",
        `
        <form id="chatrooms-create-group-form">
          <div class="form-group">
            <label>Group Name</label>
            <input type="text" id="chatrooms-group-name" required autocomplete="off" />
          </div>
          <div class="form-group">
            <label>Participants (Comma-Separated Phones)</label>
            <input type="text" id="chatrooms-group-participants" placeholder="6281234567890,6281234567891" required autocomplete="off" />
          </div>
          <button type="submit" class="btn btn-primary btn-full">Create</button>
        </form>`,
      );

      document
        .getElementById("chatrooms-create-group-form")
        .addEventListener("submit", async (event) => {
          event.preventDefault();
          const groupName = document.getElementById("chatrooms-group-name").value.trim();
          const participants = document
            .getElementById("chatrooms-group-participants")
            .value.split(",")
            .map((participant) => participant.trim())
            .filter(Boolean);
          if (!groupName || participants.length === 0) {
            Toast.warning("Group name and at least one participant are required");
            return;
          }

          const result = await API.post(`/groups/${encodeURIComponent(selectedSessionId)}/create`, {
            groupName,
            participants,
          });
          if (!result.success) {
            Toast.error(result.message || "Failed to create group");
            return;
          }

          groupInventoryCache.at = 0;
          Modal.hide();
          Toast.success("Group created");
          await this.loadChatList(true, true);
        });
    },

    /** Read-only view of what the assistant remembers for this chat. */
    async showMemory(jid) {
      Modal.show(
        "Assistant Memory",
        '<div id="memory-modal-body" class="text-sm text-muted">Loading memory...</div>',
      );
      const body = document.getElementById("memory-modal-body");
      if (!body) return;

      const result = await API.get(
        `/sessions/${encodeURIComponent(selectedSessionId)}/chats/${encodeURIComponent(jid)}/memory`,
      );
      if (!result.success) {
        UI.setHtml(
          body,
          `<div class="text-sm text-danger">${escapeHtml(result.message || "Failed to load memory")}</div>`,
        );
        return;
      }

      const scopes = result.data?.scopes || [];
      const populated = scopes.filter((entry) => entry.summary || entry.facts.length > 0);
      if (!populated.length) {
        UI.setHtml(body, '<div class="text-sm text-muted">Nothing stored yet for this chat.</div>');
        return;
      }

      UI.setHtml(
        body,
        `${populated
          .map((entry) => {
            const who =
              entry.scope.kind === "dm"
                ? "Direct chat"
                : entry.scope.kind === "group-digest"
                  ? "Group digest"
                  : `Member ${jidPhoneOnly(String(entry.scope.participantId || ""))}`;
            const facts = entry.facts.length
              ? `<ul class="memory-facts">${entry.facts
                  .map(
                    (fact) =>
                      `<li><span class="memory-key">${escapeHtml(fact.key)}</span> ${escapeHtml(fact.value)}</li>`,
                  )
                  .join("")}</ul>`
              : '<div class="text-muted text-xs">No facts stored.</div>';
            const pinned = entry.pinned.length
              ? `<div class="memory-pinned">Pinned: ${entry.pinned.map((p) => escapeHtml(p)).join(" · ")}</div>`
              : "";
            return `<div class="memory-block">
              <div class="memory-block-head">
                <strong>${escapeHtml(who)}</strong>
                <span class="text-muted text-xs">${entry.messages} messages · ${entry.summarizedMessages} summarised</span>
              </div>
              ${
                entry.summary
                  ? `<div class="memory-summary">${escapeHtml(entry.summary)}</div>`
                  : '<div class="text-muted text-xs">No summary yet.</div>'
              }
              ${facts}
              ${pinned}
            </div>`;
          })
          .join("")}
        <div class="memory-modal-footer">
          <button type="button" class="btn btn-outline btn-sm" id="memory-modal-export">Export Memory</button>
        </div>`,
      );

      document.getElementById("memory-modal-export")?.addEventListener("click", async () => {
        await downloadFile(
          `/dashboard/api/sessions/${encodeURIComponent(selectedSessionId)}/chats/${encodeURIComponent(jid)}/memory/export`,
          `memory-${selectedSessionId}.json`,
        );
      });
    },

    /**
     * Start a conversation with a number or group JID. Lives in a modal so the
     * chat room keeps the full height; the room already has its own composer.
     */
    openNewMessageModal() {
      Modal.show(
        "New Message",
        `
        <form id="compose-form" class="compose-form">
          <div class="form-group">
            <label for="compose-receiver">Receiver</label>
            <input type="text" id="compose-receiver" placeholder="62... or group JID" autocomplete="off" required />
          </div>
          <div class="form-group">
            <label for="compose-text">Message</label>
            <textarea id="compose-text" rows="4" maxlength="2000" placeholder="Message text" required></textarea>
          </div>
          <p class="text-xs text-muted">Use a WhatsApp number for personal chat, or a Group JID when Groups mode is selected.</p>
          ${
            String(currentDashboardUser()?.role || "") === "assistant"
              ? '<p class="text-xs text-muted">Your role can reply to conversations that already have an incoming message, and cannot send to groups or start a new conversation.</p>'
              : ""
          }
          <div class="flex gap-1 u-end">
            <button class="btn btn-outline" type="button" id="compose-cancel">Cancel</button>
            <button class="btn btn-primary" type="submit">Send</button>
          </div>
        </form>`,
      );

      const receiverInput = document.getElementById("compose-receiver");
      const textInput = document.getElementById("compose-text");
      receiverInput?.focus();

      document.getElementById("compose-cancel")?.addEventListener("click", () => Modal.hide());

      document.getElementById("compose-form")?.addEventListener("submit", async (event) => {
        event.preventDefault();
        const receiver = String(receiverInput.value || "").trim();
        const text = String(textInput.value || "").trim();
        if (!receiver || !text) return;
        if (!selectedSessionId) {
          Toast.error("Connect a session first, then send.");
          return;
        }

        // A group JID is unambiguous; otherwise fall back to the selected mode.
        const isGroup = receiver.endsWith("@g.us") || selectedMode === "groups";
        const sendResult = await API.post(
          `/sessions/${encodeURIComponent(selectedSessionId)}/chats/send-text`,
          { receiver, text, isGroup },
        );

        if (!sendResult.success) {
          Toast.error(sendResult.message || "Failed to send message");
          return;
        }

        Modal.hide();
        Toast.success("Message sent");
        await this.loadChatList(false);
      });
    },

    /**
     * Fill the about text of the members that are rendered. Three at a time,
     * cached for ten minutes, because each one is an extra IQ to the socket.
     */
    async hydrateMemberStatuses(container) {
      const queue = [...container.querySelectorAll("[data-member-status]")];
      if (!queue.length) return;

      const worker = async () => {
        while (queue.length) {
          const cell = queue.shift();
          const jid = cell?.dataset.memberStatus;
          if (!jid || !container.isConnected) continue;
          const text = await this.fetchMemberStatus(jid);
          if (!container.isConnected || !text) continue;
          cell.textContent = text;
        }
      };

      await Promise.all([worker(), worker(), worker()]);
    },

    async fetchMemberStatus(jid) {
      const key = `${selectedSessionId}:${jid}`;
      const cached = memberStatusCache.get(key);
      if (cached && Date.now() - cached.at < 10 * 60 * 1000) return cached.text;

      try {
        const result = await API.get(
          `/sessions/${encodeURIComponent(selectedSessionId)}/contacts/${encodeURIComponent(jid)}/status`,
        );
        const raw = result?.data?.status;
        const text = typeof raw === "string" ? raw.trim() : "";
        memberStatusCache.set(key, { text, at: Date.now() });
        return text;
      } catch {
        memberStatusCache.set(key, { text: "", at: Date.now() });
        return "";
      }
    },

    async fetchTakeovers() {
      const result = await API.get(`/sessions/${encodeURIComponent(selectedSessionId)}/takeovers`);
      return result?.data?.takeovers || {};
    },

    /** Paint the header button and the list marker from the stored state. */
    async refreshTakeoverState(jid) {
      const sessionId = selectedSessionId;
      try {
        const takeovers = await this.fetchTakeovers();
        if (sessionId !== selectedSessionId || (jid && jid !== selectedJid)) return;
        takeoverMap = takeovers;
      } catch {
        return;
      }

      takeoverJid = jid;
      this.paintTakeover(jid);
      this.markTakeoverRows();
    },

    /** "23h 58m" / "58m 12s" / "42s" — compact, no rounding up. */
    formatTakeoverRemaining(until) {
      const ms = Math.max(0, until - Date.now());
      const hours = Math.floor(ms / 3_600_000);
      const minutes = Math.floor((ms % 3_600_000) / 60_000);
      if (hours > 0) return `${hours}h ${minutes}m`;
      const seconds = Math.floor((ms % 60_000) / 1000);
      return minutes > 0 ? `${minutes}m ${seconds}s` : `${seconds}s`;
    },

    paintTakeover(jid) {
      const until = Number(takeoverMap[jid] || 0);
      const active = until > Date.now();
      const btn = document.getElementById("chatroom-takeover");
      const chip = document.getElementById("chatroom-takeover-chip");

      const handover = roomState[normalizeJid(jid)]?.handover;
      if (handover) {
        const needsClaim = handover.status === "needs_human";
        if (btn) {
          btn.textContent = needsClaim ? "Take Over" : "Resolve & Resume AI";
          btn.classList.toggle("btn-takeover", needsClaim);
          btn.classList.toggle("btn-outline-takeover", !needsClaim);
          btn.classList.toggle("is-active", !needsClaim);
          btn.title = needsClaim ? "Start handling this handover" : "Close the handover and resume AI on the next new message";
        }
        if (chip) {
          const overdue = handover.overdueAt && handover.overdueAt <= Date.now();
          chip.textContent = `${handoverLabel(handover)}${overdue ? " · Overdue" : ""}`;
          chip.title = handover.autoResumeAt
            ? `Auto-resume no earlier than ${new Date(handover.autoResumeAt).toLocaleString()}`
            : "AI remains paused until staff resolve this handover";
          chip.classList.remove("is-hidden");
        }
        this.syncTakeoverTicker(false);
        return;
      }

      if (btn) {
        btn.textContent = active ? "Release" : "Take Over";
        // Warning in both states: taking the chat away from the AI is the
        // action that should catch the eye, and while held it stays amber so
        // the state is still obvious next to the countdown.
        btn.classList.toggle("btn-takeover", !active);
        btn.classList.toggle("btn-outline-takeover", active);
        btn.classList.toggle("is-active", active);
        btn.title = active
          ? `Human takeover until ${new Date(until).toLocaleString()}`
          : "Take this chat from the AI";
      }

      if (chip) {
        if (active) {
          chip.textContent = `Human takeover · ${this.formatTakeoverRemaining(until)}`;
          chip.title = `Until ${new Date(until).toLocaleString()}`;
          chip.classList.remove("is-hidden");
        } else {
          chip.textContent = "";
          chip.classList.add("is-hidden");
        }
      }

      this.syncTakeoverTicker(active);
    },

    /** One ticker for the open conversation; it stops itself when the claim ends. */
    syncTakeoverTicker(active) {
      if (!active) {
        if (takeoverTicker) {
          clearInterval(takeoverTicker);
          takeoverTicker = null;
        }
        return;
      }
      if (takeoverTicker) return;
      takeoverTicker = setInterval(() => {
        const until = Number(takeoverMap[takeoverJid] || 0);
        if (until <= Date.now()) {
          delete takeoverMap[takeoverJid];
          this.paintTakeover(takeoverJid);
          this.markTakeoverRows();
          return;
        }
        this.paintTakeover(takeoverJid);
      }, 10_000);
    },

    markTakeoverRows() {
      const now = Date.now();
      document.querySelectorAll(".chatroom-item").forEach((item) => {
        const until = Number(takeoverMap[item.dataset.jid || ""] || 0);
        item.classList.toggle("has-takeover", until > now);
      });
    },

    async toggleTakeover(jid) {
      const handover = roomState[normalizeJid(jid)]?.handover;
      if (handover) {
        await this.updateHandover(jid, handover, handover.status !== "needs_human");
        return;
      }
      const btn = document.getElementById("chatroom-takeover");
      const active = Number(takeoverMap[jid] || 0) > Date.now();
      if (btn) btn.disabled = true;
      try {
        if (active) {
          await API.del(
            `/sessions/${encodeURIComponent(selectedSessionId)}/chats/${encodeURIComponent(jid)}/takeover`,
          );
          Toast.success("AI is answering this chat again");
        } else {
          await API.post(
            `/sessions/${encodeURIComponent(selectedSessionId)}/chats/${encodeURIComponent(jid)}/takeover`,
            { hours: 24 },
          );
          Toast.success("You own this chat for 24 hours");
        }
        await this.refreshTakeoverState(jid);
      } catch (error) {
        Toast.error(String(error?.message || "Failed to update takeover"));
      } finally {
        if (btn) btn.disabled = false;
      }
    },

    async updateHandover(jid, handover, resolve) {
      const sessionId = selectedSessionId;
      const btn = document.getElementById("chatroom-takeover");
      if (btn) btn.disabled = true;
      try {
        const path = `/sessions/${encodeURIComponent(sessionId)}/chats/${encodeURIComponent(jid)}`;
        const result = await API.post(`${path}/handover/${resolve ? "resolve" : "claim"}`, {
          requestedAt: handover.requestedAt,
        });
        if (!result.success) Toast.error(result.message || "Could not update handover");
        else Toast.success(resolve ? "AI will follow routing rules on the next new message" : "Handover marked as Human Handling");
        if (sessionId === selectedSessionId) await this.loadChatList(false);
      } catch (error) {
        Toast.error(error?.message || "Could not update handover");
      } finally {
        if (btn) btn.disabled = false;
      }
    },

    /** About text ("Available", "At work"). Groups have none. */
    async loadContactStatus(jid) {
      const el = document.getElementById("chatroom-about");
      if (!el) return;
      try {
        const result = await API.get(
          `/sessions/${encodeURIComponent(selectedSessionId)}/contacts/${encodeURIComponent(jid)}/status`,
        );
        const raw = result?.data?.status;
        // Never stringify an object: that is how "[object Object]" reaches the UI.
        const status = typeof raw === "string" ? raw.trim() : "";
        if (!status) return;
        // The chat may have changed while the request was in flight.
        if (selectedJid !== jid) return;
        el.textContent = status;
        el.classList.remove("is-hidden");
      } catch {
        /* a contact without a public status is normal */
      }
    },

    async showGroupMembers(jid) {
      Modal.show(
        "Group Members",
        '<div id="group-members-modal-body" class="text-sm text-muted">Loading members...</div>',
      );

      const result = await API.get(
        `/sessions/${encodeURIComponent(selectedSessionId)}/groups/${encodeURIComponent(jid)}/members`,
      );
      const body = document.getElementById("group-members-modal-body");
      if (!body) return;

      if (!result.success) {
        UI.setHtml(
          body,
          `<div class="text-sm text-danger">${escapeHtml(result.message || "Failed to load members")}</div>`,
        );
        return;
      }

      const members = result.data?.participants || [];
      if (!members.length) {
        UI.setHtml(body, '<div class="text-sm text-muted">No members metadata available.</div>');
        return;
      }

      // Kick needs both: this account is a group admin, and the dashboard role is
      // allowed to manage groups (assistant is not).
      const canKick = Boolean(result.data?.selfAdmin) && can("manageGroups");

      UI.setHtml(
        body,
        `
        <div class="group-members-count">Members: ${members.length}${result.data?.selfAdmin ? ` · You are ${escapeHtml(String(result.data.selfAdmin))}` : ""}</div>
        <div class="group-members-list">
          ${members
            .map((m) => {
              const memberJid = String(m.id || "");
              const displayName = String(m.name || "").trim();
              const phoneLabel = String(m.phone || "").trim() || jidPhoneOnly(memberJid);
              const primaryText = displayName || phoneLabel || "Unknown contact";
              const secondary = displayName ? phoneLabel : "";
              const isMe = m.isSelf === true;
              const role = m.admin ? String(m.admin) : "";
              return `<div class="group-member-row">
                ${Avatar.markup({ sessionId: selectedSessionId, jid: memberJid, name: displayName, size: "sm" })}
                <div class="group-member-info">
                  <div class="group-member-line">
                    <button type="button" class="group-member-link" data-member-jid="${escapeHtml(memberJid)}" title="Open this contact">${escapeHtml(primaryText)}</button>
                    ${isMe ? '<span class="group-member-role">you</span>' : ""}
                    ${role ? `<span class="badge ${role === "superadmin" ? "badge-success" : "badge-info"}">${escapeHtml(role)}</span>` : ""}
                  </div>
                  <div class="group-member-meta">
                    ${secondary ? `<span class="group-member-phone">${escapeHtml(secondary)}</span>` : ""}
                    <span class="group-member-status" data-member-status="${escapeHtml(memberJid)}"></span>
                  </div>
                </div>
                ${
                  canKick && !isMe
                    ? `<button type="button" class="btn btn-outline-danger btn-sm" data-kick-jid="${escapeHtml(memberJid)}">Kick</button>`
                    : ""
                }
              </div>`;
            })
            .join("")}
        </div>`,
      );

      Avatar.hydrate(body);
      void this.hydrateMemberStatuses(body);

      body.querySelectorAll(".group-member-link").forEach((button) => {
        button.addEventListener("click", () => {
          const memberJid = button.getAttribute("data-member-jid");
          if (!memberJid) return;
          Modal.hide();
          void this.openPrivateChat(memberJid);
        });
      });

      body.querySelectorAll("[data-kick-jid]").forEach((button) => {
        button.addEventListener("click", async () => {
          const memberJid = button.getAttribute("data-kick-jid") || "";
          if (!memberJid) return;
          const shownName =
            button.closest(".group-member-row")?.querySelector(".group-member-link")?.textContent ||
            jidPhoneOnly(memberJid);
          const confirmed = await window.Modal.confirm(
            "Remove Member",
            `Remove <strong>${escapeHtml(shownName)}</strong> from this group?`,
            { confirmText: "Remove", cancelText: "Cancel", variant: "danger" },
          );
          if (!confirmed) return;

          const kicked = await API.post(
            `/sessions/${encodeURIComponent(selectedSessionId)}/groups/${encodeURIComponent(jid)}/kick`,
            { participant: memberJid },
          );
          if (!kicked.success) {
            Toast.error(kicked.message || "Failed to remove member");
            return;
          }
          Toast.success("Member removed");
          await this.showGroupMembers(jid);
        });
      });
    },

    backToChatList() {
      const jid = selectedJid;
      closeChatMenu();
      stopAudio();
      void this.pauseOutgoingTypingPresence();
      selectedJid = "";
      document.querySelector(".chatrooms-page")?.classList.remove("is-conversation-open");
      const main = document.getElementById("chatrooms-main");
      if (main) {
        UI.setHtml(main, '<div class="chatrooms-empty">Select a chat to view messages.</div>');
      }
      const activeRow = document.querySelector(".chatroom-item.active");
      activeRow?.classList.remove("active");
      if (compactChat.matches) {
        const row = [...document.querySelectorAll(".chatroom-item")].find(
          (button) => button.dataset.jid === jid,
        );
        (row || document.getElementById("chatrooms-search"))?.focus({ preventScroll: true });
      }
    },

    async loadConversation(jid, showToastOnError = true, revealConversation = false) {
      const roomSession = selectedSessionId;
      if (!roomSession || !jid) return;
      stopAudio();
      await this.pauseOutgoingTypingPresence();
      if (!isCurrentRoom(roomSession, jid)) return;

      const main = document.getElementById("chatrooms-main");
      if (!main) return;

      const identity = chatIdentity(jid);
      const jidLabel = identity.title;
      const isGroupMode = selectedMode === "groups";
      UI.setHtml(
        main,
        `
        <div class="chatroom-header">
          <button class="btn btn-outline btn-icon chatroom-back" id="chatroom-back" type="button" aria-label="Back to Chats">
            <svg aria-hidden="true" width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="m14 6-6 6 6 6"/></svg>
          </button>
          ${Avatar.markup({ sessionId: selectedSessionId, jid, name: jidLabel, size: "lg" })}
          <div>
            <h3>${escapeHtml(jidLabel)}</h3>
            <p class="text-sm text-muted">${identity.lid ? `LID: ${escapeHtml(identity.lid)} · ` : ""}Session: ${escapeHtml(document.getElementById("chatrooms-session")?.selectedOptions[0]?.textContent || "Unavailable Session")}</p>
            <p class="chatroom-about is-hidden" id="chatroom-about"></p>
						<span class="chatroom-read-status is-hidden" id="chatroom-read-status"></span>
						<span class="chatroom-typing-indicator is-hidden" id="chatroom-typing-indicator"></span>
          </div>
          <div class="chatroom-header-actions">
            <span class="takeover-chip is-hidden" id="chatroom-takeover-chip"></span>
            <button class="btn btn-takeover btn-sm" id="chatroom-takeover" type="button" title="Take this chat from the AI">Take over</button>
            ${isGroupMode ? '<button class="btn btn-outline btn-sm" id="chatroom-load-members">Members</button>' : ""}
            <button class="btn btn-outline btn-sm chat-menu-trigger" id="chatroom-menu" type="button" title="Chat actions">⋯</button>
          </div>
        </div>
        <div class="chatroom-messages" id="chatroom-messages"><div class="chatrooms-empty">Loading messages...</div></div>
        <form class="chatroom-input" id="chatroom-send-form">
          <input type="text" id="chatroom-text" aria-label="Message" placeholder="Type a message for this room..." autocomplete="off" maxlength="2000" />
          <button class="btn btn-primary" type="submit">Send</button>
        </form>`,
      );

      const back = document.getElementById("chatroom-back");
      back?.addEventListener("click", () => this.backToChatList());
      if (revealConversation) {
        main.closest(".chatrooms-page")?.classList.add("is-conversation-open");
        if (compactChat.matches) back?.focus({ preventScroll: true });
      }

      Avatar.hydrate(main);
      if (!isGroupMode) void this.loadContactStatus(jid);

      document.getElementById("chatroom-takeover")?.addEventListener("click", () => {
        void this.toggleTakeover(jid);
      });
      void this.refreshTakeoverState(jid);

      document.getElementById("chatroom-menu").addEventListener("click", (event) => {
        event.stopPropagation();
        openChatMenu(event.currentTarget, jid);
      });

      if (isGroupMode) {
        document.getElementById("chatroom-load-members").addEventListener("click", async () => {
          await this.showGroupMembers(jid);
        });
      }

      const result = await API.get(
        `/sessions/${encodeURIComponent(roomSession)}/chats/${encodeURIComponent(jid)}/messages?limit=80`,
      );
      if (!isCurrentRoom(roomSession, jid)) return;
      if (!result.success) {
        if (showToastOnError) Toast.error(result.message || "Failed to load conversation");
        UI.setHtml(
          document.getElementById("chatroom-messages"),
          '<div class="chatrooms-empty">Failed to load conversation.</div>',
        );
        return;
      }

      await this.markRoomAsRead(jid, false);
      if (!isCurrentRoom(roomSession, jid)) return;
      this.renderConversationMessages(jid, result.data || []);

      document.getElementById("chatroom-send-form").addEventListener("submit", async (e) => {
        e.preventDefault();
        const input = document.getElementById("chatroom-text");
        const rawText = input.value;
        const text = rawText.trim();
        if (!text || isSending) return;

        // Back or a session change must not redirect a submitted message.
        const isCurrentComposer = () => input.isConnected && isCurrentRoom(roomSession, jid);
        input.value = "";
        draftByJid.set(jid, "");
        isSending = true;
        this.stopPolling();

        try {
          await this.pauseOutgoingTypingPresence();
          if (isCurrentComposer()) await this.markRoomAsRead(jid, false);
          const pendingId = isCurrentComposer() ? this.appendOutgoingMessage(text) : null;

          const receiver = isGroupMode ? jid : jid.replace(/@s\.whatsapp\.net$/, "");
          const sendResult = await API.post(
            `/sessions/${encodeURIComponent(roomSession)}/chats/send-text`,
            { receiver, text, isGroup: isGroupMode },
          );

          if (!sendResult.success) {
            Toast.error(sendResult.message || "Failed to send message");
            if (!draftByJid.get(jid)) draftByJid.set(jid, rawText);
            if (isCurrentComposer()) {
              this.removePendingBubble(pendingId);
              this.appendFailedOutgoingMessage(jid, text);
              input.value = draftByJid.get(jid);
              await this.refreshCurrentConversation(false);
            }
            return;
          }

          if (!isCurrentComposer()) return;
          this.markPendingBubbleSent(pendingId, sendResult?.data?.messageTimestamp);
          await this.loadChatList(false);

          // Wait for the socket store before replacing the temporary bubble.
          await new Promise((resolve) => setTimeout(resolve, 1200));
          if (isCurrentComposer()) await this.refreshCurrentConversation(false);
        } finally {
          // Resume polling
          isSending = false;
          this.startPolling();
        }
      });

      const composer = document.getElementById("chatroom-text");
      composer.value = draftByJid.get(jid) || "";
      composer.addEventListener("input", () => {
        draftByJid.set(jid, composer.value);
        if (composer.value.trim()) {
          this.scheduleOutgoingTypingPresence(jid);
          return;
        }
        void this.pauseOutgoingTypingPresence();
      });
    },

    renderConversationMessages(jid, rawMessages) {
      const messages = (rawMessages || [])
        .slice()
        // Timestamps arrive as JSON-serialized Baileys Long objects
        // ({ low, high }), so Number(obj) is NaN. Normalize before sorting,
        // otherwise the API's newest-first order is preserved and the oldest
        // message appears at the bottom of the conversation.
        .sort(
          (a, b) =>
            (normalizeTimestampSeconds(a.messageTimestamp) ?? 0) -
            (normalizeTimestampSeconds(b.messageTimestamp) ?? 0),
        );

      const roomSession = selectedSessionId;
      const attachments = new Map();
      const messagesEl = document.getElementById("chatroom-messages");
      if (!messagesEl) return;

      const nearBottom =
        messagesEl.scrollHeight - messagesEl.scrollTop - messagesEl.clientHeight < 90;

      if (!messages.length) {
        stopAudio();
        UI.setHtml(messagesEl, '<div class="chatrooms-empty">No messages in this chat.</div>');
        return;
      }

      // One separator per calendar day, like WhatsApp: bubbles keep only the
      // time, so an old message is never ambiguous about its date.
      let lastDayKey = "";

      UI.setHtml(
        messagesEl,
        messages
          .map((msg) => {
            const fromMe = !!msg?.key?.fromMe;
            const payload = msg.presentation || { text: "[Unsupported Message]" };
            const id = msg.key?.id || "";
            if (id && payload.media?.available) attachments.set(id, payload.media);
            const time = formatMessageTime(msg.messageTimestamp);
            const tsSeconds = normalizeTimestampSeconds(msg.messageTimestamp) ?? 0;
            const dayKey = dayKeyOf(tsSeconds);
            let daySeparator = "";
            if (dayKey && dayKey !== lastDayKey) {
              daySeparator = `<div class="chat-day-sep"><span>${escapeHtml(formatDayLabel(tsSeconds))}</span></div>`;
              lastDayKey = dayKey;
            }
            const fullTimestamp = formatFullTimestamp(tsSeconds);

            // Check if this message has a tracked status (sent/read/delivered)
            let statusClass = "";
            let statusTag = "";
            let msgKey = "";
            if (fromMe) {
              // Find matching sent message by text content
              for (const [key, statusObj] of sentMessageStatus.entries()) {
                if (
                  payload.text &&
                  key.startsWith(`${jid}:`) &&
                  key.includes(payload.text) &&
                  statusObj.status !== "sending"
                ) {
                  msgKey = key;
                  const status = statusObj.status;
                  if (status === "read") {
                    statusClass = " msg-bubble-read";
                    statusTag = " • Read";
                  } else if (status === "delivered") {
                    statusTag = " • Delivered";
                  } else if (status === "sent") {
                    statusTag = " • Sent";
                  } else if (status === "watched") {
                    statusTag = " • Watched";
                  }
                  break;
                }
              }
            }

            // Direct chats show no sender name, exactly like WhatsApp: the room
            // is the person. A group bubble names its author, and that name is a
            // shortcut to that member's own conversation.
            const groupRoom = isGroupJid(jid) || selectedMode === "groups";
            const sender = groupRoom && !fromMe ? bubbleSenderName(msg, jid) : null;
            const senderIsShortcut =
              Boolean(sender?.jid) && normalizeJid(sender.jid) !== normalizeJid(jid);
            const senderLine =
              sender?.label && senderIsShortcut
                ? `<button type="button" class="msg-sender" data-sender-jid="${escapeHtml(sender.jid)}" title="Open this contact">${escapeHtml(sender.label)}</button>`
                : "";

            // Quoted reply: show who was answered and a short excerpt.
            const quoted = msg?.quoted;
            const quotedBlock =
              quoted && (quoted.text || quoted.label)
                ? `<div class="msg-quote">
                    <span class="msg-quote-name">${escapeHtml(quoted.label || "Quoted message")}</span>
                    ${quoted.text ? `<span class="msg-quote-text">${escapeHtml(quoted.text)}</span>` : ""}
                  </div>`
                : "";

            const mentionChips = Array.isArray(msg.mentions) ? msg.mentions : [];
            const bubbleWrap = `msg-bubble-wrap ${fromMe ? "from-me" : "from-them"}`;
            const dataMessageKey = msgKey ? ` data-message-key="${escapeHtml(msgKey)}"` : "";

            return `${daySeparator}
              <div class="${bubbleWrap}"${dataMessageKey}>
                <div class="msg-bubble ${fromMe ? "from-me" : "from-them"}${statusClass}">
                  ${senderLine}
                  ${quotedBlock}
                  ${renderAttachment(payload.media, id, roomSession, jid)}
                  ${payload.text ? `<div class="msg-text">${renderTextWithMarkdown(payload.text)}</div>` : ""}
                  ${
                    mentionChips.length > 0
                      ? `<div class="msg-mentions">Mentions: ${mentionChips
                          .map(
                            (m) => `<span class="msg-mention-chip">${escapeHtml(m.label)}</span>`,
                          )
                          .join("")}</div>`
                      : ""
                  }
                  ${renderActions(payload.actions)}
                  <div class="msg-time"${fullTimestamp ? ` title="${escapeHtml(fullTimestamp)}"` : ""}>${time}${statusTag}</div>
                  ${renderReactions(msg.reactions)}
                </div>
              </div>`;
          })
          .join(""),
      );

      if (activeAudio) {
        const tray = [...messagesEl.querySelectorAll("[data-audio-id]")].find(
          (element) =>
            element.dataset.audioId === activeAudio.id &&
            element.querySelector('[data-attachment="play"]'),
        );
        if (
          isCurrentRoom(activeAudio.sessionId, activeAudio.jid) &&
          tray &&
          attachments.has(activeAudio.id)
        ) {
          bindAudio(activeAudio, tray);
        } else stopAudio();
      }
      if (nearBottom) {
        messagesEl.scrollTop = messagesEl.scrollHeight;
      }

      // Delegated per render; the container is rebuilt on every refresh.
      messagesEl.onclick = (event) => {
        if (!(event.target instanceof Element)) return;
        const attachmentButton = event.target.closest("button[data-attachment]");
        if (attachmentButton) {
          handleAttachmentAction(attachmentButton, roomSession, jid, attachments);
          return;
        }
        const el = event.target.closest(".msg-sender");
        if (!el) return;
        const senderJid = el.getAttribute("data-sender-jid") || "";
        if (!senderJid) return;
        if (normalizeJid(senderJid) === normalizeJid(jid)) return;
        void this.openPrivateChat(senderJid);
      };
    },

    /** Jump from a group bubble or member list to that person's direct chat. */
    async openPrivateChat(participantJid) {
      const target = normalizeJid(participantJid);
      if (!target || !selectedSessionId) return;
      if (isGroupJid(target)) {
        Toast.warning("Pick a group member, not the group itself.");
        return;
      }

      selectedMode = "personal";
      document.querySelectorAll(".chatrooms-mode-btn").forEach((b) => {
        b.classList.toggle("active", b.dataset.mode === "personal");
      });
      document.getElementById("chatrooms-create-group")?.classList.add("hidden");

      // Load the direct rooms first: the canonical room (PN vs LID) can only be
      // resolved from the list that already exists on the server.
      await this.loadChatList(true);
      const roomJid = resolveExistingRoom(participantJid);
      selectedJid = roomJid;

      const searchInput = document.getElementById("chatrooms-search");
      await this.renderChatListFromCache((searchInput?.value || "").trim().toLowerCase());
      const roomSession = selectedSessionId;
      await this.loadConversation(roomJid, true, true);
      if (isCurrentRoom(roomSession, roomJid)) await this.markRoomAsRead(roomJid, false, true);
    },

    async refreshCurrentConversation(showToastOnError = false) {
      const roomSession = selectedSessionId;
      const jid = selectedJid;
      if (!roomSession || !jid || !document.getElementById("chatroom-messages")) return;

      const result = await API.get(
        `/sessions/${encodeURIComponent(roomSession)}/chats/${encodeURIComponent(jid)}/messages?limit=80`,
      );
      if (!isCurrentRoom(roomSession, jid)) return;
      if (!result.success) {
        if (showToastOnError) {
          Toast.error(result.message || "Failed to refresh conversation");
        }
        return;
      }

      this.renderConversationMessages(jid, result.data || []);
    },

    destroy() {
      stopAudio();
      if (activeMediaPreview) {
        activeMediaPreview();
        window.Modal.hide();
      }
      if (takeoverTicker) {
        clearInterval(takeoverTicker);
        takeoverTicker = null;
      }
      this.stopPolling();
      this.stopPresenceStream();
      this.setReadSyncStatus();
      void this.pauseOutgoingTypingPresence();
      isSending = false;
      outgoingPresenceState.clear();
      sentMessageStatus.clear();
      window.removeEventListener("focus", this.onWindowFocus);
      window.removeEventListener("blur", this.onWindowBlur);
      document.removeEventListener("visibilitychange", this.onVisibilityChange);
      selectedJid = "";
      selectedSessionId = "";
      roomState = {};
      seenHandovers.clear();
      activeSelfJid = "";
    },
  };
})();
