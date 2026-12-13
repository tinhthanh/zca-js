// Nhập lịch sử Zalo vào omi: chạy api.syncMessages ("Đồng bộ tin nhắn" từ điện thoại) trên chính phiên của bot (mở
// phiên thứ hai sẽ đá phiên của bot, D37), đổi từng tin sang dạng chung rồi gửi gateway POST /v1/history, mỗi hội
// thoại một (hoặc vài) request. Chủ tài khoản phải bấm xác nhận trong app Zalo. Trạng thái và log không có nội dung tin.
import fs from "node:fs";

import { writePrivateJson } from "./common.mjs";
import { callText, describeContent, FORWARDED_LABEL, zinstantCard } from "./content.mjs";
import { cardText, richCardText } from "./cards.mjs";
import { resolveGroupAvatarParts, videoText } from "./gateway.mjs";

const DAY_MS = 24 * 60 * 60 * 1000;
export const HISTORY_MAX_DAYS = 90;
export const HISTORY_DEFAULT_DAYS = 14;
/** Thời gian chờ người dùng bấm "Đồng bộ ngay" trên điện thoại (confirmTimeout mặc định của syncMessages). */
export const HISTORY_CONFIRM_TIMEOUT_MS = 120_000;
/** Kết quả lần nhập gần nhất, trong thư mục tài khoản: còn sau khi bot khởi động lại. */
export const HISTORY_IMPORT_FILE = "history-import.json";
/** Số tin tối đa mỗi request /v1/history (một hội thoại dài thành nhiều request, cũ trước). */
export const HISTORY_CHUNK = 300;
/** Gateway tải tệp theo URL ngay trong request nên cho lâu hơn /v1/inbound (30 giây). */
const HISTORY_TIMEOUT_MS = 120_000;
/** Chờ trước khi thử lại khi mạng lỗi, 429 hay 5xx (gateway chống trùng theo id tin nên gửi lại an toàn). */
export const HISTORY_RETRY_DELAYS_MS = [2_000, 5_000];
const PROFILE_BATCH = 50;
const OWNER = "Chủ tài khoản"; // như ghi chú owner_message của tin trực tiếp
const UNSUPPORTED = "[Tin chưa hỗ trợ]";
const GROUP = 1; // ThreadType.Group

// Nhãn tóm tắt khi tin được trích dẫn không có chữ (như mediaSummary của content.mjs).
const KIND_LABELS = { photo: "🖼️ Ảnh", file: "📎 Tệp", sticker: "🧩 Sticker" };
const AUDIO_TYPES = { aac: "audio/aac", amr: "audio/amr", m4a: "audio/mp4", mp3: "audio/mpeg", ogg: "audio/ogg" };
const FILE_TYPES = {
    pdf: "application/pdf",
    doc: "application/msword",
    docx: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
    xls: "application/vnd.ms-excel",
    xlsx: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
    zip: "application/zip",
    txt: "text/plain",
    mp4: "video/mp4",
    jpg: "image/jpeg",
    jpeg: "image/jpeg",
    png: "image/png",
    ...AUDIO_TYPES,
};

function parseJson(value) {
    if (typeof value !== "string" || !value.trim().startsWith("{")) return null;
    try {
        const parsed = JSON.parse(value);
        return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : null;
    } catch {
        return null;
    }
}

const str = (v) => (typeof v === "string" ? v.trim() : "");
const isUrl = (v) => /^https:\/\//.test(str(v));
const joinLines = (...lines) => lines.filter((l) => typeof l === "string" && l.trim()).join("\n");
const extOf = (name) => (str(name).match(/\.([A-Za-z0-9]{1,8})$/)?.[1] || "").toLowerCase();

function urlName(href) {
    try {
        return decodeURIComponent(new URL(href).pathname.split("/").pop() || "");
    } catch {
        return "";
    }
}

/** Đính kèm có thật đầu tiên (giao thức đồng bộ trả cả phần tử rỗng cho tin chữ). */
function firstAttach(m) {
    return (m.meta?.attachs || []).find((a) => a && (a.href || a.type || a.action || a.params || a.title)) || {};
}

/** Chữ đọc được của content dạng JSON (hiếm): các khoá chữ thường gặp, không bao giờ trả nguyên JSON. */
export function jsonText(content) {
    const obj = parseJson(content);
    if (!obj) return "";
    const params = parseJson(obj.params) || {};
    return joinLines(
        str(obj.title) || str(obj.msg) || str(obj.message) || str(obj.question) || str(params.question),
        str(obj.description),
    );
}

/** Chữ của tin: content là chữ thường, hoặc rút từ JSON. */
function plainText(m) {
    const content = typeof m.content === "string" ? m.content : "";
    if (parseJson(content)) return jsonText(content);
    return content.trim();
}

/** Mã tin để gateway chống trùng: msgId, hoặc `cli:<cliMsgId>` khi điện thoại không có msgId ("0"). */
export function historyMessageId(m) {
    const id = String(m?.msgId ?? "");
    if (id && id !== "0") return id;
    const cli = String(m?.cliMsgId ?? "");
    return cli && cli !== "0" ? `cli:${cli}` : "";
}

/** Tin có đúng một tệp: {url, name, mime}; không có link https thì []. */
function fileOf(href, name, mime) {
    return isUrl(href) ? [{ url: str(href), name: name || "", mime: mime || "" }] : [];
}

/** Video hay tin thoại (msgType 3 dùng chung): nhãn của Zalo nếu có, không thì theo đuôi file và ảnh thu nhỏ. */
function isVoice(a) {
    const label = `${a.type || ""} ${a.action || ""}`.toLowerCase();
    if (label.includes("voice")) return true;
    if (label.includes("video")) return false;
    if (AUDIO_TYPES[extOf(urlName(a.href || ""))]) return true;
    return !a.thumb && !/\.mp4$/i.test(urlName(a.href || ""));
}

/** Tin dạng thẻ chat.recommended của tin trực tiếp, để dùng lại chữ của describeContent. */
const liveCard = (msgType, a) => ({
    data: {
        msgType,
        content: {
            action: a.action,
            title: a.title,
            href: a.href,
            description: a.description,
            params: a.params,
        },
    },
});

/**
 * Một tin đồng bộ (SyncedMessage) -> phần nội dung {kind, text, files} theo hợp đồng /v1/history, hoặc {skip: loại}
 * với tin không chuyển (tin hệ thống). Chữ giống tin trực tiếp (content.mjs) khi đã có nhãn.
 */
export function convertContent(m) {
    const a = firstAttach(m);
    const params = parseJson(a.params) || {};
    const action = str(a.action);
    const caption = str(a.title) && !isUrl(a.title) ? str(a.title) : "";
    switch (Number(m.msgType)) {
        case 0: {
            // Chữ thường; chữ có định dạng (action "rtf") có thể chỉ nằm ở title.
            const text = plainText(m) || (action === "rtf" ? str(a.title) : "");
            return { kind: "text", text, files: [] };
        }
        case 4:
        case 23: {
            // Ảnh (4) và GIF (23): một tệp từ href, chữ là chú thích như tin trực tiếp.
            const files = fileOf(a.href, urlName(a.href));
            const label = Number(m.msgType) === 23 ? "🖼️ GIF" : KIND_LABELS.photo;
            return { kind: "photo", text: files.length ? caption : joinLines(label, caption), files };
        }
        case 19: {
            const name = str(a.title) || urlName(a.href);
            const files = fileOf(a.href, name, FILE_TYPES[extOf(name)]);
            return { kind: "file", text: files.length ? "" : `📎 ${name || "Tệp"}`, files };
        }
        case 3: {
            if (isVoice(a)) {
                const name = urlName(a.href);
                const files = fileOf(a.href, name, AUDIO_TYPES[extOf(name)]);
                return { kind: "file", text: files.length ? "" : "🎤 Tin thoại", files };
            }
            const files = fileOf(a.href, urlName(a.href), "video/mp4");
            return { kind: "file", text: videoText({ data: { msgType: "chat.video.msg", content: a } }), files };
        }
        case 10:
            return {
                kind: "sticker",
                text: describeContent({ data: { msgType: "chat.sticker", content: {} } }),
                files: [],
            };
        case 12:
        case 22: {
            if (/calltime|misscall/.test(action) || params.callId != null) {
                return { kind: "call", text: callText(action, params), files: [] };
            }
            if (action === "recommened.user") {
                const card = describeContent(liveCard("chat.recommended", a));
                return { kind: "contact", text: card, files: [] };
            }
            if (action === "recommened.link" || Number(m.msgType) === 22) {
                const text = describeContent(liveCard("chat.recommended", a));
                return { kind: "link", text: text || plainText(m) || UNSUPPORTED, files: [] };
            }
            return {
                kind: "other",
                text: joinLines(caption, str(a.description)) || plainText(m) || UNSUPPORTED,
                files: [],
            };
        }
        case 15:
            return { skip: "system" };
        case 24: {
            // Như thẻ zinstant của tin trực tiếp; không có nhãn thì "💳 Thẻ ngân hàng" thay cho "Thẻ" chung chung.
            // `card`: chi tiết (ngân hàng, số tài khoản, tiêu đề và giờ nhắc hẹn) điền sau, khi tải được thẻ (fillCards).
            const card = zinstantCard(liveCard("chat.webcontent", { ...a, action: a.action || "zinstant.bankcard" }));
            const text = cardText(card).replace(/^💳 Thẻ(\n|$)/, "💳 Thẻ ngân hàng$1");
            return card.url ? { kind: "other", text, files: [], card } : { kind: "other", text, files: [] };
        }
        case 20:
            return { kind: "other", text: plainText(m) || caption || "📊 Bình chọn / nhắc hẹn", files: [] };
        default:
            return { kind: "other", text: plainText(m) || caption || UNSUPPORTED, files: [] };
    }
}

/** Dòng tóm tắt một tin để làm chữ trích dẫn khi Zalo không gửi chữ của tin gốc (tin có tệp). */
function summaryOf(converted) {
    const text = converted.text || (converted.kind === "file" && converted.files[0]?.name) || "";
    const line = (text || KIND_LABELS[converted.kind] || "").replace(/\s+/g, " ").trim();
    return line.length > 200 ? `${line.slice(0, 199)}…` : line;
}

/**
 * Hội thoại cần nhập: bỏ hội thoại không rõ id, rỗng, và nhóm khi scope khác "all". Trả {threads, skipped}.
 */
export function selectThreads(conversations, scope = "user") {
    const skipped = { unresolved: 0, group: 0, empty: 0 };
    const threads = [];
    for (const c of conversations || []) {
        if (!c?.threadId) skipped.unresolved++;
        else if (Number(c.type) === GROUP && scope !== "all") skipped.group++;
        else if (!c.messages?.length) skipped.empty++;
        else threads.push(c);
    }
    return { threads, skipped };
}

/**
 * Các tin của một hội thoại theo hợp đồng /v1/history, cũ trước. `ownId`: uid của tài khoản (from_me);
 * `nameOf(uid)`: tên đã tra. Trả {messages, skipped: {loại: số}}.
 */
export function convertThread(conversation, { ownId, nameOf = () => "", avatarOf = () => "", isGroup = false }) {
    const own = String(ownId || "");
    const skipped = {};
    const byId = new Map(); // msgId / cliMsgId -> tóm tắt, cho trích dẫn
    const messages = [];
    const sorted = [...(conversation.messages || [])].sort((x, y) => (x.ts || 0) - (y.ts || 0));
    const senderName = (uid) => (uid && own && String(uid) === own ? OWNER : nameOf(uid) || "");
    for (const m of sorted) {
        const id = historyMessageId(m);
        let converted = id ? convertContent(m) : { skip: "no_id" };
        if (!converted.skip && !converted.text && !converted.files.length) converted = { skip: "empty" };
        if (converted.skip) {
            skipped[converted.skip] = (skipped[converted.skip] || 0) + 1;
            continue;
        }
        const summary = summaryOf(converted);
        for (const key of [m.msgId, m.cliMsgId]) if (key && key !== "0") byId.set(String(key), summary);
        const uid = m.uidFrom ? String(m.uidFrom) : "";
        const forwarded = Number(m.meta?.reference?.type) === 3 ? FORWARDED_LABEL : "";
        const out = {
            id,
            ts: Number(m.ts) || 0,
            from_me: Boolean(uid && own && uid === own),
            sender_id: uid,
            sender_name: senderName(uid),
            kind: converted.kind,
            text: joinLines(forwarded, converted.text),
            files: converted.files,
        };
        if (converted.card) Object.defineProperty(out, "card", { value: { ...converted.card, forwarded }, enumerable: false });
        // Nhóm: ảnh của người gửi (thành viên), gateway nhớ như tin trực tiếp (sender_avatar của /v1/inbound).
        const avatar = isGroup && !out.from_me && uid ? avatarOf(uid) : "";
        if (avatar) out.sender_avatar = avatar;
        const q = m.meta?.quote;
        if (q && typeof q === "object") {
            const body =
                str(q.msg) ||
                byId.get(String(q.globalMsgId || "")) ||
                byId.get(String(q.cliMsgId || "")) ||
                (q.attach ? "[Tệp đính kèm]" : "");
            if (body) out.quote = { text: body, sender_name: str(q.fromD) || senderName(q.ownerId) };
        }
        messages.push(out);
    }
    return { messages, skipped };
}

/**
 * Điền chi tiết thẻ zinstant (tải thẻ đã render của Zalo) cho các tin của một hội thoại; tin không tải được giữ chữ cũ.
 * Tuần tự: một hội thoại hiếm khi có quá vài thẻ.
 */
export async function fillCards(messages, opts = {}) {
    for (const m of messages) {
        if (!m.card) continue;
        m.text = joinLines(m.card.forwarded, await richCardText(m.card, opts));
    }
    return messages;
}

/** Chia mảng thành các phần tối đa `size` phần tử, giữ thứ tự. */
export function chunk(list, size = HISTORY_CHUNK) {
    const out = [];
    for (let i = 0; i < list.length; i += size) out.push(list.slice(i, i + size));
    return out;
}

/**
 * Tên và avatar theo uid (getUserInfo) và theo nhóm (getGroupInfo), mỗi lần tối đa 50 id; lỗi thì bỏ qua (tên rỗng),
 * như threadProfile của gateway.mjs. Trả Map `u:<id>` / `g:<id>` -> {name, avatar, parts?}; `parts`: nhóm chưa có ảnh
 * riêng thì ảnh vài thành viên để gateway ghép (groupAvatarParts, bỏ `ownId`).
 */
export async function resolveProfiles(api, userIds, groupIds = [], ownId = "") {
    const out = new Map();
    for (const ids of chunk([...new Set(userIds)].filter(Boolean), PROFILE_BATCH)) {
        try {
            const changed = (await api.getUserInfo(ids))?.changed_profiles || {};
            for (const id of ids) {
                const user = changed[id] || changed[`${id}_0`];
                if (user)
                    out.set(`u:${id}`, { name: user.displayName || user.zaloName || "", avatar: user.avatar || "" });
            }
        } catch {
            // Tra tên là phụ: hội thoại vẫn nhập, tên lấy từ trích dẫn hoặc để trống.
        }
    }
    for (const ids of chunk([...new Set(groupIds)].filter(Boolean), PROFILE_BATCH)) {
        try {
            const map = (await api.getGroupInfo(ids))?.gridInfoMap || {};
            for (const id of ids) {
                const info = map[id];
                if (!info) continue;
                const profile = { name: info.name || "", avatar: info.fullAvt || info.avt || "" };
                const parts = await resolveGroupAvatarParts(api, info, ownId, (uid) => out.get(`u:${uid}`)?.avatar);
                if (parts.length) profile.parts = parts;
                out.set(`g:${id}`, profile);
            }
        } catch {
            // Như trên.
        }
    }
    return out;
}

export const GATEWAY_TOO_OLD = "Gateway chưa có POST /v1/history (bản cũ): cập nhật gateway rồi chạy lại.";

/** Lỗi khi gửi /v1/history; `status` là mã HTTP (0 = lỗi mạng). */
export class HistoryGatewayError extends Error {
    constructor(status, message) {
        super(message);
        this.status = status;
    }
    /** Gateway chưa có route (404) hay token sai (401/403): mọi hội thoại sau cũng lỗi, dừng hẳn. */
    get fatal() {
        return this.status === 404 || this.status === 401 || this.status === 403;
    }
}

/** POST {GATEWAY_URL}/v1/history (Bearer GATEWAY_TOKEN), thử lại khi mạng lỗi / 429 / 5xx. Trả {imported, skipped}. */
export async function postHistory(
    body,
    {
        url = (process.env.GATEWAY_URL || "").replace(/\/+$/, ""),
        token = process.env.GATEWAY_TOKEN || "",
        fetchImpl = fetch,
        delays = HISTORY_RETRY_DELAYS_MS,
        sleep = (ms) => new Promise((r) => setTimeout(r, ms)),
    } = {},
) {
    for (let attempt = 0; ; attempt++) {
        let response = null;
        let error;
        try {
            response = await fetchImpl(`${url}/v1/history`, {
                method: "POST",
                headers: { "content-type": "application/json", authorization: `Bearer ${token}` },
                body: JSON.stringify(body),
                signal: AbortSignal.timeout(HISTORY_TIMEOUT_MS),
            });
        } catch (caught) {
            error = new HistoryGatewayError(0, `lỗi mạng: ${caught?.message || caught}`);
        }
        if (response) {
            const data = await response.json().catch(() => ({}));
            if (response.ok) return { imported: Number(data?.imported) || 0, skipped: Number(data?.skipped) || 0 };
            const reason = typeof data?.error === "string" ? `: ${data.error.slice(0, 200)}` : "";
            error =
                response.status === 404
                    ? new HistoryGatewayError(404, GATEWAY_TOO_OLD)
                    : new HistoryGatewayError(response.status, `gateway HTTP ${response.status}${reason}`);
            // 4xx khác 429: gửi lại cũng vậy.
            if (response.status !== 429 && response.status < 500) throw error;
        }
        if (attempt >= delays.length) throw error;
        await sleep(delays[attempt]);
    }
}

/**
 * Lần nhập lịch sử của một tài khoản. Đang chạy chỉ ở RAM; kết quả cuối (done / error) ghi vào `file` (nếu có) để
 * giao diện vẫn hiện "Lần cuối" sau khi bot khởi động lại.
 */
export class HistoryImport {
    constructor({ file = "" } = {}) {
        this.file = file;
        this.status = "idle"; // idle | waiting_phone | syncing | sending | done | error
        this.progress = null;
        this.summary = null;
        this.error = null;
        this.startedAt = null;
        this.finishedAt = null;
        this.#load();
    }

    #load() {
        if (!this.file) return;
        try {
            const saved = JSON.parse(fs.readFileSync(this.file, "utf-8"));
            if (saved?.status !== "done" && saved?.status !== "error") return;
            this.status = saved.status;
            this.summary = saved.summary && typeof saved.summary === "object" ? saved.summary : null;
            this.error = typeof saved.error === "string" ? saved.error : null;
            this.startedAt = Number(saved.started_at) || null;
            this.finishedAt = Number(saved.finished_at) || null;
        } catch {
            // Chưa nhập lần nào (hay file hỏng): như mới.
        }
    }

    #save() {
        if (!this.file) return;
        try {
            const { status, summary, error, started_at, finished_at } = this.toJSON();
            writePrivateJson(this.file, { status, summary, error, started_at, finished_at });
        } catch {
            // Không ghi được (thư mục tài khoản vừa gỡ): chỉ mất "Lần cuối" sau khi khởi động lại.
        }
    }

    get busy() {
        return this.status === "waiting_phone" || this.status === "syncing" || this.status === "sending";
    }

    toJSON() {
        return {
            status: this.status,
            progress: this.progress,
            summary: this.summary,
            error: this.error,
            started_at: this.startedAt,
            finished_at: this.finishedAt,
            confirm_timeout_ms: HISTORY_CONFIRM_TIMEOUT_MS,
        };
    }

    /**
     * Bắt đầu chạy nền: đồng bộ `days` ngày gần nhất rồi gửi từng hội thoại. `scope`: "user" (chỉ 1-1) | "all"
     * (thêm nhóm). Trả promise kết thúc lần chạy (route không chờ; test chờ).
     */
    start(api, { account, days = HISTORY_DEFAULT_DAYS, scope = "user" }, { post = postHistory, log = () => {} } = {}) {
        const span = Math.min(Math.max(Math.floor(days) || HISTORY_DEFAULT_DAYS, 1), HISTORY_MAX_DAYS);
        const from = Date.now() - span * DAY_MS;
        const startedAt = Date.now();
        this.status = "waiting_phone";
        this.progress = null;
        this.error = null;
        this.startedAt = startedAt;
        this.finishedAt = null;
        const summary = (this.summary = {
            from: new Date(from).toISOString(),
            days: span,
            scope,
            conversations: 0,
            threads_total: 0,
            threads_sent: 0,
            messages_sent: 0,
            imported: 0,
            skipped: 0,
            threads_skipped: { unresolved: 0, group: 0, empty: 0 },
            skipped_by_kind: {},
            sync_errors: [],
            errors: [],
            ms: 0,
        });
        return (async () => {
            try {
                const result = await api.syncMessages({
                    from,
                    confirmTimeout: HISTORY_CONFIRM_TIMEOUT_MS,
                    onProgress: (p) => {
                        if (p.type !== "device_status") this.status = "syncing";
                        this.progress = p;
                    },
                });
                const conversations = result?.conversations || [];
                summary.conversations = conversations.length;
                summary.sync_errors = (result?.errors || []).map((e) => e.code);
                const { threads, skipped } = selectThreads(conversations, scope);
                summary.threads_skipped = skipped;
                summary.threads_total = threads.length;
                this.status = "sending";
                this.progress = { type: "sending", threads_done: 0, threads_total: threads.length, messages_sent: 0 };
                log(`Đồng bộ xong ${conversations.length} hội thoại, gửi ${threads.length} hội thoại tới gateway.`);

                const ownId = String(api.getOwnId?.() || "");
                const userIds = new Set();
                for (const t of threads) {
                    if (Number(t.type) !== GROUP) userIds.add(String(t.threadId));
                    for (const m of t.messages)
                        if (m.uidFrom && String(m.uidFrom) !== ownId) userIds.add(String(m.uidFrom));
                }
                userIds.delete(ownId);
                const groupIds = threads.filter((t) => Number(t.type) === GROUP).map((t) => String(t.threadId));
                const profiles = await resolveProfiles(api, [...userIds], groupIds, ownId);
                const nameOf = (uid) => profiles.get(`u:${uid}`)?.name || "";
                const avatarOf = (uid) => profiles.get(`u:${uid}`)?.avatar || "";

                for (const t of threads) {
                    const threadId = String(t.threadId);
                    const isGroup = Number(t.type) === GROUP;
                    const converted = convertThread(t, { ownId, nameOf, avatarOf, isGroup });
                    await fillCards(converted.messages);
                    for (const [kind, n] of Object.entries(converted.skipped))
                        summary.skipped_by_kind[kind] = (summary.skipped_by_kind[kind] || 0) + n;
                    const profile = profiles.get(`${isGroup ? "g" : "u"}:${threadId}`) || {};
                    // 1-1 chưa tra được tên: tên khách ghi trong trích dẫn (fromD), nếu có.
                    const quotedName = isGroup
                        ? ""
                        : t.messages.find((m) => String(m.meta?.quote?.ownerId || "") === threadId)?.meta?.quote?.fromD;
                    const thread = {
                        thread_id: threadId,
                        is_group: isGroup,
                        name: profile.name || str(quotedName),
                        avatar: profile.avatar || "",
                    };
                    // Nhóm chưa có ảnh riêng: ảnh thành viên để gateway ghép (như thread_avatar_parts của /v1/inbound).
                    if (isGroup && !thread.avatar && profile.parts?.length) thread.avatar_parts = profile.parts;
                    let sent = false;
                    try {
                        for (const part of chunk(converted.messages)) {
                            const res = await post({ channel: "zalo", account, thread, messages: part });
                            summary.messages_sent += part.length;
                            summary.imported += res.imported;
                            summary.skipped += res.skipped;
                            this.progress.messages_sent = summary.messages_sent;
                            sent = true;
                        }
                    } catch (error) {
                        if (error?.fatal) throw error;
                        if (summary.errors.length < 20)
                            summary.errors.push({
                                thread_id: threadId,
                                error: String(error?.message || error).slice(0, 200),
                            });
                        log(`Gửi lịch sử một hội thoại lỗi: ${String(error?.message || error).slice(0, 200)}`);
                    }
                    if (sent) summary.threads_sent++;
                    this.progress.threads_done++;
                }
                summary.ms = Date.now() - startedAt;
                this.status = "done";
                this.finishedAt = Date.now();
                this.#save();
                log(
                    `Nhập lịch sử xong: ${summary.threads_sent}/${summary.threads_total} hội thoại, ${summary.messages_sent} tin ` +
                        `(gateway nhận ${summary.imported}, bỏ ${summary.skipped}), ${summary.errors.length} lỗi.`,
                );
            } catch (error) {
                summary.ms = Date.now() - startedAt;
                this.error = String(error?.message || error).slice(0, 300);
                this.status = "error";
                this.finishedAt = Date.now();
                this.#save();
                log(`Nhập lịch sử lỗi: ${this.error}`);
            }
        })();
    }
}
