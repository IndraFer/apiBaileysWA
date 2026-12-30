# Changelog

All notable changes to this project are documented here. The format follows
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and this project
adheres to [Semantic Versioning](https://semver.org/).

## [Unreleased]

## [4.3.4] - 2026-12-30

### Fixed

- suppress typing after reply cancellation

## [4.3.3] - 2026-12-30

### Fixed

- abort typing and pacing delays immediately when automatic reply is cancelled

## [4.3.2] - 2026-12-30

### Fixed

- cancel stale bubbles before socket send

## [4.3.1] - 2026-12-30

### Fixed

- drain follow-up queue, lock multi-bubble turn plans, and record delivered memory only

## [4.3.0] - 2026-12-30

### Added

- add humanized multi-bubble auto-reply with randomized target and settings

## [4.2.3] - 2026-12-27

### Changed

- update Baileys and refresh dependencies

## [4.2.2] - 2026-12-27

### Fixed

- randomize stale typing timeout

### Security

- verify attachment MIME before Unified Send

## [4.2.1] - 2026-12-23

### Fixed

- clear stale typing and go offline after idle

## [4.2.0] - 2026-12-23

### Added

- add scoped recovery, retry status, and connection webhooks

### Changed

- upgrade Baileys to 7.3.0

## [4.1.5] - 2026-12-21

### Changed

- Move Handover Auto-Resume help to an info button and use dashboard switches for group messaging, pairing codes, and backup media options.
- Align dashboard switches with their main labels, keeping help text below.

## [4.1.4] - 2026-12-20

### Added

- Show progress, failed counts, and the final status of the latest broadcast in the dashboard's Bulk Send tab.

## [4.1.3] - 2026-12-20

### Changed

- Separate Single Message and Bulk Send into tabs. Review the sender, counts, and message preview before queuing a bulk send.

### Fixed

- Queue dashboard bulk messages through the existing broadcast service instead of the single-send endpoint.

## [4.1.2] - 2026-12-20

### Changed

- Show session status and connection guidance first on the Overview page. Keep all four routing charts visible when there is no activity and leave gateway diagnostics in a collapsible section.
- Widen the Chat Rooms list on desktop and place Create Group next to the compact New message button.

## [4.1.1] - 2026-12-20

### Changed

- Update the dashboard favicon, serve it as `favicon.png`, and use matching artwork for the Apple Touch Icon.
- Give the conversation more room in Chat Rooms. Move session, search, and chat-type controls into the list pane and put refresh settings in a dialog.
- Update the social preview to highlight the portable, lightweight Messaging API Gateway. Keep the unofficial WhatsApp integration tagline.

### Fixed

- Use the same Session dropdown and Create Key button for Session Keys and Global Send Keys. Only admins see Global Session in the dropdown.
- Do not mark a conversation as read just by opening or reloading it in Chat Rooms.
- Clear the chat list while switching sessions or chat types, so previous rooms cannot be selected during loading.

## [4.1.0] - 2026-12-19

### Upgrade notes

- **External agents:** The reply API no longer rejects sends based on a gateway handover or the turn's `sourceTimestamp`. If your agent relied on these rejections, enforce its hold and stale-reply policy before upgrading. Existing per-session reply tokens remain valid.
- **REST senders:** Existing Session Keys stay pinned to their current sender. Global Send Keys are opt-in; send with exactly one `sessionId` or exact, unique `sessionName`.

### Added

- Let administrators create Global Send Keys for unified send. Each request must select a sender by stable session ID or exact, unique name. Show session IDs in the Sessions list. Managers can see activity for their sessions as **Global API**, without the global key's identity or request details.

### Changed

- Let authenticated external agent replies send during Human Pause, Take Over, and Request Human. These holds still apply to gateway-initiated replies. The agent reply route no longer uses `sourceTimestamp` to reject requests after handover; external agents own that decision.

### Fixed

- Start or renew the gateway's Human Pause after a successful REST chat send, including external agent replies. Drop pending internal replies without counting the send as staff activity, blocking later REST sends, or letting gateway-generated replies renew the timer.
- Do not signal online or typing during AI batch idle. Keep optional presence during internal reply generation and typing simulation before delivery.
- Show managers' REST API access as Limited in the dashboard permission matrix and explain the session scope.

## [4.0.1] - 2026-12-18

### Changed

- Use the project's circuit-style logo for the dashboard link preview, favicon, Apple touch icon, and dashboard branding. Title the preview **Self-Hosted Messaging Gateway** and describe WhatsApp as an unofficial integration.

## [4.0.0] - 2026-12-18

### Upgrade notes

- **WhatsApp sessions:** Keep the existing files and Redis state. No SQLite migration or re-pair is expected. Do not run both builds against the same WhatsApp credentials.
- **Direct AI Routing:** Keep the model Base URL, API key, and public RAG URLs that do not redirect. Approve trusted internal RAG or webhook origins explicitly. Incoming link context is opt-in via `AI_LINK_PREVIEWS_ENABLED`.
- **External agent only:** Replace `AI_SERVICE_TOKEN` with session-scoped reply tokens and a separate signing secret before upgrade. See the [agent migration](README.md#agent-replies-webhook-driver).
- **REST integrations:** Review the retirement of `/media/file/:id`, URL-only media inputs, and timeout behavior in [unified sends](README.md#unified-send-third-party-friendly). Use a session-scoped key for the intended sender.
- **Dashboard and proxy:** Sign in again after upgrade. Confirm the public origin and make the trusted proxy overwrite forwarding headers if enabled. Fresh installs require a first-admin bootstrap token.
- **Runtime and Docker:** Bare Node deployments need Node 22.12 or newer for Hono 5. The Node image moves to Node 26 LTS. Keep existing bind-mount data and [prepare volume permissions](README.md#prepare-bind-mounts-before-starting-or-upgrading). Published ports bind to loopback by default.

### Added

- Add dashboard link previews for **WhatsApp API Gateway** and a dedicated Apple touch icon. Configure `DASHBOARD_PUBLIC_ORIGIN` to publish absolute Open Graph and X/Twitter image URLs.
- Support optional `Idempotency-Key` on unified sends to check in-flight requests and replay recent results in the same gateway process.

### Changed

- Upgrade to Baileys 7.2.4 without changing the gateway's file/Redis auth keys, storage paths, or reconnect policy.
- Upgrade the HTTP framework to Hono 5.0.3 and the Node container to Node 26 LTS. Update compatible dependencies, including Chart.js 4.6.3 with refreshed SRI.
- Keep unified send slots occupied until the transport settles. Report ambiguous timeouts as non-retryable and skip sending if a deadline expires during preflight.
- Bound AI provider responses to 1 MiB and use a single deadline for each completion and its retries. Return a provider failure instead of waiting beyond the retry budget.
- Limit dashboard event streams per account and disconnect slow consumers before pending writes build up.
- Limit in-memory webhook deliveries globally and per receiver origin, and release HTTP slots during retry delays. Excess event deliveries are logged and eligible for dead-letter replay.
- Run both gateway containers as non-root and bind Compose to loopback by default. Prepare existing volume permissions before upgrading.

### Security

- Update the self-hosted DOMPurify bundle to 3.5.1 and refresh Subresource Integrity to address GHSA-hrxw-jjj6-2g2j.
- Enforce session scope on legacy sends and dashboard event snapshots and streams. Chat Rooms uses a separate session-scoped activity stream.
- Validate outbound message types and fetch bounded HTTP(S) attachments before sending, including from dashboard Messaging. Baileys no longer interprets external input as a file path or fetches previews from outgoing text.
- Scope agent reply tokens to one session and separate them from webhook signing. See the README for credential and destination migration before upgrading.
- Retire global legacy media file downloads with `410`. Use a scoped download from a retained message instead.
- Require a temporary setup token for the first dashboard admin. Corrupt user stores block setup rather than permitting a new admin.
- Resolve dashboard access from the current account. Existing users sign in again; logout revokes that login and a password change revokes all logins for the account. Event streams expire and recheck access.
- Pin webhook, agent, RAG, and media connections to validated addresses. Webhooks and RAG block private targets by default with opt-in trusted origins. Incoming link previews are opt-in and only fetch public HTML.
- Validate and stream backup entries into private staging before publishing restored files. Skip any session with a managed connection, including pairing and reconnecting sessions.
- Serve version-pinned dashboard assets locally with SRI and make CDN exceptions opt-in. Check dashboard browser origins against scheme, host and port; rely on normalized forwarding headers only at a trusted edge.

## [3.1.4] - 2026-12-18

### Changed

- On narrow screens, show Sessions, webhook deliveries, API keys, and API requests as cards instead of scrolling tables. Improve Memory card spacing and pagination.
- On phones, show the Chat Rooms list and conversation separately, with a back button and touch-friendly actions. Opening the list no longer marks the first chat as read.

## [3.1.3] - 2026-12-18

### Fixed

- Deliver WhatsApp reactions through `messages.reaction` even when Baileys buffers them in a message upsert. Do not treat reactions as incoming messages or trigger automated replies.
- Show reaction emoji on their original Chat Rooms bubbles instead of creating separate messages.

## [3.1.2] - 2026-12-18

### Fixed

- Stack webhook event categories in priority order and align switches in up to three columns within each category.

## [3.1.1] - 2026-12-18

### Changed

- Group webhook subscriptions by category and show compact switches with event descriptions.

### Fixed

- Use the same session labels in webhook settings, selectors, and delivery logs; show Unnamed Session when only a generated ID is available.

## [3.1.0] - 2026-12-18

### Added

- Add scoped per-session health checks for REST clients and monitors. Reuse an existing REST API key and report the next reconnect time without exposing account details.
- Retry temporary disconnects on paired sessions after waits of 30, 60, and 90 additional minutes once the short retry budget runs out.
- Include verified phone numbers when available for incoming direct messages in `extra.contacts`, while preserving the original WhatsApp JID.

### Fixed

- Keep LID receivers intact on single-message REST sends instead of treating them as phone numbers.
- Clear both stored session signing secrets when the Webhooks page saves an empty URL, and list all supported event subscriptions.

## [3.0.0] - 2026-12-07

### Added

- Show persistent **Needs Human**, **Human Handling**, **Waiting for Staff**, and **Overdue** states in Chat Rooms. Staff can choose **Resolve & Resume AI** separately from sending a reply.
- Add private per-account **Pin Chat** and **Unpin Chat** actions without changing WhatsApp pins.
- Add optional Handover Auto-Resume at 3, 6, 12, or 24 hours (Off by default). A handover without a staff reply never auto-resolves. An unanswered follow-up reaches Overdue at half the chosen duration, then waits the full duration. Exact text-only `terima kasih` and `makasih` do not reset this timing.

### Changed

- **Breaking:** `POST /chats/:sessionId/handoff` opens a persistent hold and returns `pausedUntil: null`. Legacy pause settings are reminders, not release deadlines. Resolution does not replay old messages.
- **Breaking:** After resolution, webhook agent replies for that room must include `sourceTimestamp` copied from the inbound agent payload's `timestamp` to distinguish a fresh request from a delayed reply.

## [2.1.0] - 2026-12-06

### Added

- Add `BAILEYS_AUTO_CONNECT` (default `true`). Set it to `false` for explicit socket startup after listener registration. The gateway manages retries in both modes.

### Changed

- Upgrade Baileys from `7.0.0-rc14` to `7.1.0` and replace the deprecated file-auth helper with a compatible adapter that can recover from `.bak` records. Keep existing credentials, file paths, and the Redis backend; no SQLite migration is required.

### Fixed

- Give the shared JSON success helper an explicit return type to prevent TypeScript error `TS7056`. The HTTP response is unchanged.

## [2.0.4] - 2026-11-25

### Fixed

- Pause AI routing and static fallback immediately after an operator replies from the dashboard, phone, or WhatsApp Web. Use the configured human idle duration (15 minutes by default) from the latest manual reply and apply it to known phone-number/LID aliases. API sends do not start this timer.
- Discard queued replies and ignore superseded AI results. When the hold expires, resume only on a new inbound message, without answering messages that arrived during the hold.
- Use the configured handover duration when `POST /chats/:sessionId/handoff` omits `pauseMinutes`. Honor an explicit duration and discard pending automatic replies.

## [2.0.3] - 2026-11-25

### Fixed

- Apply Manual Takeover before AI routing or static fallback for every conversation in an inbound batch, including messages without text and known phone-number/LID aliases.
- Recheck takeover before automatic delivery, including after simulated typing, and reject agent replies to held rooms even when the receiver is a bare phone number. Keep manual and transactional sends available.

## [2.0.2] - 2026-11-25

### Fixed

- Center attachment cards within Chat Rooms bubbles, even when long captions widen the bubble. Center the controls and labels on image and video cards while leaving message captions left-aligned.
- Style View and Download as soft green pill buttons with a thin green border in light and dark themes.

## [2.0.1] - 2026-11-24

### Fixed

- Group Chat Rooms attachment controls inside preview cards and show filenames below the cards.
- Open PDF previews in the browser and keep Download as a separate action. Play audio and voice notes directly in the message bubble. All media still loads only on demand.

## [2.0.0] - 2026-11-24

### Added

- Show attachments and supported call-to-action links in retained Chat Rooms messages. Fetch attachment bytes only on View or Download and keep them in a private disk cache for up to three days. End Chat and Clear Chat remove the room's cached attachments without exposing view-once media.

### Fixed

- Separate dashboard session names from unique server-generated IDs. Names may be duplicated; sort A–Z by name with Session ID as the tie-breaker. Keep existing session IDs and webhook payloads unchanged.
- Prevent managers from probing hidden session IDs through the legacy create endpoint.

### Changed

- Unified message sending requires a key bound to one connected session. Remove `from` from the API and tool schemas; ignore it if present in the payload.

## [1.58.1] - 2026-11-24

### Fixed

- ignore WhatsApp's official accounts by default

## [1.58.0] - 2026-11-24

### Added

- ignore WhatsApp's own messages without configuration

## [1.57.0] - 2026-11-24

### Added

- never auto-reply to WhatsApp's own accounts

## [1.56.2] - 2026-11-21

### Fixed

- keep the limit message to the count and the action

## [1.56.1] - 2026-11-21

### Fixed

- default the memory-queue cap to 50 and phrase it for operators

## [1.56.0] - 2026-11-21

### Fixed

- don't rewrite history on boot, cap memory-queue broadcasts, jitter AI idle

## [1.55.3] - 2026-11-21

### Fixed

- admin-created sessions stay unowned, and clean up old ones

## [1.55.2] - 2026-11-21

### Changed

- rename "Also Visible To" to "Support Accounts"

## [1.55.1] - 2026-11-21

### Fixed

- keep the Assigned header, rename only the badge

## [1.55.0] - 2026-11-21

### Added

- support-account column, admin-only owner and visibility fields

## [1.54.0] - 2026-11-20

### Added

- real user picker for "Also Visible To", managers-only owner

## [1.53.0] - 2026-11-20

### Added

- show unpaired sessions, fix the owner picker, assign from the session

## [1.52.0] - 2026-11-20

### Changed

- one owner field instead of ownership inferred from assignment

## [1.51.2] - 2026-11-20

### Fixed

- transfer ownership to the intended holder, not the first match

## [1.51.1] - 2026-11-20

### Added

- ownership follows access when a session is unassigned

## [1.51.0] - 2026-11-20

### Added

- managers can create sessions and delete only their own

## [1.50.4] - 2026-11-20

### Added

- behaviour switches in the session settings modal

## [1.50.3] - 2026-11-20

### Added

- group the behaviour card into a two-column grid

## [1.50.2] - 2026-11-20

### Added

- show presence timing in the WA Web Behavior card

## [1.50.1] - 2026-11-20

### Changed

- warn that the legacy cap silently overrides the new range

## [1.50.0] - 2026-11-20

### Added

- proportional typing by default with a randomised ceiling

## [1.49.2] - 2026-11-20

### Fixed

- keep the legacy typing ceiling for proportional mode

## [1.49.1] - 2026-11-20

### Added

- random typing speed and a real cap for proportional mode

## [1.49.0] - 2026-11-20

### Added

- human-like online window instead of staying online forever

## [1.48.5] - 2026-11-19

### Changed

- use real yellow for the takeover control

## [1.48.4] - 2026-11-19

### Changed

- warning-coloured takeover control and inline countdown

## [1.48.3] - 2026-11-19

### Changed

- the endpoint check proves migration, not authorship

## [1.48.2] - 2026-11-19

### Changed

- stop reading the takeover debug line as attribution

## [1.48.1] - 2026-11-19

### Changed

- state the agent-reply migration instead of implying parity

## [1.48.0] - 2026-11-19

### Added

- agent reply route and takeover countdown

## [1.47.0] - 2026-11-19

### Added

- manual takeover button per chat

## [1.46.16] - 2026-11-19

### Fixed

- discard an in-flight reply when a human takes over

## [1.46.15] - 2026-11-19

### Fixed

- stop the AI answering after a human took over

## [1.46.14] - 2026-11-16

### Fixed

- disable polling settings without a session and keep polling alive

## [1.46.13] - 2026-11-16

### Fixed

- disable session-bound actions without a session, keep new message for all roles

## [1.46.12] - 2026-11-16

### Fixed

- keep the icon cluster with the fields

## [1.46.11] - 2026-11-16

### Fixed

- restore the icon controls

## [1.46.10] - 2026-11-16

### Fixed

- member rows show name, phone and status; revert toolbar extras

## [1.46.9] - 2026-11-16

### Fixed

- pin the new-message action right and shrink the toolbar

## [1.46.8] - 2026-11-16

### Changed

- record which policy fired in violation reports

## [1.46.7] - 2026-11-16

### Changed

- log the effective policy once at startup

## [1.46.6] - 2026-11-16

### Fixed

- working new-message button, one-row member list, login footer

## [1.46.5] - 2026-11-16

### Changed

- move the new-message form into a modal

## [1.46.4] - 2026-11-16

### Fixed

- include element keys in the blank-status shape log

## [1.46.3] - 2026-11-16

### Fixed

- log the payload shape when the about status is blank

## [1.46.2] - 2026-11-16

### Fixed

- stop rendering "[object Object]" as contact status

## [1.46.1] - 2026-11-16

### Added

- contact avatars with initials and blank fallback

## [1.46.0] - 2026-11-14

### Added

- server health with latency percentiles and availability

## [1.45.5] - 2026-11-14

### Fixed

- whole-number ticks on the count axes

## [1.45.4] - 2026-11-14

### Added

- WhatsApp-style date separators in the conversation

## [1.45.3] - 2026-11-12

### Fixed

- send-tool and vision panels sit under their own toggles

## [1.45.2] - 2026-11-12

### Fixed

- three KPI cards per row

## [1.45.1] - 2026-11-12

### Fixed

- restore the informative KPI cards, drop the header gimmick

## [1.45.0] - 2026-11-12

### Added

- analytics dashboard with charts and a daily trend

## [1.44.7] - 2026-11-12

### Fixed

- drop the per-row export and align the memory toolbar

## [1.44.6] - 2026-11-12

### Fixed

- no sender name on direct bubbles, matching WhatsApp

## [1.44.5] - 2026-11-12

### Fixed

- resolve a LID room from its PN participant

## [1.44.4] - 2026-11-12

### Added

- export placement, and open the existing direct room from a group

## [1.44.3] - 2026-11-12

### Fixed

- tiered layout for the restore row

## [1.44.2] - 2026-11-12

### Fixed

- restore row widths and the memory page counter

## [1.44.1] - 2026-11-12

### Added

- quoted replies, resolved mentions, grouped pager, tidier migration card

## [1.44.0] - 2026-11-12

### Added

- backup and restore for file-based data

### Changed

- update dependencies to their latest releases

## [1.43.2] - 2026-11-12

### Fixed

- Memory page was hidden, settings divider was misplaced

## [1.43.1] - 2026-11-12

### Added

- summarise on volume as well as count, fix Memory page roles

## [1.43.0] - 2026-11-12

### Added

- bound the memory log, fixed storage path, memory page

## [1.42.0] - 2026-11-12

### Added

- readable retrieval timestamps, activity signal, memory viewer

## [1.41.0] - 2026-11-12

### Added

- digest covers the whole group, configurable, plus memory retrieval

## [1.40.0] - 2026-11-12

### Added

- group participant memory and periodic group digest

## [1.39.0] - 2026-11-12

### Added

- memory lifecycle, end chat and per-chat export

## [1.38.0] - 2026-11-12

### Added

- per-session behaviour flags, group member management, chat sync

## [1.37.0] - 2026-11-12

### Fixed

- persist read state, show bubble senders, and add a DM shortcut

## [1.36.1] - 2026-11-12

### Changed

- correct the memory deletion claim

## [1.36.0] - 2026-11-12

### Added

- add opt-in conversation memory for direct chats

## [1.35.0] - 2026-11-11

### Added

- remove internal identifiers deterministically and hide the removal

## [1.34.7] - 2026-11-11

### Changed

- stop masking numbers and enforce identifiers by prompt rule

## [1.34.6] - 2026-11-11

### Fixed

- delete internal identifiers instead of leaving placeholders

## [1.34.5] - 2026-11-11

### Fixed

- redact session ids of any length

## [1.34.4] - 2026-11-11

### Fixed

- mask internal identities only, never the customer's own number

## [1.34.3] - 2026-11-11

### Fixed

- mask only the conversation's own numbers, not every long digit run

## [1.34.2] - 2026-11-11

### Added

- canonicalise stored auto-reply config on read

### Changed

- align README with the current response pipeline and fix .env.example

## [1.34.1] - 2026-11-11

### Added

- persist legacy response config and fold Primary Only into Both

## [1.34.0] - 2026-11-11

### Added

- one static reply policy instead of role plus trigger

## [1.33.2] - 2026-11-11

### Fixed

- tidy the responder controls and drop the redundant AI "off" mode

## [1.33.1] - 2026-11-11

### Fixed

- make the static fallback honour its trigger and the webhook path

## [1.33.0] - 2026-11-11

### Added

- prioritise static reply, hide idle AI cards, add group fallback opt-in

## [1.32.0] - 2026-11-11

### Added

- answer groups with the AI only, never with a static reply

## [1.31.11] - 2026-11-11

### Fixed

- merge the web search toggle description into one line

## [1.31.10] - 2026-11-11

### Added

- add configurable persona scope and always-on security rules

## [1.31.9] - 2026-11-11

### Added

- add opt-in web_search tool backed by SearXNG

## [1.31.8] - 2026-11-11

### Added

- add per-session group auto-reply policy

### Changed

- ignore .memorypedia local notes

## [1.31.7] - 2026-11-04

### Fixed

- use one detection mode for OTP filtering

## [1.31.6] - 2026-11-04

### Added

- add smart OTP detection with sensitivity

## [1.31.5] - 2026-11-04

### Added

- informative room header with phone/LID context

## [1.31.4] - 2026-11-04

### Fixed

- retry unresolved LID reconciliation and dedupe runs

## [1.31.3] - 2026-11-04

### Fixed

- reconcile legacy LID rooms with Baileys mapping

## [1.31.2] - 2026-11-04

### Fixed

- prefer saved contact name from either PN or LID record

## [1.31.1] - 2026-11-04

### Added

- prefer contact name, then phone, then LID for rooms

## [1.31.0] - 2026-11-04

### Added

- persist selected session and merge LID/PN rooms

## [1.30.0] - 2026-11-04

### Added

- merge group inventory into Chat Rooms and streamline actions

## [1.29.0] - 2026-11-04

### Added

- WhatsApp-first message rendering with Markdown enrichment

## [1.28.0] - 2026-11-04

### Added

- optional OTP/verification auto-reply filter

## [1.27.4] - 2026-11-04

### Added

- valid JSON header snippet and key prefixes

## [1.27.3] - 2026-11-04

### Fixed

- use the configured default when the message is blank

## [1.27.2] - 2026-11-04

### Fixed

- persist vision config and polish AI card labels/order

## [1.27.1] - 2026-11-04

### Changed

- label the permission matrix column Capability

## [1.27.0] - 2026-11-04

### Added

- assistant settings, limited group/messaging access and matrix polish

## [1.26.1] - 2026-11-04

### Fixed

- make uptime available to every dashboard role

## [1.26.0] - 2026-11-04

### Added

- media descriptors, safe link previews and opt-in image vision

## [1.25.3] - 2026-11-04

### Changed

- make session assignment rows readable

## [1.25.2] - 2026-11-04

### Changed

- compact module-level permission matrix

## [1.25.1] - 2026-11-04

### Fixed

- enforce API-key session scope and admin-only global actions

## [1.25.0] - 2026-11-04

### Added

- scope manager access and add password visibility toggles

## [1.24.3] - 2026-11-04

### Fixed

- keep the dashboard session across page refreshes

## [1.24.2] - 2026-11-04

### Changed

- describe subpath as an example, not a fixed mount
- document subpath hosting limitation
- Revert "docs(deploy): document that subpath hosting is unsupported"
- Revert "docs(deploy): make bare-IP TLS options explicit"
- make bare-IP TLS options explicit
- document that subpath hosting is unsupported

### Fixed

- sort messages by normalized Baileys timestamps

## [1.24.1] - 2026-11-04

### Fixed

- make the send-tool hint follow the selected scope

## [1.24.0] - 2026-11-04

### Fixed

- make send tool addressable beyond the current chat; neutralize get_info

## [1.23.0] - 2026-11-04

### Added

- built-in send tool and authoritative runtime clock

### Changed

- unescape integration snippet code fences
- drop stale 1.6 section and duplicated content
- correct replay and credential-leak guidance

## [1.22.0] - 2026-11-02

### Added

- safe rotation with grace window, no receiver downtime

## [1.21.0] - 2026-11-02

### Added

- encrypt secrets at rest and add manual rotation

## [1.20.2] - 2026-11-02

### Fixed

- DNS-aware SSRF guard, no redirects, masked secrets, delivery id

## [1.20.1] - 2026-11-02

### Fixed

- orphan janitor, sanitized 5xx, security tests, lighter snapshots

## [1.20.0] - 2026-11-02

### Security

- close traversal/SSRF gaps and remove O(N) work from auth

## [1.19.16] - 2026-11-02

### Changed

- give the webhook session picker a stable width

## [1.19.15] - 2026-11-02

### Changed

- tidy webhook header, keep the create row on one line, neutral label hint

## [1.19.14] - 2026-11-02

### Added

- tidy the REST API header/actions and filter webhook logs by session

## [1.19.13] - 2026-11-02

### Added

- configure one session at a time

## [1.19.12] - 2026-11-02

### Changed

- centre the login title and tagline inside the brand block

## [1.19.11] - 2026-11-02

### Changed

- centre the sidebar group and compact the login header

## [1.19.10] - 2026-11-02

### Changed

- keep the sidebar icon snug against the centred text

## [1.19.9] - 2026-11-02

### Changed

- centre the sidebar text while keeping the icon on the left

## [1.19.8] - 2026-11-02

### Changed

- keep the sidebar icon on the left, vertically centred

## [1.19.7] - 2026-11-02

### Changed

- centre the sidebar brand and keep tagline and version on one line

## [1.19.6] - 2026-11-02

### Changed

- consistent branding with tagline and live version

## [1.19.5] - 2026-11-02

### Changed

- use the project name in the sidebar brand

## [1.19.4] - 2026-11-02

### Added

- per-chat action menu instead of global buttons

## [1.19.3] - 2026-11-02

### Changed

- eliminate horizontal scroll inside modal fields and textareas

## [1.19.2] - 2026-11-02

### Changed

- taller system instruction and tidy example scrollbars

## [1.19.1] - 2026-11-02

### Changed

- remove inline examples and use generic English samples

## [1.19.0] - 2026-11-02

### Added

- modal confirmations and group clear/exit actions

## [1.18.0] - 2026-11-02

### Added

- per-chat clear and delete, both synced with WhatsApp

## [1.17.0] - 2026-11-02

### Added

- clear all is local-only to avoid WhatsApp spam

## [1.16.1] - 2026-11-02

### Fixed

- clear every chat in paced batches

## [1.16.0] - 2026-11-02

### Added

- two-way clear that keeps WhatsApp and the dashboard in sync

## [1.15.0] - 2026-11-02

### Added

- let managers choose all sessions or an assigned subset

## [1.14.0] - 2026-11-02

### Added

- scope assistants to assigned sessions only

## [1.13.3] - 2026-11-01

### Fixed

- type the OpenAPI metadata as unknown

## [1.13.2] - 2026-11-01

### Fixed

- persist read state and hide the self LID chat

## [1.13.1] - 2026-11-01

### Fixed

- show chats addressed with @lid and create rooms for every upsert

## [1.13.0] - 2026-11-01

### Fixed

- keep session config across restarts and clean up on delete

## [1.12.0] - 2026-11-01

### Added

- full tool definition export from the integration snippet

## [1.11.0] - 2026-11-01

### Added

- copy-paste integration snippet for third-party tools

## [1.10.0] - 2026-11-01

### Added

- CDN-friendly policy by default and CDN-hosted assets

## [1.9.0] - 2026-11-01

### Added

- versioned path, public schema, per-session keys and file-backed storage

## [1.8.1] - 2026-11-01

### Added

- structured, actionable errors on the send endpoint

## [1.8.0] - 2026-11-01

### Added

- scoped hashed API keys and an inbound audit log

## [1.7.0] - 2026-11-01

### Added

- unified send endpoint for third-party integrations

## [1.6.2] - 2026-11-01

### Changed

- track CHANGELOG.md
- adopt tags, changelog and a release helper

### Fixed

- show one eye icon in the settings password fields
- only skip version-shaped release commits

## [1.6.1] - 2026-11-01

### Added

- Bounded AI prompt history: message count, age window (default 6 hours) and
  character budget, configurable through `AI_HISTORY_MAX_MESSAGES`,
  `AI_HISTORY_MAX_AGE_MS` and `AI_HISTORY_MAX_CHARS`.

### Fixed

- The vendored DOMPurify build was ignored by `.gitignore` (`vendor/`), so a
  fresh clone — and therefore a Docker deployment — shipped no sanitizer and
  every dashboard page rendered as text. The asset now lives in
  `src/dashboard-ui/js/lib/purify.min.js` and is tracked.

## [1.6.0] - 2026-11-01

### Added

- AI auto-response per number: responder chain (AI → static → webhook),
  time-window routing, OpenAI-compatible driver, tool-calling RAG, debounce,
  human takeover/handoff, prompt-injection guard and routing metrics, plus the
  **AI & Routing** dashboard page.
- Admin user management: create users, approvals, roles, session ownership
  (`ownerId`), per-role quotas (`MAX_SESSIONS_PER_USER`,
  `MAX_SESSIONS_PER_MANAGER`) and delete-with-revoke of sessions/credentials.
- CSP violation reporting (`POST /dashboard/csp-report`) and the
  `CSP_REPORT_ONLY` switch.
- Explicit auth-state backend (`AUTH_STATE_BACKEND`) with a persisted choice and
  a confirmed switch flow.

### Changed

- Dashboard sessions use an HttpOnly cookie instead of a token in
  `localStorage`; SSE authenticates through the same cookie.
- Dashboard markup is rendered through a DOMPurify-sanitized helper; no inline
  styles or handlers remain and `style-src` stays at `'self'`.
- Navigation is gated by real capabilities (session/webhook/role) instead of
  always-visible entries.

### Fixed

- WebKit attaches an inline style to native `<select>`; CSP no longer blocks it
  (`style-src-attr`), removing the Safari console flood.
- CSP reports were rejected with 403 because browsers send an opaque origin.
- The users table rendered empty because `<tr>` fragments were parsed outside a
  table context.
- Malformed `localStorage` no longer throws during navigation.
- Redis is configured with `noeviction`, and an auth-backend mismatch fails fast
  instead of silently starting with an empty session store.

## [1.5.0] - 2026-09-04

### Added

- Gzip compression for large webhook payloads (`WEBHOOK_GZIP_THRESHOLD`).
- Per-receiver-URL circuit breaker so a dead endpoint is paused instead of
  retried forever.
- Standardized error codes and `requestId` tracing in API responses.

### Changed

- A single header/signature builder is shared by test and live webhook sends.

## [1.4.0] - 2026-09-04

### Added

- Webhook dead-letter buffer with replay and an optional SSRF guard.
- Per-receiver-URL outbound rate limit (token bucket).
- Smart retry by HTTP status with `Retry-After` support.
- Humanized WhatsApp interaction engine and human-like broadcast pacing.

### Fixed

- Webhook delivery now times out after 30 seconds instead of locking the queue.
- Unbounded presence map replaced with an LRU cache; synchronous filesystem
  calls removed from hot paths.
