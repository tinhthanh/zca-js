# zca-js - Triển khai bằng Docker (fork)

[English](README_EN.md)

Phần riêng của fork: đăng nhập Zalo bằng QR qua trang web nhỏ, chạy bot nhiều tài khoản trong một tiến trình Node và (tuỳ chọn) nối với omnichannel gateway. Mọi thứ nằm trong `deploy/`, không sửa file nào của upstream.

## 📂 Cấu trúc

```text
deploy/
├── docker-compose.yml          # chạy riêng: project "zalo-bot", volume zalo-data
├── Dockerfile                  # build dist/ từ source TypeScript, runtime node:22-alpine
├── Dockerfile.dockerignore     # ignore file riêng (BuildKit)
├── common.mjs                  # đường dẫn tài khoản, ghi JSON atomically (0600)
├── login.mjs                   # đăng nhập QR tại http://localhost:6081
├── bot.mjs                     # bot nhiều tài khoản, healthcheck, thử lại có giới hạn
├── gateway.mjs                 # nối omnichannel gateway (khi có GATEWAY_URL)
├── catchup.mjs                 # lấy lại tin bị lỡ khi bot không chạy
├── accounts.mjs                # /accounts: đăng nhập QR trong bot, kết nối lại, gỡ
├── content.mjs                 # chuyển từng loại tin Zalo thành nội dung Libredesk (hàm thuần)
├── watchdog.mjs                # cắt socket im lặng quá ZALO_WATCHDOG_STALE_MS
├── history.mjs                 # lịch sử kết nối từng tài khoản (history.json)
├── call.mjs                    # chuyển sự kiện gọi điện sang zalo-call (ZALO_CALL_EVENTS_URL)
├── trace.mjs                   # ghi payload gốc của tài khoản thử (ZALO_TRACE)
├── directory.mjs               # danh bạ Zalo: số -> uid đã biết, lượt tìm số, bạn bè (xem "Danh bạ Zalo")
├── syncprobe.mjs               # đo thử "Đồng bộ tin nhắn" (syncMessages), chỉ số liệu
├── historyimport.mjs           # nhập lịch sử Zalo vào omi (syncMessages -> POST /v1/history)
└── tests/deploy.test.mjs       # node:test
```

## 🚀 Chạy riêng

```bash
cd deploy
docker compose up -d --build     # login hiển thị QR tại http://localhost:6081, quét bằng app Zalo
ACCOUNT=acc2 docker compose run --rm --service-ports login   # thêm tài khoản
docker compose restart bot
```

-   `login` lưu `cookie`, `imei`, `userAgent` vào `/data/accounts/<ACCOUNT>/credentials.json` (quyền `0600`, thư mục `0700`) rồi tự dừng. Mỗi mã QR sống khoảng 100 giây; trang tự tạo mã mới tối đa `MAX_QR` lần (mặc định 5). Đăng nhập lại: thêm `FORCE_LOGIN=1`.
-   `bot` đăng nhập lại bằng credentials đã lưu, không cần quét QR. Lệnh thử: `/ping`, `/id`, `/help`.
-   Mỗi tài khoản chỉ chạy được một listener web; mở Zalo Web trên trình duyệt khi bot đang chạy sẽ ngắt listener của bot.

## 🔗 Chế độ omnichannel

Đặt `GATEWAY_URL` và `GATEWAY_TOKEN` (ít nhất 32 ký tự): mọi tin khách được chuyển tới gateway (`POST /v1/inbound`), bot mở `POST /send` tại `BOT_HTTP_PORT` (mặc định 7001) để nhận tin nhân viên trả lời, và lệnh `/ping`... bị tắt (`BOT_COMMANDS=1` để bật lại). Nhóm được gửi kèm tên nhóm (`getGroupInfo`, có cache). Ảnh, file, video, voice, GIF được tải từ CDN của Zalo (tối đa `GATEWAY_MAX_FILE_MB`, mặc định 20 MiB) và gửi kèm base64; sticker và link chỉ thành dòng mô tả. Tệp không tải được (lỗi, quá giới hạn) thành nhãn `🖼️ Ảnh: chú thích`, `📎 tên tệp`, `🎬 Video`, `🎤 Tin thoại`, `🧩 Sticker` kèm link gốc của Zalo, không còn `[chat.photo] URL`. Tệp vượt giới hạn còn ghi kích thước và lý do, vd. `📎 Recording.mp4 (26,6 MB)` rồi dòng `⚠️ Tệp lớn hơn giới hạn 20 MB nên không lưu được vào hộp thư. Mở link bên dưới sớm (link Zalo sẽ hết hạn) hoặc xem trên Zalo.` File nhân viên gửi đi bằng `sendMessage` với `{data, filename, metadata}`; kích thước ảnh PNG/JPEG/GIF/WebP được đọc từ header nên không cần `sharp`. Khi mỗi tài khoản kết nối, bot gọi `POST /v1/register` để gateway tạo inbox sớm (lỗi thì gateway tạo ở tin đầu tiên). Lỗi `ZaloApiError` có mã (Zalo từ chối hẳn) trả 422 `{"error": "Zalo từ chối: <câu của Zalo> (mã N).", "code": N}` để gateway không thử lại và hiện lý do cho nhân viên (vd. khách chặn tin người lạ); lỗi khác trả 502 `{"error": "Không gửi được qua Zalo: ..."}` (gateway thử lại, hết lượt thì ghi lý do này). Stack đầy đủ nằm ở repo `omnichannel`.

### Trích dẫn và thu hồi tin nhân viên

- `POST /send` nhận thêm `reply_to` (msgId tin khách): bot nhớ dữ liệu 2048 tin khách gần nhất để gửi trích dẫn thật (`sendMessage({msg, quote})`, chỉ tin chữ). Trả về `{"ok": true, "message_ids": [...]}`.
- Tệp `audio/*` trong `attachments` được gửi thành **tin thoại** Zalo (`uploadAttachment` lấy URL rồi `sendVoice`); gửi thoại lỗi thì gửi lại dạng tệp để khách vẫn nhận được. Tệp `video/mp4` được gửi thành **tin video** (phát ngay trong chat): tải video và một ảnh thu nhỏ một màu lên (`uploadAttachment`), rồi `sendVideo` kèm thời lượng và kích thước đọc từ `mvhd`/`tkhd`; lỗi thì gửi dạng tệp. Tệp khác và chữ đi qua `sendMessage` như cũ.
- `POST /react {account, thread_id, is_group, message_id, emoji}`: nhân viên thả cảm xúc lên tin khách bằng `api.addReaction` (❤️ 👍 😆 😮 😢 😡; `emoji` rỗng là bỏ). Cần `msgId` và `cliMsgId` của tin gốc, lấy từ bộ nhớ tin (lưu xuống đĩa nên còn sau khi khởi động lại); không còn nhớ thì trả 409.
- `POST /recall {account, thread_id, is_group, message_ids}`: `api.undo` cần cả `cliMsgId`, lấy từ tin bot tự nghe lại (selfListen); chưa nghe lại thì trả 409. Sự kiện `undo` của chính tin đó không ghi chú lặp (gateway đã ghi).

### Trạng thái khách và nhắn trước

- `typing` và `seen_messages` của khách → `POST /v1/presence` (`typing`, `read` kèm msgId); "đang soạn" gửi tối đa 3 giây/lần mỗi hội thoại.
- `POST /resolve {account, to, purpose?}`: số điện thoại (`0…`, `+84…`, có dấu cách) → uid qua **danh bạ Zalo** (bên dưới; chỉ gọi `findUser` khi chưa biết) → `{thread_id, name, avatar, source}` (`source`: `table` | `friends` | `zalo`) cho Gọi mới, nhắn khách mới, omi outreach. `purpose`: `interactive` (mặc định) | `outreach`. Lỗi là JSON `{code, error}`: 400 `invalid_phone`; 404 `no_zalo` (câu `Không tìm thấy…`); 429 `search_limited` / `budget_exhausted` kèm `reason` (`paused` | `gap` | `exhausted`) và `retry_after` (ms epoch); 502 lỗi Zalo khác (`code` thô) hay mạng (`code: null`). Trước đây lỗi có mã của Zalo (kể cả bị giới hạn) đều thành 404.
- `POST /call/signal {account, path, params, with_imei}`: lệnh báo hiệu cuộc gọi cho `zalo-call` (omnichannel `docs/plan-zalo-call.md`). Bot mã hoá `params` bằng khoá phiên rồi gọi `GET <voice_call>/api/voicecall/<path>`, trả `{ok, data}` đã giải mã; `with_imei: true` thì thêm `imei` của phiên. Chỉ nhận `path` trong danh sách (`requestcall`, `request`, `ringring`, `answer`, `answerack`, `cancel`, `endcall`, `logendcall`, `conf`) và tài khoản đã bật gọi điện trên trang Tài khoản kênh (bot hỏi gateway `GET /v1/calls/accounts`, nhớ 30 giây; tài khoản khác trả 403, mặc định tắt hết). Lỗi Zalo trả 422, lỗi mạng 502. Cookie và khoá không rời bot: mở phiên Zalo thứ hai sẽ làm phiên này chết.
- `POST /friend/accept {account, user_id}`: chấp nhận lời mời kết bạn của `user_id` bằng chính phiên của bot (`acceptFriendRequest`), không cần mở Zalo của tài khoản đó trên điện thoại. Dùng khi hai tài khoản mất kết bạn và Zalo từ chối cuộc gọi giữa người lạ (`status=7`). `user_id` sai dạng trả 400, Zalo từ chối 422, lỗi mạng 502.
- `POST /friend/request {account, phone, message}` (omi outreach): kết bạn với khách theo số điện thoại. Bot tự đổi số về `84…` (không phụ thuộc ngôn ngữ phiên), đổi ra uid qua danh bạ Zalo (`purpose` mặc định `outreach`), xem `getFriendRequestStatus` rồi mới `sendFriendRequest(message, uid)`. Trả JSON `{status, ...}`:
  - 200 `{status: "friend" | "sent", uid, global_id, name, avatar}`: đã là bạn (`is_friend`, mã `225`, `222`), khách đã mời mình (`is_requesting`, bot chấp nhận luôn), hoặc đã gửi lời mời (kể cả `is_requested` từ trước). `uid` khác nhau theo tài khoản xem, `global_id` giống nhau.
  - 422 `{status: "invalid_phone", code?: 219}`; 404 `{status: "not_found"}` (số không có Zalo: zca-js nuốt mã `216`); 403 `{status: "blocked", code: 215}`.
  - 429 `{status: "limited", code: "search_limited" | "budget_exhausted", reason, retry_after}`: chưa tìm số được (Zalo đang giới hạn, hết lượt trong ngày, chờ giãn cách); omi-api coi 429 là bị giới hạn.
  - 502 `{status: "error", code, error}`: lỗi Zalo khác giữ **mã thô** (`code`), lỗi mạng `code: null`. Tài khoản không chạy trên bot: 404 `{status: "error"}`. Log chỉ ghi số đã che.
- `POST /friend/status {account, uid}` (omi outreach, Gọi mới): kết quả nhớ 2 phút (`ZALO_FRIEND_STATUS_TTL_MS`), xoá ngay khi có sự kiện kết bạn hay bot vừa kết bạn / đồng ý / từ chối / thu hồi với người đó. Chỉ xem quan hệ bạn bè với khách `uid` (`getFriendRequestStatus`), không gửi lời mời, không tra số. 200 `{status: "friend" | "requested" | "requesting" | "none", uid}`: đã là bạn, mình đã mời khách, khách đã mời mình, chưa gì. `uid` không phải 5-25 chữ số: 400 `{error}`. Tài khoản không chạy trên bot: 404 `{status: "error", code: null, error}`. Lỗi Zalo: 502 `{status: "error", code, error}` (mã thô, lỗi mạng `code: null`).
- `POST /reminder {account, thread_id, title, start_time, emoji?, repeat?}`: nhắc hẹn 1-1 với khách (`createReminder`, `start_time` là ms epoch, `repeat` 0 không lặp, 1 ngày, 2 tuần, 3 tháng) → 200 `{reminder_id}`; đầu vào sai 400 `{error}`; lỗi Zalo 502 `{code, error}` (mã thô, lỗi mạng `code: null`).
- Thao tác theo hội thoại cho hộp thư (`actions.mjs`, cùng token, `{account, ...}`; đầu vào sai 400 `{error}`, tài khoản không chạy trên bot 404, lỗi Zalo 502 `{code, error}`):
  - `POST /friend/request-uid {uid, message?}`: kết bạn với khách đã biết uid (như `/friend/request` nhưng không tra số) → `{status: "friend" | "sent", action: "sent" | "accepted" | "none", uid}` (`action`: lần gọi này vừa gửi lời mời, vừa đồng ý lời mời của khách, hay không đổi gì vì đã là bạn / đã mời; `/friend/request` cũng trả trường này); khách chặn 403 `{status: "blocked"}`.
  - `POST /friend/requests`: lời mời đang chờ → `{received: [...], sent: [...]}` (mỗi mục `{uid, name, avatar, message, time}`, mới nhất trước). `received` lấy từ `getFriendRecommendations` (`recommType` 2), gồm cả lời mời đến lúc bot tắt.
  - `POST /friends {refresh?}`: mọi bạn bè của tài khoản (`getAllFriends`) → `{friends: [{uid, name, avatar, phone}], cached_at}` (theo tên; bỏ tài khoản không còn dùng và người đã chặn; `phone` chỉ có khi người đó cho xem). Dùng lại kết quả trong 5 phút (`ZALO_FRIENDS_CACHE_MS`); `refresh: true` chỉ tải lại thật khi lần tải trước đã qua 1 phút (`ZALO_FRIENDS_REFRESH_MS`), nhiều yêu cầu cùng lúc dùng chung một lần `getAllFriends`. Sự kiện kết bạn: bạn mới thì lần mở sau tải lại, huỷ kết bạn / chặn thì bỏ khỏi danh sách đang giữ. Số của bạn bè nạp vào danh bạ.
  - `POST /friend/reject {uid}` (từ chối lời mời khách gửi), `POST /friend/undo {uid}` (thu hồi lời mời đã gửi) → `{ok: true}`.
  - Sau khi bot tạo / sửa / xoá nhắc hẹn trong một thread, thông báo nhắc hẹn Zalo gửi lại cho chính tài khoản đó trong 2 phút (thẻ, "… đổi thời gian / xóa nhắc hẹn") bị bỏ qua: gateway đã ghi dòng `📅 …`. Thông báo của khách vẫn thành ghi chú.
  - `POST /reminder/list {thread_id}` → `{reminders: [{reminder_id, title, emoji, start_time, repeat, creator_uid, created_at}]}` (sớm nhất trước, cả nhắc hẹn khách tạo). `POST /reminder/edit {thread_id, reminder_id, title, start_time, emoji?, repeat?}`: Zalo ghi đè mọi trường, nên bot luôn gửi đủ (thiếu emoji thì ⏰). `POST /reminder/remove {thread_id, reminder_id}`.
  - `POST /seen {thread_id, is_group?}`: báo "đã xem" tin cuối của khách (bot nhớ nguyên tin, `sendSeenEvent`) → `{seen: true}`; chưa có tin nào từ lúc bot chạy thì `{seen: false}`. `POST /typing {thread_id, is_group?}`: báo "đang soạn tin".
  - `POST /card {thread_id, user_id | phone, is_group?}`: gửi danh thiếp Zalo (`sendCard`) của uid (tên tra bằng `getUserInfo`) hoặc của số điện thoại (đổi ra uid qua danh bạ Zalo, `purpose` mặc định `interactive`; chưa tìm số được thì 429 như `/resolve`) → `{message_id, uid, name}`. `POST /link {thread_id, url, text?, is_group?}`: gửi link có xem trước (`sendLink`, chỉ http/https) → `{message_id}`. Bot nhớ `message_id` để tin vọng lại không thành ghi chú "chủ tài khoản tự gửi".
- Sự kiện điều khiển cuộc gọi (`act_type: "voip"`: `cancel`, `answer`, `answer_ack`, `end_call`...) hiện chỉ ghi một dòng log `[voip]` gồm id, trạng thái và tên khoá (không ghi địa chỉ relay, session). Phiên Web không bao giờ nhận lời mời gọi (thử 10/11/2026).

### Danh bạ Zalo (directory.mjs)

Mọi lần đổi số điện thoại ra uid (`/resolve`, `/friend/request`, `/card` theo số) đi qua danh bạ của tài khoản để không tốn lượt tìm số của Zalo (`findUser`) khi đã biết, và không vượt giới hạn khi phải tìm.

- **Nguồn tra theo thứ tự**: bảng đã lưu → danh sách bạn bè đã tải (có số) → `findUser`. Thêm nguồn (vd. danh bạ chi nhánh) bằng `directory.use({name, lookup})`, mặc định chạy trước `findUser`. Hai lần tra cùng số cùng lúc chỉ gọi Zalo một lần.
- **Bảng** theo tài khoản: số → `{state: found | not_found | invalid, uid, name, avatar}`. Nhớ số ra uid 90 ngày (`ZALO_DIRECTORY_FOUND_TTL_MS`), số không có Zalo 30 ngày (`ZALO_DIRECTORY_NOT_FOUND_TTL_MS`), số sai (mã 219) 30 ngày (`ZALO_DIRECTORY_INVALID_TTL_MS`); lỗi khác không nhớ. Tối đa `ZALO_DIRECTORY_MAX_ENTRIES` (50.000) mục, quá thì bỏ mục cũ nhất.
- **Lượt tìm số** mỗi tài khoản, mỗi ngày (0h giờ Việt Nam, `ZALO_SEARCH_UTC_OFFSET_MINUTES`=420): tổng `ZALO_SEARCH_PER_DAY` (40), chia theo mục đích `purpose`:

  | Mục đích | Lượt/ngày | Giãn cách | Chờ tối đa |
  |---|---|---|---|
  | `interactive` (nhân viên tra trên giao diện, mặc định) | `ZALO_SEARCH_INTERACTIVE_PER_DAY` 15 | `_GAP_MS` 3000 | `_WAIT_MS` 5000 |
  | `outreach` (omi tự kết bạn / nhắc hẹn; omi-api đã tự giãn cách) | `ZALO_SEARCH_OUTREACH_PER_DAY` 25 | 0 | 0 |

  Tới lượt trong khoảng "chờ tối đa" thì bot chờ rồi tìm; xa hơn thì trả 429 `reason: gap`. Hết lượt: 429 `budget_exhausted`, `retry_after` là 0h hôm sau. Mục đích mới: thêm một dòng ở `DEFAULT_PURPOSES`.
- **Zalo báo giới hạn** (mã trong `ZALO_SEARCH_LIMIT_CODES`, hay thông báo có "limit", "quá nhiều", "too many", "giới hạn"): dừng mọi lần tìm số của tài khoản `ZALO_SEARCH_PAUSE_MS` (1 giờ), trả 429 `reason: paused`.
- `POST /directory/budget {account}` → `{used, limit, remaining, purposes: {<mục đích>: {used, limit, remaining}}, paused_until, last_limit, resets_at}`.
- Bảng và lượt đã dùng lưu ở `ZALO_DIRECTORY_FILE` (mặc định `<ZALO_ACCOUNTS_DIR>/../zalo-directory.json`, quyền 0600; ghi sau 5 giây và khi tắt bot), còn sau khi bot khởi động lại. Gỡ tài khoản thì xoá phần của tài khoản đó.

### Quản lý tài khoản (/accounts)

Khi bật gateway, server HTTP của bot (cùng `GATEWAY_TOKEN` với `/send`) có thêm các route cho trang **Channel accounts** của Libredesk (gateway gọi, không mở trực tiếp cho trình duyệt):

| Route | Việc |
|---|---|
| `GET /accounts` | Danh sách tài khoản: `name`, `state` (`starting`, `running`, `retrying`, `dropped`, `stopped`), `profile` (`uid`, `displayName`, `avatar`), `error` (lỗi gần nhất: `session_expired` khi Zalo từ chối credentials, cần quét QR lại; `connection` cho lỗi khác; hết phiên thì `message` kèm "Nguyên nhân: …" và mã lỗi Zalo), `history` (lịch sử kết nối, mới nhất trước: `at`, `kind` `connected`/`manual`/`network`/`disconnected`/`platform`/`session_expired`, `message`, `count`/`last_at`; mã đóng 1006 = mạng, 3000 = kết nối trùng Zalo Web/PC, 3003 = Zalo ngắt; watchdog cắt socket im lặng ghi `network`; lưu `<tài khoản>/history.json` 0600, tối đa 30 mốc), phiên đăng nhập đang có |
| `POST /accounts/<tên>/login` | Bắt đầu đăng nhập QR ngay trong bot (tối đa `MAX_QR` mã). Một tài khoản chỉ một Zalo: uid gắn trong `<tài khoản>/owner.json` (ghi lần đầu tài khoản chạy được); quét bằng Zalo khác thì `error`, giữ credentials cũ. Đổi Zalo thì gỡ rồi thêm lại |
| `GET /accounts/<tên>/login` | Trạng thái: `qr` (kèm ảnh `data:image/png`), `scanned`, `confirming`, `success`, `error` |
| `POST /accounts/<tên>/restart` | Kết nối lại |
| `POST /accounts/<tên>/history-probe?days=14` / `GET` | Đo thử `syncMessages` trên phiên của bot: chỉ số liệu (hội thoại, tin, loại tin), không nội dung |
| `POST /accounts/<tên>/history-import?days=14&scope=user` | Nhập lịch sử vào omi (bên dưới). `days` 1..90 (mặc định 14), `scope` `user` (chỉ 1-1, mặc định) hoặc `all` (thêm nhóm); sai thì 400. Tài khoản phải đang chạy (409), một lần mỗi lúc, không chạy cùng `history-probe` (409) |
| `GET /accounts/<tên>/history-import` | Trạng thái: `status` (`idle`, `waiting_phone`, `syncing`, `sending`, `done`, `error`), `progress`, `summary`, `error` |
| `DELETE /accounts/<tên>` | Dừng và xoá thư mục tài khoản, cùng tin đã nhớ của tài khoản trong `recent-messages.json` và file trace. Đăng nhập QR đang chờ mà quét xong sau đó thì bị bỏ, không tạo lại tài khoản |

Đăng nhập thành công thì lưu `credentials.json` (0600) và chạy tài khoản ngay, không cần restart. Bot vẫn khởi động khi chưa có tài khoản nào (chế độ gateway) để thêm từ giao diện; chạy riêng không gateway thì vẫn cần ít nhất một tài khoản.

### Nhập lịch sử Zalo vào omi (historyimport.mjs)

`POST /accounts/<tên>/history-import` chạy `api.syncMessages` ("Đồng bộ tin nhắn" từ điện thoại) trên **chính phiên của bot** (mở phiên thứ hai sẽ đá phiên của bot), lấy `days` ngày gần nhất. Điện thoại phải online và chủ tài khoản bấm xác nhận trong app Zalo (`waiting_phone`). Đồng bộ xong (`syncing`) thì gửi từng hội thoại (`sending`) tới gateway `POST {GATEWAY_URL}/v1/history` (Bearer `GATEWAY_TOKEN`), lần lượt, mỗi request tối đa 300 tin, cũ trước; chờ 120 giây mỗi request, thử lại sau 2 rồi 5 giây khi lỗi mạng / 429 / 5xx (gateway chống trùng theo `id`). 4xx khác thì ghi lỗi của hội thoại đó rồi làm tiếp; 404 (gateway chưa có route), 401/403 thì dừng hẳn với `error`. `summary`: `threads_total`, `threads_sent`, `messages_sent`, `imported`/`skipped` (gateway trả), `threads_skipped` (`unresolved`, `group`, `empty`), `skipped_by_kind` (`system`, `empty`, `no_id`), `sync_errors`, `errors` (`thread_id`, lỗi; tối đa 20). Log và trạng thái không có nội dung tin.

```json
{
  "channel": "zalo",
  "account": "vetgo-test.thanh",
  "thread": {"thread_id": "<uid hoặc id nhóm>", "is_group": false, "name": "<tên>", "avatar": "<https hoặc rỗng>",
             "avatar_parts": ["<ảnh thành viên, chỉ nhóm chưa có ảnh riêng, tối đa 4>"]},
  "messages": [
    {"id": "<msgId hoặc cli:<cliMsgId>>", "ts": 1764124235287, "from_me": false, "sender_id": "<uid>",
     "sender_name": "<tên; Chủ tài khoản khi from_me>", "sender_avatar": "<ảnh thành viên, chỉ tin nhóm>", "kind": "text|photo|file|sticker|link|call|contact|other",
     "text": "<chữ, rỗng với ảnh/tệp không chú thích>", "files": [{"url": "https://...", "name": "", "mime": ""}],
     "quote": {"text": "<chữ tin được trích>", "sender_name": "<người viết>"}}
  ]
}
```

Gateway trả 200 `{"imported": N, "skipped": M}`, lỗi `{"error": "..."}`. `quote` chỉ có khi tin trả lời trích dẫn.

- Bỏ hội thoại không rõ id (`threadId` null), rỗng, và nhóm khi `scope=user`. `from_me`: `uidFrom` là uid của tài khoản (`getOwnId`). `id`: `msgId`, hoặc `cli:<cliMsgId>` khi `msgId` là `"0"`.
- Theo `msgType` của giao thức đồng bộ (chữ dùng lại nhãn của tin trực tiếp trong `content.mjs`): 0 chữ (cả chữ định dạng `rtf`) → `text`; 4 ảnh, 23 GIF → `photo` (tệp từ `href`, chữ là chú thích); 19 tệp → `file` (tên là `title`); 3 video / tin thoại → `file` (`🎬 Video · m:ss` / không chữ); 10 → `sticker` `🧩 Sticker`; 12 thẻ: `recommened.calltime`/`misscall` → `call` (`📞 Cuộc gọi thoại · 1:05`, `📞 Cuộc gọi video nhỡ`), `recommened.link` và 22 → `link` (`🔗 tiêu đề` + link), `recommened.user` → `contact` (`👤 Danh thiếp: tên`); 24 → `other` `💳 Thẻ ngân hàng`; 20 (bình chọn / nhắc hẹn) → `other`; 15 (thông báo hệ thống của Zalo) bị bỏ; loại khác → `other` với chữ nếu có, không thì `[Tin chưa hỗ trợ]`. Content dạng JSON chỉ lấy chữ (`title`, `msg`...), không gửi nguyên JSON. Tin chuyển tiếp có dòng `🔁 Tin được chuyển tiếp`.
- Tệp gửi dạng **URL CDN của Zalo** (gateway tự tải, khác tin trực tiếp gửi base64): link Zalo hết hạn sau một thời gian nên gateway cần tải ngay.
- Tên, avatar: `getUserInfo` (1-1 và người gửi trong nhóm) và `getGroupInfo` (nhóm), mỗi lần 50 id, lỗi thì bỏ qua; 1-1 chưa có tên thì lấy tên khách trong trích dẫn (`fromD`). Trích dẫn không có chữ (tin ảnh, tệp) lấy tóm tắt của tin gốc trong cùng hội thoại (`🖼️ Ảnh`), không có thì `[Tệp đính kèm]`.

### Tin giàu nội dung và sự kiện

`content.mjs` (hàm thuần) chuyển từng loại tin thành dạng Libredesk hiển thị được, dựa trên payload thật ghi lại từ Zalo:

-   Sticker: tra ảnh qua `getStickersDetail` rồi gửi như ảnh đính kèm; doodle tải qua `href`.
-   Link (`chat.recommended`/`recommened.link`), danh thiếp (`recommened.user`), bình chọn (`group.poll`), vị trí (`chat.location.new`), việc cần làm (`chat.todo`): chữ có biểu tượng. Bình chọn tra thêm `getPollDetail`: tạo thì kèm các phương án, bỏ phiếu thì kèm phương án người đó chọn và số phiếu hiện tại (lỗi tra cứu thì chỉ còn câu hỏi).
-   Trích dẫn (`data.quote`): gửi kèm trường `quote` = `Tên: nội dung`.
-   Video (`chat.video.msg`): tải file mp4 kèm dòng `🎬 Video · m:ss` (thời lượng trong `params`); chú thích (`title`) giữ lại. Giao diện Libredesk đã vá (`omnichannel/libredesk-ui`) phát video ngay trong khung chat.
-   Avatar: `thread_avatar` là `fullAvt`/`avt` của nhóm (`getGroupInfo`) hoặc `avatar` của người (`getUserInfo`), nhớ 6 giờ; tin nhóm gửi thêm `sender_avatar` của người gửi. Nhóm chưa có ảnh riêng (`fullAvt`/`avt` rỗng): `thread_avatar` rỗng và thêm `thread_avatar_parts` (tối đa 4 `avatar` https của `currentMems`, bỏ chính tài khoản, ưu tiên thành viên còn hoạt động, theo thứ tự Zalo trả) để gateway ghép thành ảnh lưới như app Zalo; nhập lịch sử gửi như vậy trong `thread.avatar_parts`.
-   `undo`, `reaction`, `group_event`: gửi `POST /v1/event`, thành ghi chú nội bộ; nội dung tin bị thu hồi/được thả cảm xúc lấy từ bộ nhớ khoảng 4096 tin gần nhất của mọi tài khoản (khoá `tài khoản:cliMsgId`), lưu vào `ZALO_RECENT_FILE` (mặc định `/data/recent-messages.json`, quyền 0600) nên còn sau khi khởi động lại. Reaction ghi tên người thả (tra `getUserInfo` theo `uidFrom` vì sự kiện thường không có `dName`), tin được thả kèm người gửi trong nhóm, tệp hiện gọn (`🖼️ Ảnh`, `📎 tên tệp`, `🎬 Video`); bỏ cảm xúc thành "Bỏ cảm xúc". Sự kiện còn gửi `target_ids` (gMsgID, cMsgID), `reactor_id` (uidFrom, `self` cho chủ tài khoản) và `reaction` (emoji, rỗng khi bỏ) để gateway gắn cảm xúc lên đúng tin trong Libredesk; khi đó không có ghi chú.
-   `group_event` còn ghi: đổi cài đặt nhóm (so với lần trước bot thấy: `Khoá tạo bình chọn: bật`), đổi ảnh nhóm, xin vào nhóm, tham gia/từ chối nhắc hẹn; đổi tên/ảnh nhóm xoá cache để tin sau cập nhật tên/avatar. Ghi chú, nhắc hẹn, ghim ghi chú không ghi vì Zalo đã gửi tin hệ thống `webchat` (thành `ℹ️ Thông báo`).
-   Thẻ `chat.ecard` luôn do Zalo tạo nên thành ghi chú, không phải tin khách: thẻ tạo nhắc hẹn thành một ghi chú (tiêu đề, ngày giờ, `Người tạo`) và tin `webchat` "… tạo nhắc hẹn mới …" trùng với nó bị bỏ; thẻ đã kết bạn thành `🤝 X đã trở thành bạn bè`.
-   Loại file lấy theo byte đầu, không theo header: CDN GIF của Zalo trả `image/jpeg` cho file GIF, hình vẽ tên `.jpg` mà là PNG.
-   `friend_event`: lời mời kết bạn từ người khác thành **tin của khách** `🤝 Lời mời kết bạn «lời chào»` (tạo hội thoại mới, chống trùng trong ngày); huỷ kết bạn, chặn/bỏ chặn, thu hồi/từ chối lời mời thành ghi chú `friend_event` nếu đã có hội thoại (kết bạn xong thì Zalo đã tự gửi "Bạn vừa kết bạn với ...", thành ghi chú ℹ️). Đã thử thật giữa hai tài khoản kiểm thử. zca-js đặt `threadId` của lời mời là `toUid` (có thể là chính mình), nên bot lấy phía còn lại.
-   Bot bật `selfListen` để thấy tin chủ tài khoản tự gửi từ điện thoại/ứng dụng khác (ghi chú `owner_message`); tin do bot gửi qua `/send` được nhận ra bằng `msgId` trả về hoặc trùng nội dung trong 60 giây và bỏ qua.
-   Tin bị lỡ khi bot không chạy (khởi động lại, mất mạng): mỗi tài khoản lưu mốc tin cuối (1-1 và nhóm) vào `catchup.json`; sau mỗi lần kết nối bot gọi `requestOldMessages` và chỉ chuyển tin mới hơn mốc, theo thứ tự thời gian (tin cũ bị thu hồi thành ghi chú thu hồi), log `Lấy lại N tin bị lỡ khi bot không chạy.`. Lần chạy đầu (chưa có mốc) không lấy lại lịch sử. Gateway cũng chống trùng theo ID tin.
-   `getGroupChatHistory` của zca-js hiện trả 404 nên không dùng.

## 🩺 Healthcheck và tài nguyên

-   Image có sẵn `HEALTHCHECK` theo cách của chế độ gateway (dùng cho container từng tài khoản trên máy omi); compose có thể ghi đè, container chạy `login.mjs` tắt nó.
-   Trạng thái từng tài khoản (`starting`, `running`, `retrying`, `dropped`) ghi vào `ZALO_HEALTH_FILE`; chạy riêng: container `healthy` khi mọi tài khoản là `running`; chế độ gateway: chưa có tài khoản vẫn `healthy`, không tài khoản nào `starting`/`retrying`/`dropped` là đạt. `ZALO_HEALTH_FILE` mặc định `/tmp/zalo-health.json`. Healthcheck dùng `grep` để không khởi động thêm tiến trình Node mỗi phút.
-   Tài khoản lỗi thử lại với backoff (30 giây, nhân đôi). Chỉ phiên hết hạn thật (Zalo từ chối credentials) mới dừng sau 2 lần; mất mạng thì thử lại mãi, tối đa mỗi 2 phút, có mạng lại là tự kết nối. Socket chết mà không báo đóng (mất mạng giữa chừng) được phát hiện bằng watchdog: không nhận frame nào trong `ZALO_WATCHDOG_STALE_MS` (mặc định 360000 = 6 phút, Zalo trả ping ứng dụng khoảng 3 phút/lần; đặt `0` để tắt) thì cắt và nối lại. `ZALO_WATCHDOG_OBSERVE=1` chỉ ghi khoảng lặng dài nhất mỗi 15 giây để đo trước khi đổi ngưỡng; khi mọi tài khoản bị bỏ, tiến trình vẫn chạy để không lặp lại đăng nhập hỏng.
-   `BOT_ACCOUNT=<tên>`: chế độ một tài khoản (omi, một container và một volume mỗi tài khoản, D28). Bot chỉ chạy tài khoản này, `GET /accounts` chỉ hiện nó (kể cả khi chưa đăng nhập), mọi lệnh cho tài khoản khác trả 404. Trống: mọi tài khoản trong `ZALO_ACCOUNTS_DIR` như trước.
-   `ZALO_CALL_EVENTS_URL` (vd. `http://zalo-call:7009/call/event`): chuyển sự kiện gọi điện (voip) của các tài khoản được bật gọi điện trên trang Tài khoản kênh sang zalo-call. Trống: không chuyển, tài khoản khác không bao giờ rời bot.
-   `ZALO_TRACE=shop1,acc2` ghi nguyên payload sự kiện (`message`, `old_messages`, `undo`, `reaction`, `group_event`, `friend_event`) của các tài khoản đó vào `<ZALO_ACCOUNTS_DIR>/../trace/<tài khoản>.jsonl` (quyền 0600, dừng ở 20 MiB) để đọc cấu trúc loại tin mới. File chứa nội dung tin: chỉ bật cho tài khoản thử, tắt và xoá file sau khi đọc.
-   Đo lúc rảnh: 1 tài khoản ~27 MiB, mỗi tài khoản thêm ~8-10 MiB; trang login ~30 MiB. Image 172 MB.

## 🧪 Test

```bash
docker compose build
docker run --rm -v "$PWD":/app/deploy:ro --entrypoint node zalo-bot --test deploy/tests/deploy.test.mjs
```

## 🔄 Đồng bộ với upstream

Quy trình chung cho mọi fork của hệ thống omnichannel (nhánh riêng, kiểm tra, canary, ghim lại, bẫy đã gặp): `omnichannel/docs/UPSTREAM.md`.

```bash
git fetch upstream && git merge upstream/main
cd deploy && docker compose build && docker compose up -d
```

Fork chỉ thêm `deploy/`, nên merge không conflict. Các API upstream mà deploy dùng (soát khi merge upstream): `Zalo` (`login`, `loginQR`), `LoginQRCallbackEventType` (import từ `dist/apis/loginQR.js`), `ThreadType`, `api.listener` (sự kiện `connected`, `disconnected`, `closed`, `error`, `message`, `undo`, `reaction`, `typing`, `seen_messages`, `group_event`, `friend_event`, `old_messages`, `cipher_key`; `requestOldMessages`), `api.sendMessage`, `api.sendVoice`, `api.sendVideo`, `api.acceptFriendRequest`, `api.uploadAttachment`, `api.addReaction`, `api.undo`, `api.findUser`, `api.getUserInfo`, `api.getGroupInfo`, `api.getStickersDetail`, `api.fetchAccountInfo`, `api.getOwnId`, `api.getContext`, `api.syncMessages`.

Biến môi trường khác: `LOGIN_PORT` (6081), `ZALO_ACCOUNTS_DIR` (`/data/accounts`), `BOT_PREFIX` (`/`), `BOT_CPUS`/`BOT_MEMORY_LIMIT` (compose chạy riêng).
