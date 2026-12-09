# zca-js - Docker deployment (fork)

[Tiếng Việt](README.md)

The fork-only part of this repository: Zalo QR sign-in through a small web page, a multi-account bot in one Node process and (optionally) a link to the omnichannel gateway. Everything lives in `deploy/`; no upstream file is modified.

## 📂 Layout

```text
deploy/
├── docker-compose.yml          # standalone: project "zalo-bot", volume zalo-data
├── Dockerfile                  # builds dist/ from the TypeScript source, node:22-alpine runtime
├── Dockerfile.dockerignore     # per-Dockerfile ignore file (BuildKit)
├── common.mjs                  # account paths, atomic JSON writes (0600)
├── login.mjs                   # QR sign-in at http://localhost:6081
├── bot.mjs                     # multi-account bot, healthcheck, bounded retries
├── gateway.mjs                 # omnichannel gateway link (when GATEWAY_URL is set)
├── catchup.mjs                 # recovers messages missed while the bot was down
├── accounts.mjs                # /accounts: QR sign-in inside the bot, reconnect, remove
├── content.mjs                 # turns each Zalo message type into Libredesk content (pure functions)
├── watchdog.mjs                # cuts sockets silent longer than ZALO_WATCHDOG_STALE_MS
├── history.mjs                 # per-account connection history (history.json)
├── call.mjs                    # forwards call events to zalo-call (ZALO_CALL_EVENTS_URL)
├── trace.mjs                   # records raw payloads of test accounts (ZALO_TRACE)
├── syncprobe.mjs               # measures "Sync messages" (syncMessages), numbers only
├── historyimport.mjs           # imports Zalo history into omi (syncMessages -> POST /v1/history)
└── tests/deploy.test.mjs       # node:test
```

## 🚀 Standalone

```bash
cd deploy
docker compose up -d --build     # login shows a QR at http://localhost:6081; scan it with the Zalo app
ACCOUNT=acc2 docker compose run --rm --service-ports login   # add an account
docker compose restart bot
```

-   `login` stores `cookie`, `imei` and `userAgent` in `/data/accounts/<ACCOUNT>/credentials.json` (mode `0600`, directory `0700`) and exits. Each QR code lives about 100 seconds; the page generates a new one up to `MAX_QR` times (default 5). Sign in again with `FORCE_LOGIN=1`.
-   `bot` signs in again from the stored credentials without a new QR scan. Test commands: `/ping`, `/id`, `/help`.
-   Each account supports one web listener; opening Zalo Web in a browser while the bot runs disconnects the bot's listener.

## 🔗 Omnichannel mode

Set `GATEWAY_URL` and `GATEWAY_TOKEN` (at least 32 characters): every customer message is forwarded to the gateway (`POST /v1/inbound`), the bot serves `POST /send` on `BOT_HTTP_PORT` (default 7001) for agent replies, and `/ping`-style commands are disabled (`BOT_COMMANDS=1` to keep them). Groups carry the group name (`getGroupInfo`, cached). Images, files, videos, voice notes and GIFs are downloaded from Zalo's CDN (up to `GATEWAY_MAX_FILE_MB`, default 20 MiB) and sent as base64; stickers and links become a one-line description. A file that cannot be downloaded (error, over the limit) becomes a label such as `🖼️ Ảnh: caption`, `📎 file name`, `🎬 Video`, `🎤 Tin thoại` or `🧩 Sticker` plus Zalo's original link, instead of `[chat.photo] URL`. A file over the limit also states its size and the reason, e.g. `📎 Recording.mp4 (26,6 MB)` followed by `⚠️ Tệp lớn hơn giới hạn 20 MB nên không lưu được vào hộp thư. Mở link bên dưới sớm (link Zalo sẽ hết hạn) hoặc xem trên Zalo.` ("over the 20 MB limit, not stored in the inbox; open the link soon, it expires, or view it in Zalo"). Agent files go out through `sendMessage` with `{data, filename, metadata}`; PNG/JPEG/GIF/WebP dimensions are read from the header, so `sharp` is not needed. When each account connects, the bot calls `POST /v1/register` so the gateway creates the inbox early (if that fails, the gateway creates it on the first message). A `ZaloApiError` with a code (Zalo refused the message) returns 422 `{"error": "Zalo từ chối: <Zalo's text> (mã N).", "code": N}` so the gateway does not retry and shows agents the reason (e.g. the customer blocks strangers); other failures return 502 `{"error": "Không gửi được qua Zalo: ..."}` (the gateway retries and, when it gives up, notes that reason). The full stack lives in the `omnichannel` repository.

### Quoting and recalling agent replies

- `POST /send` also takes `reply_to` (msgId of a customer message): the bot keeps the data of the last 2048 customer messages to send a native quote (`sendMessage({msg, quote})`, text only). It returns `{"ok": true, "message_ids": [...]}`.
- `audio/*` files in `attachments` are sent as Zalo **voice messages** (`uploadAttachment` for the URL, then `sendVoice`); if that fails the file is sent as a plain attachment so the customer still gets it. `video/mp4` files are sent as Zalo **video messages** (played in the chat): the video and a plain one-colour thumbnail are uploaded (`uploadAttachment`), then `sendVideo` with the duration and size read from `mvhd`/`tkhd`; on failure the file is sent as an attachment. Other files and text go through `sendMessage` as before.
- `POST /react {account, thread_id, is_group, message_id, emoji}`: an agent reacts to a customer message with `api.addReaction` (❤️ 👍 😆 😮 😢 😡; empty `emoji` removes). It needs the original `msgId` and `cliMsgId` from the message memory (saved to disk, so it survives restarts); 409 when the message is unknown.
- `POST /recall {account, thread_id, is_group, message_ids}`: `api.undo` needs the `cliMsgId` too, taken from the bot hearing its own message (selfListen); before that it answers 409. The `undo` event of that message is not noted twice (the gateway already did).

### Customer state and messaging first

- Customer `typing` and `seen_messages` → `POST /v1/presence` (`typing`, `read` with msgIds); typing is sent at most every 3 seconds per thread.
- `POST /resolve {account, to}`: a phone number (`0…`, `+84…`, with spaces) → `findUser` → `{thread_id, name, avatar}` for messaging a new customer.
- `POST /call/signal {account, path, params, with_imei}`: call signaling for `zalo-call` (omnichannel `docs/plan-zalo-call.md`). The bot encrypts `params` with the session key, calls `GET <voice_call>/api/voicecall/<path>` and returns the decrypted `{ok, data}`; `with_imei: true` adds the session `imei`. Only listed paths (`requestcall`, `request`, `ringring`, `answer`, `answerack`, `cancel`, `endcall`, `logendcall`, `conf`) and accounts with calls turned on in the channel accounts page are accepted (the bot asks the gateway `GET /v1/calls/accounts`, cached 30 s; other accounts get 403, all off by default). Zalo errors return 422, network errors 502. Cookies and keys never leave the bot: a second Zalo session would kill this one.
- `POST /friend/accept {account, user_id}`: accepts the friend request from `user_id` with the bot's own session (`acceptFriendRequest`), without opening that account's Zalo on a phone. Use it when two accounts lost their friendship and Zalo refuses calls between strangers (`status=7`). A malformed `user_id` returns 400, a Zalo refusal 422, network errors 502.
- `POST /friend/request {account, phone, message}` (omi outreach): adds a customer as a friend by phone number. The bot normalises the number to `84…` itself (independent of the session language), calls `findUser`, checks `getFriendRequestStatus` and only then `sendFriendRequest(message, uid)`. Returns JSON `{status, ...}`:
  - 200 `{status: "friend" | "sent", uid, global_id, name, avatar}`: already friends (`is_friend`, code `225`, `222`), the customer already invited us (`is_requesting`, the bot accepts), or the request was sent (including an earlier `is_requested`). `uid` differs per viewing account, `global_id` is shared.
  - 422 `{status: "invalid_phone", code?: 219}`; 404 `{status: "not_found"}` (no Zalo account: zca-js swallows code `216`); 403 `{status: "blocked", code: 215}`.
  - 502 `{status: "error", code, error}`: other Zalo errors keep the **raw code** (`code`), network errors `code: null`. An account not running on the bot: 404 `{status: "error"}`. Logs only show the masked number.
- `POST /friend/status {account, uid}` (omi outreach): read-only friendship state with customer `uid` (`getFriendRequestStatus`); never sends a request, never looks up a phone. 200 `{status: "friend" | "requested" | "requesting" | "none", uid}`: already friends, we invited them, they invited us, nothing. A `uid` that is not 5-25 digits: 400 `{error}`. An account not running on the bot: 404 `{status: "error", code: null, error}`. Zalo errors: 502 `{status: "error", code, error}` (raw code, network errors `code: null`).
- `POST /reminder {account, thread_id, title, start_time, emoji?, repeat?}`: a 1-1 reminder with the customer (`createReminder`, `start_time` in ms epoch, `repeat` 0 none, 1 daily, 2 weekly, 3 monthly) → 200 `{reminder_id}`; bad input 400 `{error}`; Zalo errors 502 `{code, error}` (raw code, network errors `code: null`).
- Per-conversation actions for the inbox (`actions.mjs`, same token, `{account, ...}`; bad input 400 `{error}`, account not on the bot 404, Zalo errors 502 `{code, error}`):
  - `POST /friend/request-uid {uid, message?}`: befriend a customer whose uid is known (like `/friend/request` without the phone lookup) → `{status: "friend" | "sent", action: "sent" | "accepted" | "none", uid}` (`action`: this call sent a request, accepted the customer's, or changed nothing because already friends / already requested; `/friend/request` returns it too); blocked 403 `{status: "blocked"}`.
  - `POST /friend/requests`: pending requests → `{received: [...], sent: [...]}` (each `{uid, name, avatar, message, time}`, newest first). `received` comes from `getFriendRecommendations` (`recommType` 2), including requests that arrived while the bot was down.
  - `POST /friends {refresh?}`: every friend of the account (`getAllFriends`) → `{friends: [{uid, name, avatar, phone}], cached_at}` (by name; deactivated and blocked users left out; `phone` only when that user shares it). Cached for 5 minutes unless `refresh: true`.
  - `POST /friend/reject {uid}` (decline a request from the customer), `POST /friend/undo {uid}` (withdraw ours) → `{ok: true}`.
  - For 2 minutes after the bot creates / edits / removes a reminder in a thread, Zalo's reminder notices echoed to that same account (card, "… changed / deleted the reminder") are dropped: the gateway already recorded a `📅 …` line. Notices from the customer still become notes.
  - `POST /reminder/list {thread_id}` → `{reminders: [{reminder_id, title, emoji, start_time, repeat, creator_uid, created_at}]}` (earliest first, including the customer's own). `POST /reminder/edit {thread_id, reminder_id, title, start_time, emoji?, repeat?}`: Zalo overwrites every field, so the bot always sends all of them (⏰ when no emoji). `POST /reminder/remove {thread_id, reminder_id}`.
  - `POST /seen {thread_id, is_group?}`: marks the customer's last message as seen (the bot keeps the raw message, `sendSeenEvent`) → `{seen: true}`; `{seen: false}` when no message arrived since the bot started. `POST /typing {thread_id, is_group?}`: "typing" indicator.
  - `POST /card {thread_id, user_id | phone, is_group?}`: sends a Zalo contact card (`sendCard`) for a uid (name from `getUserInfo`) or a phone number (looked up with `findUser`) → `{message_id, uid, name}`. `POST /link {thread_id, url, text?, is_group?}`: sends a link with preview (`sendLink`, http/https only) → `{message_id}`. The bot remembers `message_id` so the echo does not become an "owner replied" note.
- Call control events (`act_type: "voip"`: `cancel`, `answer`, `answer_ack`, `end_call`...) are only logged as one `[voip]` line with ids, status and key names (no relay addresses or sessions). A web session never receives call invites (tested 2026-11-10).

### Account management (/accounts)

With the gateway enabled, the bot's HTTP server (same `GATEWAY_TOKEN` as `/send`) also serves routes for the Libredesk **Channel accounts** page (called by the gateway, never exposed to browsers):

| Route | Action |
|---|---|
| `GET /accounts` | Accounts: `name`, `state` (`starting`, `running`, `retrying`, `dropped`, `stopped`), `profile` (`uid`, `displayName`, `avatar`), `error` (last error: `session_expired` when Zalo rejects the credentials, scan a QR again; `connection` otherwise; on expiry `message` adds "Nguyên nhân: …" with the Zalo error code), `history` (connection history, newest first: `at`, `kind` `connected`/`manual`/`network`/`disconnected`/`platform`/`session_expired`, `message`, `count`/`last_at`; close code 1006 = network, 3000 = duplicate Zalo Web/PC connection, 3003 = kicked by Zalo; the watchdog cutting a silent socket is `network`; saved in `<account>/history.json` 0600, at most 30 entries), current sign-in session |
| `POST /accounts/<name>/login` | Start a QR sign-in inside the bot (up to `MAX_QR` codes). One account is one Zalo user: the uid is bound in `<account>/owner.json` (written the first time the account runs); scanning with another Zalo user ends in `error` and keeps the old credentials. To switch users remove the account and add it again |
| `GET /accounts/<name>/login` | Status: `qr` (with a `data:image/png` image), `scanned`, `confirming`, `success`, `error` |
| `POST /accounts/<name>/restart` | Reconnect |
| `POST /accounts/<name>/history-probe?days=14` / `GET` | Dry run of `syncMessages` on the bot's session: numbers only (conversations, messages, types), no content |
| `POST /accounts/<name>/history-import?days=14&scope=user` | Import history into omi (below). `days` 1..90 (default 14), `scope` `user` (1-1 only, default) or `all` (adds groups); invalid values give 400. The account must be running (409), one run at a time, never together with `history-probe` (409) |
| `GET /accounts/<name>/history-import` | Status: `status` (`idle`, `waiting_phone`, `syncing`, `sending`, `done`, `error`), `progress`, `summary`, `error` |
| `DELETE /accounts/<name>` | Stop and delete the account directory, with the account's remembered messages in `recent-messages.json` and its trace file. A pending QR login scanned afterwards is dropped and doesn't recreate the account |

A successful sign-in writes `credentials.json` (0600) and starts the account right away, no restart needed. In gateway mode the bot also starts with no accounts so they can be added from the UI; standalone (no gateway) still needs at least one account.

### Importing Zalo history into omi (historyimport.mjs)

`POST /accounts/<name>/history-import` runs `api.syncMessages` (Zalo's "Sync messages" from the phone) on **the bot's own session** (a second session would kick the bot's) for the last `days` days. The phone must be online and the owner confirms in the Zalo app (`waiting_phone`). After the sync (`syncing`) each conversation is sent (`sending`) to the gateway `POST {GATEWAY_URL}/v1/history` (Bearer `GATEWAY_TOKEN`), one after another, at most 300 messages per request, oldest first; 120 s timeout per request, retried after 2 then 5 s on network errors / 429 / 5xx (the gateway dedupes by `id`). Other 4xx record an error for that conversation and go on; 404 (gateway without the route), 401/403 stop the run with `error`. `summary`: `threads_total`, `threads_sent`, `messages_sent`, `imported`/`skipped` (from the gateway), `threads_skipped` (`unresolved`, `group`, `empty`), `skipped_by_kind` (`system`, `empty`, `no_id`), `sync_errors`, `errors` (`thread_id`, error; up to 20). Logs and status never contain message text.

Payload: `{channel: "zalo", account, thread: {thread_id, is_group, name, avatar, avatar_parts? (groups without their own picture: up to 4 member pictures)}, messages: [{id, ts, from_me, sender_id, sender_name, sender_avatar? (group members only), kind, text, files: [{url, name, mime}], quote?: {text, sender_name}}]}`; `kind` is `text|photo|file|sticker|link|call|contact|other`, `id` is `msgId` or `cli:<cliMsgId>` when `msgId` is `"0"`, `sender_name` is `Chủ tài khoản` when `from_me`. The gateway answers 200 `{"imported": N, "skipped": M}`, errors `{"error": "..."}`. Files are sent as **Zalo CDN URLs** (the gateway downloads them; live messages send base64) and those links expire, so the gateway should fetch them right away. The `msgType` mapping, name resolution (`getUserInfo` / `getGroupInfo`, 50 ids per call, best effort) and quote handling are described in the Vietnamese README.

### Rich content and events

`content.mjs` (pure functions) turns each message type into something Libredesk can show, based on real payloads captured from Zalo:

-   Stickers: the image is looked up through `getStickersDetail` and sent as an image attachment; doodles are downloaded from `href`.
-   Links (`chat.recommended`/`recommened.link`), contact cards (`recommened.user`), polls (`group.poll`), locations (`chat.location.new`) and to-dos (`chat.todo`): text with an icon. Polls also look up `getPollDetail`: a new poll lists its options, a vote shows what the voter chose and the current counts (only the question if the lookup fails).
-   Quotes (`data.quote`): sent as the `quote` field, `Name: text`.
-   Videos (`chat.video.msg`): the mp4 is attached with a `🎬 Video · m:ss` line (duration from `params`); the caption (`title`) is kept. The patched Libredesk UI (`omnichannel/libredesk-ui`) plays videos inline.
-   Avatars: `thread_avatar` is the group's `fullAvt`/`avt` (`getGroupInfo`) or the person's `avatar` (`getUserInfo`), cached for 6 hours; group messages also send the sender's `sender_avatar`. A group without its own picture (empty `fullAvt`/`avt`) sends an empty `thread_avatar` plus `thread_avatar_parts`: up to 4 https `avatar`s from `currentMems` (the account itself left out, active members first, in Zalo's order) for the gateway to compose a grid picture like the Zalo apps; history import sends the same as `thread.avatar_parts`.
-   `undo`, `reaction` and `group_event` go to `POST /v1/event` and become private notes; the recalled/reacted message text comes from a cache of about the last 4096 messages across accounts (key `account:cliMsgId`), saved to `ZALO_RECENT_FILE` (default `/data/recent-messages.json`, mode 0600) so it survives restarts. A reaction note names who reacted (looked up with `getUserInfo` by `uidFrom`, since the event usually has no `dName`), names the sender of the message in groups and shows files briefly (`🖼️ Ảnh`, `📎 file name`, `🎬 Video`); removing a reaction becomes "Bỏ cảm xúc". The event also carries `target_ids` (gMsgID, cMsgID), `reactor_id` (uidFrom, `self` for the account owner) and `reaction` (emoji, empty when removed) so the gateway can attach it to the right Libredesk message; then no note is written.
-   `group_event` also records group setting changes (diffed against the last setting the bot saw: `Khoá tạo bình chọn: bật`), group picture changes, join requests and reminder accept/reject; name/picture changes clear the cache so the next message refreshes name/avatar. Notes, reminders and pinned notes are skipped because Zalo already sends a `webchat` system message (shown as `ℹ️ Thông báo`).
-   `chat.ecard` cards are always made by Zalo, so they become notes, not customer messages: a new reminder card becomes one note (title, date and time, `Người tạo`) and the matching `webchat` message "… tạo nhắc hẹn mới …" is dropped; the friend card becomes `🤝 X đã trở thành bạn bè`.
-   File types come from the first bytes, not the header: Zalo's GIF CDN sends GIF files as `image/jpeg`, and drawings named `.jpg` are PNG.
-   `friend_event`: a friend request from someone else becomes a **customer message** `🤝 Lời mời kết bạn «greeting»` (opens a new conversation, deduped per day); friend removed, block/unblock and undone/rejected requests become `friend_event` notes when a conversation exists (on acceptance Zalo itself sends "Bạn vừa kết bạn với ...", shown as an ℹ️ note). Tested live between the two test accounts. zca-js sets a request's `threadId` to `toUid` (possibly ourselves), so the bot takes the other side.
-   The bot enables `selfListen` to see messages the owner sends from a phone or another app (`owner_message` notes); messages the bot itself sent through `/send` are recognised by the returned `msgId` or by matching text within 60 seconds and skipped.
-   Messages missed while the bot was down (restart, network loss): each account stores the last handled message (1-1 and group) in `catchup.json`; after every connect the bot calls `requestOldMessages` and forwards only messages newer than that mark, oldest first (recalled old messages become recall notes), logging `Lấy lại N tin bị lỡ khi bot không chạy.`. The first run (no mark yet) does not replay history. The gateway also dedupes by message ID.
-   zca-js `getGroupChatHistory` currently returns 404, so it is not used.

## 🩺 Healthcheck and resources

-   The image ships a `HEALTHCHECK` with the gateway-mode rule (used by the per-account containers on omi hosts); compose may override it, and containers running `login.mjs` disable it.
-   Each account's state (`starting`, `running`, `retrying`, `dropped`) is written to `ZALO_HEALTH_FILE`; standalone: the container is `healthy` when every account is `running`; gateway mode: zero accounts is still `healthy`, it passes when no account is `starting`/`retrying`/`dropped`. `ZALO_HEALTH_FILE` defaults to `/tmp/zalo-health.json`. The healthcheck uses `grep` so it does not start an extra Node process every minute.
-   A failing account retries with backoff (30 seconds, doubling). Only a really expired session (Zalo rejects the credentials) stops after 2 attempts; network loss is retried forever, at most every 2 minutes, so the account reconnects once the network is back. A socket that dies without a close (network lost mid-connection) is caught by a watchdog: no frame for `ZALO_WATCHDOG_STALE_MS` (default 360000 = 6 minutes, Zalo answers its app ping about every 3 minutes; set `0` to turn it off) and it is cut and reconnected. `ZALO_WATCHDOG_OBSERVE=1` only logs the longest silence every 15 seconds, to measure before changing the threshold; when every account is dropped the process keeps running so broken sign-ins are not repeated.
-   `BOT_ACCOUNT=<name>`: single-account mode (omi, one container and one volume per account, D28). The bot runs only this account, `GET /accounts` lists only it (even before it signs in), and any call for another account gets 404. Empty: every account in `ZALO_ACCOUNTS_DIR`, as before.
-   `ZALO_CALL_EVENTS_URL` (e.g. `http://zalo-call:7009/call/event`): forwards call (voip) events of the accounts with calls turned on in the Channel accounts page to zalo-call. Empty: nothing is forwarded, and other accounts never leave the bot.
-   `ZALO_TRACE=shop1,acc2` writes the raw event payloads (`message`, `old_messages`, `undo`, `reaction`, `group_event`, `friend_event`) of those accounts to `<ZALO_ACCOUNTS_DIR>/../trace/<account>.jsonl` (mode 0600, stops at 20 MiB) to read the shape of new message types. The file holds message content: enable it only for test accounts, then turn it off and delete the file.
-   Measured at idle: one account ~27 MiB, each extra account ~8-10 MiB; the login page ~30 MiB. Image 172 MB.

## 🧪 Tests

```bash
docker compose build
docker run --rm -v "$PWD":/app/deploy:ro --entrypoint node zalo-bot --test deploy/tests/deploy.test.mjs
```

## 🔄 Syncing with upstream

The shared process for every fork in the omnichannel system (separate branch, checks, canary, re-pinning, known traps): `omnichannel/docs/UPSTREAM.md`.

```bash
git fetch upstream && git merge upstream/main
cd deploy && docker compose build && docker compose up -d
```

The fork only adds `deploy/`, so merges do not conflict. Upstream APIs the deployment uses (check them when merging upstream): `Zalo` (`login`, `loginQR`), `LoginQRCallbackEventType` (imported from `dist/apis/loginQR.js`), `ThreadType`, `api.listener` (events `connected`, `disconnected`, `closed`, `error`, `message`, `undo`, `reaction`, `typing`, `seen_messages`, `group_event`, `friend_event`, `old_messages`, `cipher_key`; `requestOldMessages`), `api.sendMessage`, `api.sendVoice`, `api.sendVideo`, `api.acceptFriendRequest`, `api.uploadAttachment`, `api.addReaction`, `api.undo`, `api.findUser`, `api.getUserInfo`, `api.getGroupInfo`, `api.getStickersDetail`, `api.fetchAccountInfo`, `api.getOwnId`, `api.getContext`, `api.syncMessages`.

Other environment variables: `LOGIN_PORT` (6081), `ZALO_ACCOUNTS_DIR` (`/data/accounts`), `BOT_PREFIX` (`/`), `BOT_CPUS`/`BOT_MEMORY_LIMIT` (standalone compose).
