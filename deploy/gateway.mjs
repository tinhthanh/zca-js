// Nối bot Zalo với omnichannel gateway (Libredesk).
// - Tin khách gửi tới: POST {GATEWAY_URL}/v1/inbound (kèm file, trích dẫn).
// - Sự kiện (thu hồi, reaction, sự kiện nhóm, chủ tài khoản tự trả lời):
//   POST {GATEWAY_URL}/v1/event, thành ghi chú nội bộ.
// - Tin nhân viên trả lời: gateway gọi POST /send trên server HTTP nội bộ này.
// Chỉ bật khi có GATEWAY_URL; token dùng chung qua GATEWAY_TOKEN.
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import zlib from "node:zlib";

import { ThreadType, ZaloApiError } from "../dist/index.js";
import { ACCOUNTS_DIR, log, writePrivateJson } from "./common.mjs";
import {
    describeContent,
    isRedundantNotice,
    friendEventInfo,
    groupEventText,
    pollDetailText,
    pollIdOf,
    quoteFallbackText,
    quoteFields,
    quoteId,
    quoteText,
    reactionEmoji,
    reactionIcon,
    reactionText,
    RecentMessages,
    summarize,
    systemNoticeText,
    urgencyLabel,
    forwardedLabel,
    tooLargeText,
    zinstantCard,
} from "./content.mjs";
import { richCardText } from "./cards.mjs";
import { handleCallSignal } from "./call.mjs";
import {
    answerFriendRequest,
    befriend,
    editUserReminder,
    listFriendRequests,
    listFriends,
    listUserReminders,
    markSeen,
    reminderOptions,
    removeUserReminder,
    requestFriendByUid,
    sendContactCard,
    sendLinkPreview,
    sendTyping,
    zaloFailure,
} from "./actions.mjs";
import { directoryConfig, limitedBody, resolveReply, ZaloDirectory } from "./directory.mjs";

export { describeContent };

export const GATEWAY_URL = (process.env.GATEWAY_URL || "").replace(/\/+$/, "");
const GATEWAY_TOKEN = process.env.GATEWAY_TOKEN || "";
const LISTEN_PORT = Number(process.env.BOT_HTTP_PORT || 7001);
const CHANNEL = "zalo";
const RECENT_MAX = 4096;
const MAX_FILE_BYTES = Number(process.env.GATEWAY_MAX_FILE_MB || 20) * 1024 * 1024;
const MAX_SEND_BODY = 96 * 1024 * 1024; // base64 của vài file 20 MiB
// msgType có file tải được qua href; sticker/link chỉ được mô tả bằng chữ.
const DOWNLOADABLE = {
    "chat.photo": "image",
    "share.file": "file",
    "chat.video.msg": "video",
    "chat.voice": "audio",
    "chat.gif": "image",
    "chat.doodle": "image",
};
const CAPTIONED = new Set(["chat.photo", "chat.video.msg"]);
const ECHO_WINDOW_MS = 60_000;
const OWNER = "Chủ tài khoản";
const EXT_BY_TYPE = {
    "image/jpeg": "jpg",
    "image/png": "png",
    "image/gif": "gif",
    "image/webp": "webp",
    "video/mp4": "mp4",
    "audio/mp4": "m4a",
    "audio/mpeg": "mp3",
    "audio/aac": "aac",
    "application/pdf": "pdf",
};

const apis = new Map(); // account -> zca-js API
const profiles = new Map(); // `${account}:${g|u}:${id}` -> {name, avatar, at}
const PROFILE_TTL_MS = 6 * 60 * 60 * 1000; // sự kiện đổi tên/ảnh nhóm xoá cache sớm hơn
const groupSettings = new Map(); // `${account}:${groupId}` -> groupSetting lần cuối thấy
const recentReplies = new Set();
const recent = new RecentMessages(8192); // ~4096 tin (mỗi tin 2 khoá), `${account}:${cliMsgId|msgId}` -> {summary, sender}
// Lưu `recent` để reaction/thu hồi tin cũ vẫn có nội dung sau khi bot khởi động lại.
const RECENT_FILE = process.env.ZALO_RECENT_FILE || path.join(ACCOUNTS_DIR, "..", "recent-messages.json");
const RECENT_SAVE_MS = 5_000;
let recentSaveTimer = null;
let recentDirty = false;
const botSent = new RecentMessages(2048); // `${account}:${msgId}` của tin bot gửi qua /send
// `${account}:${msgId}` -> dữ liệu tin gốc (quoteFields): zca-js cần để gửi trích dẫn khi nhân viên trả
// lời trích dẫn (gateway gửi reply_to = msgId). Lưu xuống file cùng `recent`: bot khởi động lại (deploy) vẫn
// trích dẫn được tin cũ.
const quotable = new RecentMessages(2048);
const QUOTABLE_FILE = process.env.ZALO_QUOTABLE_FILE || path.join(ACCOUNTS_DIR, "..", "quotable-messages.json");
// `${account}:${msgId}` -> {msgId, cliMsgId} của tin bot gửi (từ tin tự nghe thấy):
// thu hồi (undo) cần cả cliMsgId mà sendMessage không trả về.
const sentEchoes = new RecentMessages(2048);
const botRecalled = new RecentMessages(512); // `${account}:${msgId|cliMsgId}` bot đã thu hồi
// `${account}:${threadId}` -> dữ liệu tin cuối của khách: báo "đã xem" (sendSeenEvent) cần nguyên tin.
const lastInbound = new RecentMessages(2048);
// `${account}:${threadId}` -> hạn (ms) sau khi bot vừa tạo / sửa / xoá nhắc hẹn: gateway đã ghi dòng "📅 …" nên thông báo
// nhắc hẹn Zalo gửi lại cho chính tài khoản (thẻ, "… đổi thời gian / xóa nhắc hẹn") là trùng, bỏ qua.
const botReminderActs = new RecentMessages(512);
const REMINDER_ECHO_MS = 2 * 60 * 1000;
// Danh bạ Zalo (directory.mjs): số -> uid đã biết, lượt tìm số, danh sách bạn bè, trạng thái kết bạn; lưu file.
const DIRECTORY_FILE = process.env.ZALO_DIRECTORY_FILE || path.join(ACCOUNTS_DIR, "..", "zalo-directory.json");
const DIRECTORY_SAVE_MS = 5_000;
let directorySaveTimer = null;
let directoryDirty = false;
export const directory = new ZaloDirectory({
    config: directoryConfig(),
    normalizePhone: (raw) => normalizePhone(raw),
    load: (api) => listFriends(api),
    log: (account, text) => log(account, "gateway", text),
    onChange: () => scheduleDirectorySave(),
});
// getAllFriends nặng: bảng "Gọi mới" dùng lại danh sách trong thời gian này (ZALO_FRIENDS_CACHE_MS).
export const FRIENDS_CACHE_MS = directory.config.friendsTtlMs;

/**
 * /friends {refresh?}: danh sách bạn bè, dùng lại trong FRIENDS_CACHE_MS; `refresh` chỉ tải lại thật khi lần tải
 * trước đã qua ZALO_FRIENDS_REFRESH_MS. Nhiều yêu cầu cùng lúc dùng chung một lần tải.
 */
export async function cachedFriends(api, payload, now = Date.now()) {
    return directory.friends.get(api, payload.account, { refresh: !!payload.refresh }, now);
}

/** Nạp danh bạ đã lưu (gọi một lần lúc bot khởi động). */
export function restoreDirectory(file = DIRECTORY_FILE) {
    try {
        directory.restore(JSON.parse(fs.readFileSync(file, "utf8")));
    } catch {
        // Chưa có hoặc hỏng: bắt đầu trống (lượt tìm số tính lại từ 0).
    }
}

/** Ghi danh bạ xuống file nếu có thay đổi chưa ghi (định kỳ và khi tắt bot). */
export function flushDirectory(file = DIRECTORY_FILE) {
    clearTimeout(directorySaveTimer);
    directorySaveTimer = null;
    if (!directoryDirty) return;
    directoryDirty = false;
    try {
        writePrivateJson(file, directory.toJSON());
    } catch (error) {
        log("", "gateway", `Không lưu được danh bạ Zalo: ${error.message}`);
    }
}

function scheduleDirectorySave() {
    directoryDirty = true;
    if (directorySaveTimer) return;
    directorySaveTimer = setTimeout(flushDirectory, DIRECTORY_SAVE_MS);
    directorySaveTimer.unref?.();
}

export function rememberReminderAct(payload) {
    botReminderActs.remember([`${payload.account}:${payload.thread_id}`], Date.now() + REMINDER_ECHO_MS);
}

/**
 * Thông báo nhắc hẹn ngay sau khi bot vừa thao tác nhắc hẹn trong thread đó (gateway đã ghi lại): thẻ của chính tài
 * khoản (isSelf), và tin hệ thống webchat "… đổi thời gian / xóa nhắc hẹn …" (Zalo không đánh isSelf cho tin này; đo
 * 30/11/2026). Ngoài khung 2 phút, hay ở thread khác, thông báo vẫn thành ghi chú như cũ.
 */
export function isOwnReminderEcho(account, message, notice, now = Date.now()) {
    const until = botReminderActs.get(`${account}:${message.threadId}`);
    if (!until || until < now) return false;
    const type = message.data?.msgType;
    if (type === "chat.ecard") return !!message.isSelf;
    return (message.isSelf || type === "webchat") && /nhắc hẹn|reminder/i.test(notice || "");
}
let pendingEchoes = []; // tin bot đang gửi, chờ listener báo lại (isSelf)

export const gatewayEnabled = () => Boolean(GATEWAY_URL);

async function callGateway(path, body) {
    const response = await fetch(GATEWAY_URL + path, {
        method: "POST",
        headers: { "content-type": "application/json", authorization: `Bearer ${GATEWAY_TOKEN}` },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(30_000),
    });
    if (!response.ok) throw new Error(`gateway HTTP ${response.status}`);
}

/** Gắn API của một tài khoản để /send dùng, rồi tạo inbox tương ứng trên Libredesk. */
export async function registerAccount(account, api) {
    apis.set(account, api);
    try {
        await callGateway("/v1/register", { channel: CHANNEL, account });
    } catch (error) {
        // Không chặn listener: gateway sẽ tự tạo inbox ở tin nhắn đầu tiên.
        log(account, "gateway", `Đăng ký inbox thất bại: ${error.message}`);
    }
}

export function unregisterAccount(account) {
    apis.delete(account);
}

/**
 * Quên mọi thứ bot nhớ về một tài khoản vừa gỡ: tóm tắt tin và tin để trích dẫn (cả trong
 * recent-messages.json, quotable-messages.json, ghi ngay), tin bot đã gửi hay thu hồi, hồ sơ, cài đặt nhóm.
 */
export function forgetAccount(account, file = RECENT_FILE, quotableFile = QUOTABLE_FILE) {
    const prefix = `${account}:`;
    apis.delete(account);
    for (const map of [profiles, groupSettings, lastTyping]) {
        for (const key of [...map.keys()]) if (key.startsWith(prefix)) map.delete(key);
    }
    for (const store of [botSent, sentEchoes, botRecalled, lastInbound, botReminderActs]) store.forget(prefix);
    directory.forget(account);
    flushDirectory();
    pendingEchoes = pendingEchoes.filter((p) => p.account !== account);
    if (recent.forget(prefix) + quotable.forget(prefix) > 0) {
        recentDirty = true;
        flushRecent(file, quotableFile);
    }
}

async function threadFields(account, api, message, isGroup) {
    const profile = await threadProfile(account, api, message, isGroup);
    // Nhóm: thêm ảnh của người gửi để giao diện hiện avatar từng thành viên.
    const sender = isGroup ? await threadProfile(account, api, message, false) : profile;
    return {
        thread_name: isGroup ? profile.name : message.data?.dName || profile.name,
        thread_avatar: profile.avatar,
        // Nhóm chưa có ảnh riêng: ảnh vài thành viên để gateway ghép thành ảnh nhóm như app Zalo.
        ...(isGroup && profile.parts?.length ? { thread_avatar_parts: profile.parts } : {}),
        sender_avatar: sender.avatar,
    };
}

/**
 * Tên, ảnh của hội thoại cho tin chủ tài khoản tự gửi (từ điện thoại): gateway tạo hội thoại khi chủ tài khoản
 * nhắn trước cho người chưa có trong hộp thư. Tin tự gửi có uidFrom / dName là chính chủ tài khoản, nên 1-1 tra
 * người nhận theo threadId; nhóm như tin khách.
 */
async function ownerThreadFields(account, api, message, isGroup) {
    const target = isGroup ? message : { ...message, data: { ...message.data, uidFrom: message.threadId, dName: "" } };
    const profile = await threadProfile(account, api, target, isGroup);
    return {
        thread_name: profile.name,
        thread_avatar: profile.avatar,
        ...(isGroup && profile.parts?.length ? { thread_avatar_parts: profile.parts } : {}),
    };
}

/** Số ảnh thành viên tối đa để ghép ảnh nhóm (lưới 2x2 như app Zalo). */
export const GROUP_AVATAR_PARTS = 4;

/**
 * Nhóm không có ảnh riêng (`fullAvt`/`avt` rỗng): tối đa 4 ảnh thành viên (`currentMems[].avatar`, https) để gateway
 * ghép. Bỏ chính tài khoản (`ownId`), ưu tiên thành viên còn hoạt động (`accountStatus` 0), giữ thứ tự Zalo trả.
 * Nhóm có ảnh riêng thì [].
 */
export function groupAvatarParts(info, ownId = "") {
    if (!info || info.fullAvt || info.avt || !Array.isArray(info.currentMems)) return [];
    const own = String(ownId || "");
    const members = info.currentMems.filter(
        (m) => m && /^https:\/\//.test(m.avatar || "") && !(own && String(m.id) === own),
    );
    const active = (m) => !Number(m.accountStatus);
    const parts = [];
    for (const m of [...members.filter(active), ...members.filter((m) => !active(m))]) {
        if (!parts.includes(m.avatar)) parts.push(m.avatar);
        if (parts.length >= GROUP_AVATAR_PARTS) break;
    }
    return parts;
}

/**
 * Thành viên để ghép ảnh khi `currentMems` rỗng: getGroupInfo thường chỉ trả `memVerList` ("<uid>_<phiên bản>"),
 * đo trên tài khoản thật 10/12/2026 (8/8 nhóm). Tối đa 4 uid, bỏ chính tài khoản. Nhóm có ảnh riêng thì [].
 */
export function groupMemberIds(info, ownId = "") {
    if (!info || info.fullAvt || info.avt) return [];
    const own = String(ownId || "");
    const ids = [];
    for (const v of info.memVerList || []) {
        const id = String(v).split("_")[0];
        if (id && id !== own && !ids.includes(id)) ids.push(id);
        if (ids.length >= GROUP_AVATAR_PARTS) break;
    }
    return ids;
}

/**
 * Ảnh để ghép cho nhóm không có ảnh riêng: `currentMems` nếu có, không thì ảnh của các uid trong `memVerList`
 * (getUserInfo; `known(uid)` cho ảnh đã tra sẵn). Lỗi tra cứu thì [] (không chặn tin).
 */
export async function resolveGroupAvatarParts(api, info, ownId = "", known = () => "") {
    const direct = groupAvatarParts(info, ownId);
    if (direct.length) return direct;
    const ids = groupMemberIds(info, ownId);
    if (!ids.length) return [];
    const avatars = new Map(ids.map((id) => [id, known(id) || ""]));
    const missing = ids.filter((id) => !avatars.get(id));
    if (missing.length) {
        try {
            const changed = (await api.getUserInfo(missing))?.changed_profiles || {};
            for (const id of missing) {
                const user = changed[id] || changed[`${id}_0`];
                if (user?.avatar) avatars.set(id, user.avatar);
            }
        } catch {
            // Không tra được: nhóm giữ chữ cái như trước.
        }
    }
    const parts = [];
    for (const id of ids) {
        const url = avatars.get(id);
        if (/^https:\/\//.test(url || "") && !parts.includes(url)) parts.push(url);
    }
    return parts;
}

/** Tên và avatar của hội thoại: nhóm thì của nhóm, 1-1 thì của người gửi. Lỗi tra cứu không chặn tin. */
async function threadProfile(account, api, message, isGroup) {
    const id = isGroup ? message.threadId : message.data?.uidFrom;
    const fallback = { name: isGroup ? "" : message.data?.dName || "", avatar: "" };
    if (!id) return fallback;
    const key = `${account}:${isGroup ? "g" : "u"}:${id}`;
    const cached = profiles.get(key);
    if (cached && Date.now() - cached.at < PROFILE_TTL_MS) return { ...cached, name: cached.name || fallback.name };
    let found = { name: "", avatar: "" };
    try {
        if (isGroup) {
            const info = (await api.getGroupInfo(id))?.gridInfoMap?.[id];
            found = { name: info?.name || "", avatar: info?.fullAvt || info?.avt || "" };
            const parts = await resolveGroupAvatarParts(api, info, api.getOwnId?.());
            if (parts.length) found.parts = parts;
            if (info?.setting) groupSettings.set(`${account}:${id}`, info.setting);
        } else {
            const changed = (await api.getUserInfo(id))?.changed_profiles || {};
            const user = changed[id] || changed[`${id}_0`];
            found = { name: user?.displayName || user?.zaloName || "", avatar: user?.avatar || "" };
        }
    } catch {
        // Giữ chỗ để không tra lại liên tục khi API lỗi.
    }
    profiles.set(key, { ...found, at: Date.now() });
    return { ...found, name: found.name || fallback.name };
}

function withExtension(name, contentType) {
    const clean = (name || "file").replace(/[\\/]/g, "_").slice(0, 120);
    if (/\.[A-Za-z0-9]{1,8}$/.test(clean)) return clean;
    return `${clean}.${EXT_BY_TYPE[(contentType || "").split(";")[0]] || "bin"}`;
}

/** Tệp vượt MAX_FILE_BYTES; `bytes` là kích thước thật (content-length hoặc số byte đã tải). */
export class FileTooLargeError extends Error {
    constructor(bytes) {
        super("file quá lớn");
        this.bytes = bytes;
    }
}

// Ảnh trong album tới trước khi CDN có dữ liệu: CDN trả 200 với body rỗng vài giây đầu.
export const EMPTY_RETRY_DELAYS_MS = [1_000, 2_000, 4_000];

async function fetchFile(
    href,
    fetchImpl,
    { delays = EMPTY_RETRY_DELAYS_MS, sleep = (ms) => new Promise((r) => setTimeout(r, ms)) } = {},
) {
    for (let attempt = 0; ; attempt++) {
        const response = await fetchImpl(href, { signal: AbortSignal.timeout(60_000) });
        if (!response.ok) throw new Error(`HTTP ${response.status}`);
        const declared = Number(response.headers.get("content-length") || 0);
        if (declared > MAX_FILE_BYTES) throw new FileTooLargeError(declared);
        const data = Buffer.from(await response.arrayBuffer());
        if (data.length > MAX_FILE_BYTES) throw new FileTooLargeError(data.length);
        if (data.length === 0) {
            if (attempt >= delays.length) throw new Error("CDN trả file rỗng");
            await sleep(delays[attempt]);
            continue;
        }
        const declaredType = (response.headers.get("content-type") || "application/octet-stream").split(";")[0];
        return { data, contentType: sniffType(data) || declaredType };
    }
}

/** Loại file theo byte đầu: CDN của Zalo trả GIF và hình vẽ PNG với content-type image/jpeg. */
export function sniffType(data) {
    const head = (n) => data.subarray(0, n).toString("latin1");
    if (head(6) === "GIF87a" || head(6) === "GIF89a") return "image/gif";
    if (head(8) === "\x89PNG\r\n\x1a\n") return "image/png";
    if (data[0] === 0xff && data[1] === 0xd8 && data[2] === 0xff) return "image/jpeg";
    if (head(4) === "RIFF" && data.subarray(8, 12).toString("latin1") === "WEBP") return "image/webp";
    return null;
}

/** Đổi đuôi tên file cho khớp loại thật (vd. "x.gif" mà là PNG thì thành "x.png"). */
function matchExtension(name, contentType) {
    const ext = EXT_BY_TYPE[contentType];
    if (!ext || !contentType.startsWith("image/")) return name;
    return name.replace(/\.(jpe?g|png|gif|webp)$/i, `.${ext}`);
}

/** Ảnh của sticker (Zalo chỉ gửi id/catId): tra URL qua getStickersDetail. */
async function downloadSticker(api, message, fetchImpl = fetch) {
    const content = message.data?.content;
    if (message.data?.msgType !== "chat.sticker" || !content?.id) return null;
    const [detail] = await api.getStickersDetail([Number(content.id)]);
    const href = detail?.stickerWebpUrl || detail?.stickerUrl || detail?.stickerSpriteUrl;
    if (typeof href !== "string" || !/^https:\/\//.test(href)) return null;
    const { data, contentType } = await fetchFile(href, fetchImpl);
    return {
        name: withExtension(`sticker-${content.id}`, contentType),
        content_type: contentType,
        data: data.toString("base64"),
    };
}

/** Tải file của một tin Zalo; null nếu không phải file hoặc tải lỗi/quá lớn. */
export async function downloadAttachment(message, fetchImpl = fetch, retry) {
    const kind = DOWNLOADABLE[message.data?.msgType];
    const content = message.data?.content;
    const href = content && typeof content === "object" ? content.href : "";
    if (!kind || typeof href !== "string" || !/^https:\/\//.test(href)) return null;
    const { data, contentType } = await fetchFile(href, fetchImpl, retry);
    const urlName = decodeURIComponent(new URL(href).pathname.split("/").pop() || "");
    const original = kind === "file" && content.title ? content.title : urlName;
    const name = withExtension(kind === "file" ? original : matchExtension(original, contentType), contentType);
    return { name, content_type: contentType, data: data.toString("base64") };
}

/** Chữ + file (đã tải) của một tin; file lỗi thì giữ dòng mô tả. */
/** Chú thích của ảnh/video nằm trong title; với file/sticker title là tên file hoặc rỗng. */
export function captionOf(message) {
    const title = message.data?.content?.title;
    return CAPTIONED.has(message.data?.msgType) && typeof title === "string" ? title.trim() : "";
}

/** Chú thích video kèm thời lượng; giao diện Libredesk (đã vá) phát video ngay trong khung chat. */
export function videoText(message) {
    let params = {};
    try {
        const raw = message.data?.content?.params;
        params = typeof raw === "string" ? JSON.parse(raw) : {};
    } catch {
        params = {};
    }
    const seconds = Math.round((Number(params.duration) || 0) / 1000);
    const length = seconds > 0 ? ` · ${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, "0")}` : "";
    return [captionOf(message), `🎬 Video${length}`].filter(Boolean).join("\n");
}

/** Bình chọn: thêm phương án hoặc lựa chọn của người bỏ phiếu; lỗi tra cứu thì giữ câu hỏi. */
async function pollText(account, api, message, text) {
    const id = pollIdOf(message);
    if (!id || typeof api?.getPollDetail !== "function") return text;
    try {
        const detail = await api.getPollDetail(id);
        const action = message.data?.content?.action;
        return joinText(text, pollDetailText(detail, action, message.data?.uidFrom));
    } catch (error) {
        log(account, "gateway", `Không tra được bình chọn ${id}: ${error.message}`);
        return text;
    }
}

function joinText(...parts) {
    return parts.filter((p) => typeof p === "string" && p.trim()).join("\n");
}

async function collect(account, api, message) {
    const card = zinstantCard(message);
    let text = card ? await richCardText(card) : await pollText(account, api, message, describeContent(message));
    const attachments = [];
    try {
        const file = (await downloadAttachment(message)) || (await downloadSticker(api, message));
        if (file) {
            text = captionOf(message);
            if (message.data?.msgType === "chat.video.msg") text = videoText(message);
            attachments.push(file);
        }
    } catch (error) {
        // Quá giới hạn: nói rõ kích thước và giới hạn để nhân viên biết vì sao không xem được.
        if (error instanceof FileTooLargeError) text = tooLargeText(message, error.bytes, MAX_FILE_BYTES);
        log(account, "gateway", `Không tải được file đính kèm, gửi mô tả thay thế: ${error.message}`);
    }
    return { text, attachments };
}

/** Nạp `recent` và `quotable` đã lưu (gọi một lần lúc bot khởi động). */
export function restoreRecent(file = RECENT_FILE, quotableFile = QUOTABLE_FILE) {
    for (const [store, path_] of [
        [recent, file],
        [quotable, quotableFile],
    ]) {
        try {
            store.restore(JSON.parse(fs.readFileSync(path_, "utf8")));
        } catch {
            // Chưa có hoặc hỏng: bắt đầu trống.
        }
    }
}

/** Ghi `recent` xuống file nếu có thay đổi chưa ghi (gọi định kỳ và khi tắt bot). */
export function flushRecent(file = RECENT_FILE, quotableFile = QUOTABLE_FILE) {
    clearTimeout(recentSaveTimer);
    recentSaveTimer = null;
    if (!recentDirty) return;
    recentDirty = false;
    try {
        writePrivateJson(file, recent.entries());
        writePrivateJson(quotableFile, quotable.entries());
    } catch (error) {
        log("", "gateway", `Không lưu được bộ nhớ tin gần đây: ${error.message}`);
    }
}

function scheduleRecentSave() {
    recentDirty = true;
    if (recentSaveTimer) return;
    recentSaveTimer = setTimeout(flushRecent, RECENT_SAVE_MS);
    recentSaveTimer.unref?.();
}

function rememberMessage(account, message) {
    const d = message.data || {};
    recent.remember([`${account}:${d.cliMsgId}`, `${account}:${d.msgId}`], {
        summary: summarize(message),
        sender: message.isSelf ? OWNER : d.dName || "",
        msgId: d.msgId ? String(d.msgId) : "",
        cliMsgId: d.cliMsgId ? String(d.cliMsgId) : "",
    });
    scheduleRecentSave();
    if (d.msgId) quotable.remember([`${account}:${d.msgId}`], quoteFields(d));
}

/** Nội dung gửi: kèm trích dẫn tin gốc nếu còn nhớ (chỉ tin chữ; tin có tệp gửi như cũ). */
export function sendContent(text, attachments, quote) {
    if (attachments.length) return { msg: text, attachments };
    return quote ? { msg: text, quote } : text;
}

/** Tin isSelf do chính bot gửi (qua /send) thì không ghi chú lại. */
export function isBotEcho(account, message, now = Date.now()) {
    const d = message.data || {};
    if (botSent.get(`${account}:${d.msgId}`)) return true;
    pendingEchoes = pendingEchoes.filter((p) => p.until > now);
    const index = pendingEchoes.findIndex(
        (p) =>
            p.account === account &&
            p.threadId === String(message.threadId) &&
            (typeof d.content === "string" ? d.content === p.text : p.files > 0),
    );
    if (index < 0) return false;
    const [hit] = pendingEchoes.splice(index, 1);
    if (typeof d.content !== "string" && hit.files > 1) pendingEchoes.push({ ...hit, files: hit.files - 1 });
    return true;
}

async function postEvent(account, threadId, isGroup, kind, senderName, text, messageId, attachments = [], extra = {}) {
    try {
        await callGateway("/v1/event", {
            ...extra,
            channel: CHANNEL,
            account,
            thread_id: String(threadId),
            is_group: isGroup,
            sender_name: senderName,
            kind,
            text,
            message_id: messageId ? `${kind}-${messageId}` : "",
            attachments,
        });
    } catch (error) {
        log(account, "gateway", `❌ Không ghi được sự kiện ${kind}: ${error.message}`);
    }
}

/** Tóm tắt bot đã nhớ của tin được trích (Zalo không gửi chữ của tin ảnh / video trong quote). */
function rememberedQuote(account, q) {
    return (recent.get(`${account}:${q.globalMsgId}`) || recent.get(`${account}:${q.cliMsgId}`))?.summary || "";
}

/** Chuyển một tin sang gateway: tin khách thành inbound, tin chủ tài khoản thành ghi chú. */
export async function forwardMessage(account, api, message) {
    rememberMessage(account, message);
    if (!message.isSelf && message.data?.msgId) lastInbound.remember([`${account}:${message.threadId}`], message.data);
    const isGroup = message.type === ThreadType.Group;
    if (isRedundantNotice(message)) return;
    const notice = systemNoticeText(message);
    if (notice && isOwnReminderEcho(account, message, notice)) return;
    if (notice) {
        // Thông báo hệ thống (kết bạn...) không phải tin khách: ghi chú.
        await postEvent(account, message.threadId, isGroup, "system", "", notice, message.data?.msgId);
        return;
    }
    if (message.isSelf) {
        if (isBotEcho(account, message)) {
            const d = message.data || {};
            if (d.msgId) sentEchoes.remember([`${account}:${d.msgId}`], { msgId: d.msgId, cliMsgId: d.cliMsgId });
            return;
        }
        const collected = await collect(account, api, message);
        const { attachments } = collected;
        // Ghi chú không có chú thích: nhãn theo loại tin Zalo (GIF, hình vẽ...), gateway chỉ biết MIME.
        const text = collected.text.trim() || !attachments.length ? collected.text : summarize(message);
        if (text.trim() || attachments.length) {
            // Chủ tài khoản trả lời trích dẫn từ điện thoại: ghi chú có dòng ↪ và nối với tin gốc như tin khách.
            const quote = quoteText(message, (q) => rememberedQuote(account, q));
            await postEvent(
                account,
                message.threadId,
                isGroup,
                "owner_message",
                OWNER,
                text,
                message.data?.msgId,
                attachments,
                {
                    ...(quote ? { quote, quote_id: quoteId(message) } : {}),
                    ...(await ownerThreadFields(account, api, message, isGroup)),
                },
            );
        }
        return;
    }
    const { text, attachments } = await collect(account, api, message);
    if (!text.trim() && attachments.length === 0) return;
    try {
        await callGateway("/v1/inbound", {
            channel: CHANNEL,
            account,
            thread_id: String(message.threadId),
            is_group: isGroup,
            ...(await threadFields(account, api, message, isGroup)),
            sender_name: message.data?.dName || "",
            text: joinText(urgencyLabel(message), forwardedLabel(message), text),
            message_id: String(message.data?.msgId || ""),
            attachments,
            quote: quoteText(message, (q) => rememberedQuote(account, q)),
            quote_id: quoteId(message),
        });
    } catch (error) {
        log(account, "gateway", `❌ Không chuyển được tin tới gateway: ${error.message}`);
    }
}

/** Thu hồi tin (của khách hoặc chủ tài khoản) thành ghi chú kèm nội dung đã nhớ. */
export async function forwardUndo(account, undo) {
    const d = undo.data || {};
    // Bot vừa thu hồi theo yêu cầu nhân viên: gateway đã ghi chú, không ghi lặp.
    if (
        botRecalled.get(`${account}:${d.content?.globalMsgId}`) ||
        botRecalled.get(`${account}:${d.content?.cliMsgId}`)
    ) {
        return;
    }
    const target =
        recent.get(`${account}:${d.content?.cliMsgId}`) || recent.get(`${account}:${d.content?.globalMsgId}`);
    const who = undo.isSelf ? OWNER : d.dName || "";
    const text = target ? `«${target.summary}»` : "(nội dung tin không còn trong bộ nhớ của bot)";
    await postEvent(account, undo.threadId, Boolean(undo.isGroup), "recall", who, text, d.msgId);
}

/** Reaction thành ghi chú: emoji + tin được thả cảm xúc. */
export async function forwardReaction(account, api, reaction) {
    const d = reaction.data || {};
    const ref = (d.content?.rMsg || [])[0] || {};
    const target = recent.get(`${account}:${ref.cMsgID}`) || recent.get(`${account}:${ref.gMsgID}`);
    // Sự kiện reaction thường không có dName: tra tên người thả theo uidFrom.
    const who = reaction.isSelf
        ? OWNER
        : d.dName || (await threadProfile(account, api, { data: { uidFrom: d.uidFrom } }, false)).name;
    const text = reactionText(d.content?.rIcon, target, Boolean(reaction.isGroup));
    // Gateway gắn cảm xúc lên đúng tin trong Libredesk (như Zalo); không tìm được tin thì ghi chú `text`.
    const icon = d.content?.rIcon;
    await postEvent(account, reaction.threadId, Boolean(reaction.isGroup), "reaction", who, text, d.msgId, [], {
        // Ứng dụng Zalo trên điện thoại chỉ gửi cMsgID: thêm msgId đã nhớ (gateway nối theo msgId).
        target_ids: [...new Set([target?.msgId, ref.gMsgID, ref.cMsgID].map((id) => String(id || "")))].filter(
            (id) => id && id !== "0",
        ),
        reactor_id: reaction.isSelf ? "self" : String(d.uidFrom || who),
        reaction: icon ? reactionEmoji(icon) : "",
    });
}

/** Sự kiện nhóm đáng chú ý (đổi tên, vào/ra, phó nhóm, cài đặt...) thành ghi chú. */
export async function forwardGroupEvent(account, event) {
    const d = event.data || {};
    const settingKey = `${account}:${event.threadId}`;
    const previousSetting = groupSettings.get(settingKey) || null;
    if (d.groupSetting) groupSettings.set(settingKey, d.groupSetting);
    if (event.type === "update" || event.type === "update_avatar") {
        // Tin sau sẽ tra lại tên/ảnh nhóm và gateway cập nhật Libredesk.
        profiles.delete(`${account}:g:${event.threadId}`);
    }
    const text = groupEventText(event, previousSetting);
    if (!text) return;
    const detail = event.type === "update_setting" ? JSON.stringify(d.groupSetting || {}) : d.groupName || "";
    const id = `${event.type}-${d.groupId || event.threadId}-${detail}-${(d.updateMembers || d.uids || []).length}`;
    await postEvent(account, event.threadId, true, "group_event", "", text, `${id}-${Math.floor(Date.now() / 60000)}`);
}

/** Lời mời kết bạn từ người khác thành tin của khách (thường là khách mới); các sự
 *  kiện bạn bè khác thành ghi chú trong hội thoại 1-1 đã có. */
export async function forwardFriendEvent(account, api, event) {
    // Trạng thái kết bạn / danh sách bạn bè đang nhớ không còn đúng (kể cả ADD, không thành ghi chú).
    directory.onFriendEvent(account, event, api.getOwnId());
    const info = friendEventInfo(event, api.getOwnId());
    if (!info?.threadId) return;
    const minute = Math.floor(Date.now() / 60000);
    if (info.kind !== "request") {
        await postEvent(
            account,
            info.threadId,
            false,
            "friend_event",
            "",
            info.text,
            `${event.type}-${info.threadId}-${minute}`,
        );
        return;
    }
    const message = { threadId: info.threadId, data: { uidFrom: info.threadId, dName: "" } };
    const fields = await threadFields(account, api, message, false);
    try {
        await callGateway("/v1/inbound", {
            channel: CHANNEL,
            account,
            thread_id: String(info.threadId),
            is_group: false,
            ...fields,
            sender_name: fields.thread_name,
            text: info.text,
            // Gửi lại cùng lời mời trong ngày không tạo tin trùng.
            message_id: `friend-request-${info.threadId}-${Math.floor(minute / 1440)}`,
        });
    } catch (error) {
        log(account, "gateway", `❌ Không chuyển được lời mời kết bạn tới gateway: ${error.message}`);
    }
}

const TYPING_THROTTLE_MS = 3000;
const lastTyping = new Map(); // `${account}:${threadId}` -> lúc gửi "đang soạn" gần nhất

async function postPresence(account, threadId, kind, messageIds = []) {
    try {
        await callGateway("/v1/presence", {
            channel: CHANNEL,
            account,
            thread_id: String(threadId),
            kind,
            message_ids: messageIds.map(String),
        });
    } catch {
        // Trạng thái phụ: mất một lần không sao, không log để khỏi nhiễu.
    }
}

/** Khách đang soạn tin (Zalo gửi lại vài giây một lần): gửi gateway tối đa 3 giây/lần. */
export async function forwardTyping(account, typing, now = Date.now()) {
    if (typing.isSelf) return;
    const key = `${account}:${typing.threadId}`;
    if (now - (lastTyping.get(key) || 0) < TYPING_THROTTLE_MS) return;
    lastTyping.set(key, now);
    if (lastTyping.size > 4096) lastTyping.delete(lastTyping.keys().next().value);
    await postPresence(account, typing.threadId, "typing");
}

/** Khách đã xem tin: msgId (và realMsgId) của tin nhân viên đã gửi. */
export async function forwardSeen(account, seens) {
    for (const seen of Array.isArray(seens) ? seens : [seens]) {
        if (!seen || seen.isSelf) continue;
        const ids = [seen.data?.msgId, seen.data?.realMsgId].filter(Boolean);
        lastTyping.delete(`${account}:${seen.threadId}`);
        await postPresence(account, seen.threadId, "read", ids);
    }
}

function rememberReply(id) {
    if (!id) return false;
    if (recentReplies.has(id)) return true;
    recentReplies.add(id);
    if (recentReplies.size > RECENT_MAX) recentReplies.delete(recentReplies.values().next().value);
    return false;
}

function reply(res, status, body = "") {
    res.writeHead(status, { "content-type": "text/plain; charset=utf-8" });
    res.end(body);
}

/** Kích thước ảnh PNG/JPEG/GIF/WebP từ header; {} nếu không đọc được. */
export function imageSize(buf) {
    try {
        if (buf.length > 24 && buf.readUInt32BE(0) === 0x89504e47) {
            return { width: buf.readUInt32BE(16), height: buf.readUInt32BE(20) };
        }
        if (buf.length > 10 && buf.toString("ascii", 0, 3) === "GIF") {
            return { width: buf.readUInt16LE(6), height: buf.readUInt16LE(8) };
        }
        if (buf.length > 30 && buf.toString("ascii", 0, 4) === "RIFF" && buf.toString("ascii", 8, 12) === "WEBP") {
            const chunk = buf.toString("ascii", 12, 16);
            if (chunk === "VP8X") return { width: 1 + buf.readUIntLE(24, 3), height: 1 + buf.readUIntLE(27, 3) };
            if (chunk === "VP8L") {
                const b = buf.readUInt32LE(21);
                return { width: 1 + (b & 0x3fff), height: 1 + ((b >> 14) & 0x3fff) };
            }
            if (chunk === "VP8 ")
                return { width: buf.readUInt16LE(26) & 0x3fff, height: buf.readUInt16LE(28) & 0x3fff };
        }
        if (buf.length > 4 && buf[0] === 0xff && buf[1] === 0xd8) {
            let offset = 2;
            while (offset + 9 < buf.length) {
                if (buf[offset] !== 0xff) return {};
                const marker = buf[offset + 1];
                const length = buf.readUInt16BE(offset + 2);
                // SOF0..SOF15 trừ DHT (C4), JPG (C8), DAC (CC).
                if (marker >= 0xc0 && marker <= 0xcf && ![0xc4, 0xc8, 0xcc].includes(marker)) {
                    return { width: buf.readUInt16BE(offset + 7), height: buf.readUInt16BE(offset + 5) };
                }
                offset += 2 + length;
            }
        }
    } catch {
        // Header hỏng: để zca-js gửi không kèm kích thước.
    }
    return {};
}

/** Chuyển file từ gateway (base64) thành AttachmentSource của zca-js. */
export function toAttachmentSource(file) {
    const data = Buffer.from(String(file?.data || ""), "base64");
    if (data.length === 0) return null;
    const name = withExtension(file.name, file.content_type);
    const metadata = { totalSize: data.length };
    if ((file.content_type || "").startsWith("image/")) Object.assign(metadata, imageSize(data));
    return { data, filename: name, metadata };
}

/** Tách audio (tin thoại) và video mp4 (tin video) khỏi tệp thường; bỏ tệp rỗng. */
export function splitVoices(rawFiles) {
    const voices = [];
    const videos = [];
    const files = [];
    for (const raw of rawFiles) {
        const source = toAttachmentSource(raw);
        if (!source) continue;
        const type = String(raw?.content_type || "").split(";")[0];
        if (type.startsWith("audio/")) voices.push(source);
        else if (type === "video/mp4") videos.push(source);
        else files.push(source);
    }
    return { voices, videos, files };
}

/** Thời lượng (ms) và kích thước khung của mp4 từ mvhd/tkhd; {} nếu không đọc được. */
export function mp4Info(data) {
    const info = {};
    const walk = (start, end) => {
        let pos = start;
        while (pos + 8 <= end) {
            let size = data.readUInt32BE(pos);
            const box = data.toString("latin1", pos + 4, pos + 8);
            let header = 8;
            if (size === 1 && pos + 16 <= end) {
                size = Number(data.readBigUInt64BE(pos + 8));
                header = 16;
            } else if (size === 0) size = end - pos;
            if (size < header || pos + size > end) return;
            const body = pos + header;
            if (box === "moov" || box === "trak") walk(body, pos + size);
            else if (box === "mvhd") {
                const v1 = data[body] === 1;
                const scale = data.readUInt32BE(body + (v1 ? 20 : 12));
                const duration = v1 ? Number(data.readBigUInt64BE(body + 24)) : data.readUInt32BE(body + 16);
                if (scale) info.duration = Math.round((duration * 1000) / scale);
            } else if (box === "tkhd" && !info.width) {
                // 16.16 fixed: rộng, cao nằm ở 8 byte cuối của tkhd (track âm thanh là 0).
                const width = data.readUInt32BE(pos + size - 8) >>> 16;
                const height = data.readUInt32BE(pos + size - 4) >>> 16;
                if (width && height) Object.assign(info, { width, height });
            }
            pos += size;
        }
    };
    try {
        walk(0, data.length);
    } catch {
        return {};
    }
    return info;
}

/** PNG một màu (ảnh thu nhỏ của tin video khi bot không có khung hình nào). */
export function solidPng(width, height, [r, g, b]) {
    const row = Buffer.concat([Buffer.from([0]), Buffer.from(Array.from({ length: width }, () => [r, g, b]).flat())]);
    const raw = Buffer.concat(Array.from({ length: height }, () => row));
    const chunk = (kind, body) => {
        const head = Buffer.alloc(8);
        head.writeUInt32BE(body.length, 0);
        head.write(kind, 4, "latin1");
        const crc = Buffer.alloc(4);
        crc.writeUInt32BE(zlib.crc32(Buffer.concat([Buffer.from(kind, "latin1"), body])) >>> 0, 0);
        return Buffer.concat([head, body, crc]);
    };
    const ihdr = Buffer.alloc(13);
    ihdr.writeUInt32BE(width, 0);
    ihdr.writeUInt32BE(height, 4);
    ihdr.set([8, 2, 0, 0, 0], 8);
    return Buffer.concat([
        Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
        chunk("IHDR", ihdr),
        chunk("IDAT", zlib.deflateSync(raw)),
        chunk("IEND", Buffer.alloc(0)),
    ]);
}

/**
 * Video mp4 của nhân viên: tải video và một ảnh thu nhỏ lên, rồi sendVideo để khách nhận tin video
 * (phát ngay trong chat) thay vì tệp .mp4; lỗi thì gửi như tệp để khách vẫn nhận được.
 */
async function sendVideoOrFile(api, source, threadId, type, account) {
    try {
        const info = mp4Info(source.data);
        const [video] = await api.uploadAttachment(source, threadId, type);
        if (!video?.fileUrl) throw new Error("upload video không trả URL");
        const thumbData = solidPng(320, 180, [32, 32, 32]);
        const thumb = {
            data: thumbData,
            filename: "thumb.png",
            metadata: { totalSize: thumbData.length, width: 320, height: 180 },
        };
        const [image] = await api.uploadAttachment(thumb, threadId, type);
        const thumbnailUrl = image?.hdUrl || image?.normalUrl || image?.thumbUrl;
        if (!thumbnailUrl) throw new Error("upload ảnh thu nhỏ không trả URL");
        const result = await api.sendVideo({ videoUrl: video.fileUrl, thumbnailUrl, ...info }, threadId, type);
        return result?.msgId;
    } catch (error) {
        log(account, "gateway", `Không gửi được tin video (${error?.message || error}), gửi dạng tệp.`);
        const result = await api.sendMessage({ msg: "", attachments: [source] }, threadId, type);
        return (result?.attachment || [])[0]?.msgId;
    }
}

/** Tin thoại: tải lên lấy URL rồi sendVoice; lỗi thì gửi như tệp để khách vẫn nhận được. */
async function sendVoiceOrFile(api, source, threadId, type, account) {
    try {
        const [uploaded] = await api.uploadAttachment(source, threadId, type);
        if (!uploaded?.fileUrl) throw new Error("upload không trả URL");
        return (await api.sendVoice({ voiceUrl: uploaded.fileUrl }, threadId, type))?.msgId;
    } catch (error) {
        log(account, "gateway", `Không gửi được tin thoại (${error?.message || error}), gửi dạng tệp.`);
        const result = await api.sendMessage({ msg: "", attachments: [source] }, threadId, type);
        return (result?.attachment || [])[0]?.msgId;
    }
}

/** Lỗi Zalo có mã (tham số sai, bị chặn...) là vĩnh viễn: thử lại vô ích. */
function isPermanent(error) {
    return error instanceof ZaloApiError && error.code != null;
}

/**
 * Lý do gửi tin thất bại cho gateway, dạng {"error"} (gateway đưa vào ghi chú ⚠️ và omi outreach hiện cho
 * nhân viên). Zalo đã trả câu tiếng Việt (vd. chặn tin người lạ, số không hợp lệ), giữ nguyên kèm mã;
 * lỗi không có mã (mạng, Zalo không trả lời) là tạm thời, gateway thử lại.
 */
export function sendFailure(error) {
    const message = String(error instanceof Error ? error.message : error || "")
        .trim()
        .slice(0, 300);
    if (isPermanent(error)) {
        return {
            status: 422,
            body: { error: `Zalo từ chối: ${message || "không rõ lý do"} (mã ${error.code}).`, code: error.code },
        };
    }
    return { status: 502, body: { error: `Không gửi được qua Zalo: ${message || "lỗi kết nối"}.` } };
}

async function handleSend(req, res) {
    if (req.headers.authorization !== `Bearer ${GATEWAY_TOKEN}`) return reply(res, 401, "unauthorized");
    const chunks = [];
    let size = 0;
    for await (const chunk of req) {
        size += chunk.length;
        if (size > MAX_SEND_BODY) return reply(res, 413, "too large");
        chunks.push(chunk);
    }
    let payload;
    try {
        payload = JSON.parse(Buffer.concat(chunks).toString("utf-8"));
    } catch {
        return reply(res, 400, "invalid json");
    }
    const { account, thread_id: threadId, is_group: isGroup, message_id: messageId } = payload;
    let text = typeof payload.text === "string" ? payload.text : "";
    // Audio thành tin thoại Zalo (sendVoice), mp4 thành tin video (sendVideo); tệp khác gửi kèm như cũ.
    const {
        voices,
        videos,
        files: attachments,
    } = splitVoices(Array.isArray(payload.attachments) ? payload.attachments : []);
    const api = apis.get(account);
    if (!api) return reply(res, 404, "unknown account");
    if (!threadId || (!text.trim() && attachments.length === 0 && voices.length === 0 && videos.length === 0)) {
        return reply(res, 400, "invalid payload");
    }
    if (rememberReply(messageId)) return reply(res, 200, "duplicate");
    const quote = payload.reply_to ? quotable.get(`${account}:${payload.reply_to}`) : undefined;
    // Không còn dữ liệu để gửi trích dẫn thật (tin quá cũ): gateway đã bỏ dòng trích dẫn khỏi chữ, thêm lại
    // bằng tóm tắt đã nhớ để khách vẫn biết đang trả lời tin nào.
    if (payload.reply_to && !quote && text.trim())
        text = quoteFallbackText(text, recent.get(`${account}:${payload.reply_to}`));
    const echo = {
        account,
        threadId: String(threadId),
        text,
        files: attachments.length + voices.length + videos.length,
        until: Date.now() + ECHO_WINDOW_MS,
    };
    pendingEchoes.push(echo);
    try {
        const type = isGroup ? ThreadType.Group : ThreadType.User;
        const ids = [];
        if (text.trim() || attachments.length) {
            const result = await api.sendMessage(sendContent(text, attachments, quote), String(threadId), type);
            ids.push(result?.message?.msgId, ...(result?.attachment || []).map((a) => a?.msgId));
        }
        for (const voice of voices) ids.push(await sendVoiceOrFile(api, voice, String(threadId), type, account));
        for (const video of videos) ids.push(await sendVideoOrFile(api, video, String(threadId), type, account));
        ids.splice(0, ids.length, ...ids.filter(Boolean));
        botSent.remember(
            ids.map((id) => `${account}:${id}`),
            true,
        );
        log(
            account,
            "gateway",
            `Đã gửi tin trả lời của nhân viên${attachments.length ? ` (${attachments.length} tệp)` : ""}${voices.length ? ` (${voices.length} tin thoại)` : ""}${videos.length ? ` (${videos.length} video)` : ""}.`,
        );
        // Gateway giữ các id này để nhân viên thu hồi tin sau.
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ ok: true, message_ids: ids.map(String) }));
    } catch (error) {
        recentReplies.delete(messageId);
        pendingEchoes = pendingEchoes.filter((p) => p !== echo);
        const permanent = isPermanent(error);
        log(
            account,
            "gateway",
            `❌ Gửi tin trả lời thất bại${permanent ? " (Zalo từ chối)" : ""}: ${error?.message || error}`,
        );
        const { status, body } = sendFailure(error);
        replyJSON(res, status, body);
    }
}

/** Đọc body JSON (giới hạn MAX_SEND_BODY); null nếu lỗi (đã trả lời). */
async function readJSON(req, res) {
    const chunks = [];
    let size = 0;
    for await (const chunk of req) {
        size += chunk.length;
        if (size > MAX_SEND_BODY) {
            reply(res, 413, "too large");
            return null;
        }
        chunks.push(chunk);
    }
    try {
        return JSON.parse(Buffer.concat(chunks).toString("utf-8"));
    } catch {
        reply(res, 400, "invalid json");
        return null;
    }
}

/** Thu hồi tin nhân viên đã gửi (undo cần msgId + cliMsgId đã nhớ khi bot nghe lại tin). */
async function handleRecall(req, res) {
    if (req.headers.authorization !== `Bearer ${GATEWAY_TOKEN}`) return reply(res, 401, "unauthorized");
    const payload = await readJSON(req, res);
    if (!payload) return;
    const { account, thread_id: threadId, is_group: isGroup } = payload;
    const ids = Array.isArray(payload.message_ids) ? payload.message_ids.map(String) : [];
    const api = apis.get(account);
    if (!api) return reply(res, 404, "unknown account");
    if (!threadId || ids.length === 0) return reply(res, 400, "invalid payload");
    const targets = ids.map((id) => sentEchoes.get(`${account}:${id}`));
    if (targets.some((t) => !t?.cliMsgId)) {
        return reply(res, 409, "Bot chưa nghe lại tin này từ Zalo nên chưa thu hồi được; thử lại sau ít giây.");
    }
    try {
        for (const target of targets) {
            botRecalled.remember([`${account}:${target.msgId}`, `${account}:${target.cliMsgId}`], true);
            await api.undo(target, String(threadId), isGroup ? ThreadType.Group : ThreadType.User);
        }
        log(account, "gateway", `Đã thu hồi tin nhân viên (${targets.length} tin).`);
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ ok: true }));
    } catch (error) {
        const permanent = isPermanent(error);
        log(account, "gateway", `❌ Thu hồi thất bại: ${error?.message || error}`);
        reply(
            res,
            permanent ? 422 : 502,
            permanent ? `Zalo từ chối thu hồi: ${error?.message || error}` : "recall failed",
        );
    }
}

/** Nhân viên thả cảm xúc lên tin khách (gateway gọi POST /react); emoji "" là bỏ cảm xúc. */
async function handleReact(req, res) {
    if (req.headers.authorization !== `Bearer ${GATEWAY_TOKEN}`) return reply(res, 401, "unauthorized");
    const payload = await readJSON(req, res);
    if (!payload) return;
    const { account, thread_id: threadId, is_group: isGroup } = payload;
    const api = apis.get(account);
    if (!api) return reply(res, 404, "unknown account");
    const icon = reactionIcon(typeof payload.emoji === "string" ? payload.emoji : null);
    if (!threadId || !payload.message_id || icon === null) return reply(res, 400, "invalid payload");
    // addReaction cần cả msgId và cliMsgId của tin gốc: lấy từ tin bot đã nhận.
    // Bộ nhớ `recent` được lưu xuống đĩa nên vẫn còn sau khi bot khởi động lại.
    const target = quotable.get(`${account}:${payload.message_id}`) || recent.get(`${account}:${payload.message_id}`);
    if (!target?.cliMsgId) return reply(res, 409, "Bot không còn nhớ tin này nên không thả cảm xúc được.");
    try {
        await api.addReaction(icon, {
            data: { msgId: String(target.msgId), cliMsgId: String(target.cliMsgId) },
            threadId: String(threadId),
            type: isGroup ? ThreadType.Group : ThreadType.User,
        });
        log(account, "gateway", icon ? "Nhân viên đã thả cảm xúc." : "Nhân viên đã bỏ cảm xúc.");
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ ok: true }));
    } catch (error) {
        const permanent = isPermanent(error);
        log(account, "gateway", `❌ Thả cảm xúc thất bại: ${error?.message || error}`);
        reply(res, permanent ? 422 : 502, permanent ? `Zalo từ chối: ${error?.message || error}` : "react failed");
    }
}

/** Số điện thoại Việt Nam -> dạng Zalo tra được ("84..."); null nếu không giống số điện thoại. */
export function normalizePhone(raw) {
    const digits = String(raw || "").replace(/[\s.()-]/g, "");
    if (!/^\+?\d{9,15}$/.test(digits)) return null;
    if (digits.startsWith("+")) return digits.slice(1);
    if (digits.startsWith("0")) return `84${digits.slice(1)}`;
    return digits;
}

/**
 * Số điện thoại -> uid, tên, ảnh (Gọi mới, Nhắn khách mới, omi outreach), qua danh bạ: đã biết thì không tốn lượt
 * tìm số của Zalo. `purpose`: interactive (mặc định) | outreach. Lỗi dạng JSON {code, error, retry_after?}.
 */
async function handleResolve(req, res) {
    if (req.headers.authorization !== `Bearer ${GATEWAY_TOKEN}`) return reply(res, 401, "unauthorized");
    const payload = await readJSON(req, res);
    if (!payload) return;
    const api = apis.get(payload.account);
    if (!api) return replyJSON(res, 404, { code: null, error: UNKNOWN_ACCOUNT });
    if (!normalizePhone(payload.to))
        return replyJSON(res, 400, { code: "invalid_phone", error: "Nhập số điện thoại Zalo của khách." });
    const result = await directory.resolve(api, payload.account, payload.to, { purpose: payload.purpose });
    const { status, body } = resolveReply(result);
    if (status === 429 || status >= 500) {
        log(
            payload.account,
            "gateway",
            `Tra số ${maskPhone(normalizePhone(payload.to))}: ${body.code ?? status} (${result.reason || body.error}).`,
        );
    }
    replyJSON(res, status, body);
}

/**
 * Chấp nhận lời mời kết bạn bằng chính phiên của bot (không mở phiên Zalo thứ hai).
 * Dùng khi hai tài khoản thử mất kết bạn: Zalo từ chối cuộc gọi giữa người lạ (status=7).
 */
export async function acceptFriend(api, userId) {
    const id = String(userId || "").trim();
    if (!/^\d{5,25}$/.test(id)) return { status: 400, message: "user_id phải là uid Zalo (chữ số)." };
    try {
        await api.acceptFriendRequest(id);
        return { status: 200, message: "accepted" };
    } catch (error) {
        return { status: isPermanent(error) ? 422 : 502, message: `Zalo từ chối: ${error?.message || error}` };
    }
}

async function handleAcceptFriend(req, res) {
    if (req.headers.authorization !== `Bearer ${GATEWAY_TOKEN}`) return reply(res, 401, "unauthorized");
    const payload = await readJSON(req, res);
    if (!payload) return;
    const api = apis.get(payload.account);
    if (!api) return reply(res, 404, "unknown account");
    const { status, message } = await acceptFriend(api, payload.user_id);
    directory.status.invalidate(payload.account, String(payload.user_id ?? "").trim());
    if (status === 200) log(payload.account, "gateway", `Đã chấp nhận lời mời kết bạn của ${payload.user_id}.`);
    reply(res, status, message);
}

/** Che số điện thoại trong log: 3 số đầu + **** + 3 số cuối. */
function maskPhone(phone) {
    const s = String(phone || "");
    return s.length > 6 ? `${s.slice(0, 3)}****${s.slice(-3)}` : "****";
}

/**
 * Kết bạn với khách theo số điện thoại (omi outreach). Trả {status, body}:
 * friend/sent (200, kèm uid, global_id, name, avatar), invalid_phone (422),
 * not_found (404), blocked (403), error (502, giữ mã Zalo thô).
 */
export async function requestFriend(api, payload, dir = directory) {
    // Tự đổi về "84..." để findUser không phụ thuộc ngôn ngữ của phiên.
    const phone = normalizePhone(payload?.phone);
    if (!phone) return { status: 422, body: { status: "invalid_phone", error: "Số điện thoại không hợp lệ." } };
    const message = typeof payload?.message === "string" ? payload.message : "";
    // Số -> uid qua danh bạ (mặc định lượt của outreach); đã biết thì không tìm số lại.
    const found = await dir.resolve(api, payload?.account, phone, { purpose: payload?.purpose || "outreach" });
    switch (found.kind) {
        case "found":
            break;
        case "not_found":
            return { status: 404, body: { status: "not_found", error: "Không tìm thấy tài khoản Zalo với số này." } };
        case "invalid":
            return { status: 422, body: { status: "invalid_phone", code: 219, error: "Số điện thoại không hợp lệ." } };
        case "limited":
            return { status: 429, body: limitedBody(found, { status: "limited" }) };
        default:
            return { status: 502, body: { status: "error", code: found.code, error: found.error } };
    }
    const info = { uid: found.uid, global_id: found.globalId || "", name: found.name, avatar: found.avatar };
    return befriend(api, found.uid, message, info);
}

/**
 * Quan hệ bạn bè với khách `uid` (omi outreach), chỉ đọc: không gửi lời mời, không tra số điện thoại.
 * Trả {status, body}: 200 {status: friend|requested|requesting|none, uid}; 400 {error}; 502 {status: "error", code, error}.
 * requested: mình đã mời khách; requesting: khách đã mời mình.
 */
export async function friendStatus(api, payload) {
    const uid = String(payload?.uid ?? "").trim();
    if (!/^\d{5,25}$/.test(uid)) return { status: 400, body: { error: "uid phải là uid Zalo (chữ số)." } };
    try {
        const state = await api.getFriendRequestStatus(uid);
        const status = state?.is_friend
            ? "friend"
            : state?.is_requested
              ? "requested"
              : state?.is_requesting
                ? "requesting"
                : "none";
        return { status: 200, body: { status, uid } };
    } catch (error) {
        return zaloFailure(error, { status: "error" });
    }
}

/**
 * Nhắc hẹn 1-1 với khách (createReminder). `repeat`: 0 không lặp (mặc định), 1 ngày, 2 tuần, 3 tháng.
 * Trả {status, body}: 200 {reminder_id}, 400, 502 {code, error}.
 */
export async function createUserReminder(api, payload) {
    const threadId = String(payload?.thread_id || "").trim();
    if (!/^\d{5,25}$/.test(threadId)) return { status: 400, body: { error: "thread_id phải là uid Zalo (chữ số)." } };
    const { options, error } = reminderOptions(payload);
    if (error) return { status: 400, body: { error } };
    try {
        const result = await api.createReminder(options, threadId, ThreadType.User);
        const id = result?.reminderId;
        if (id == null || id === "") return { status: 502, body: { code: null, error: "Zalo không trả mã nhắc hẹn." } };
        return { status: 200, body: { reminder_id: String(id) } };
    } catch (error) {
        return zaloFailure(error);
    }
}

function replyJSON(res, status, body) {
    res.writeHead(status, { "content-type": "application/json" });
    res.end(JSON.stringify(body));
}

const UNKNOWN_ACCOUNT = "Tài khoản Zalo này không chạy trên bot.";

async function handleFriendRequest(req, res) {
    if (req.headers.authorization !== `Bearer ${GATEWAY_TOKEN}`) return reply(res, 401, "unauthorized");
    const payload = await readJSON(req, res);
    if (!payload) return;
    const api = apis.get(payload.account);
    if (!api) return replyJSON(res, 404, { status: "error", code: null, error: UNKNOWN_ACCOUNT });
    const { status, body } = await requestFriend(api, payload);
    if (body?.uid) directory.status.invalidate(payload.account, String(body.uid));
    const phone = maskPhone(normalizePhone(payload.phone));
    const code = body.code != null ? ` (mã ${body.code})` : "";
    log(payload.account, "gateway", `Kết bạn ${phone}: ${body.status}${code}.`);
    replyJSON(res, status, body);
}

async function handleFriendStatus(req, res) {
    if (req.headers.authorization !== `Bearer ${GATEWAY_TOKEN}`) return reply(res, 401, "unauthorized");
    const payload = await readJSON(req, res);
    if (!payload) return;
    const api = apis.get(payload.account);
    if (!api) return replyJSON(res, 404, { status: "error", code: null, error: UNKNOWN_ACCOUNT });
    // Đọc gần đây thì dùng lại (sự kiện kết bạn, thao tác kết bạn xoá ngay).
    const uid = String(payload.uid ?? "").trim();
    const cached = directory.status.get(payload.account, uid);
    if (cached) return replyJSON(res, 200, cached);
    const { status, body } = await friendStatus(api, payload);
    if (status === 200) directory.status.put(payload.account, uid, body);
    if (status !== 200) {
        const code = body.code != null ? `, mã ${body.code}` : "";
        log(payload.account, "gateway", `❌ Xem trạng thái kết bạn thất bại (${status}${code}).`);
    }
    replyJSON(res, status, body);
}

async function handleReminder(req, res) {
    if (req.headers.authorization !== `Bearer ${GATEWAY_TOKEN}`) return reply(res, 401, "unauthorized");
    const payload = await readJSON(req, res);
    if (!payload) return;
    const api = apis.get(payload.account);
    if (!api) return replyJSON(res, 404, { code: null, error: UNKNOWN_ACCOUNT });
    const { status, body } = await createUserReminder(api, payload);
    if (status === 200) rememberReminderAct(payload);
    const code = body.code != null ? `, mã ${body.code}` : "";
    log(
        payload.account,
        "gateway",
        status === 200 ? "Đã tạo nhắc hẹn." : `❌ Tạo nhắc hẹn thất bại (${status}${code}).`,
    );
    replyJSON(res, status, body);
}

/**
 * Thao tác trong actions.mjs: kiểm token, đọc JSON, tìm phiên của `account`, ghi log (không ghi nội dung, số điện
 * thoại), trả {status, body} của hàm. `run(api, payload)`; `onOk(payload, body)` sau khi thành công.
 */
/**
 * Dòng log khi một thao tác của nhân viên thất bại: mã HTTP, mã Zalo (nếu có) và câu lỗi (ngắn, một dòng), để biết
 * vì sao mà không phải dò lại. Câu lỗi là của Zalo / zca-js, không có nội dung tin.
 */
export function actionFailureLine(label, status, body) {
    const code = body?.code != null ? `, mã ${body.code}` : "";
    const reason = String(body?.error ?? "")
        .replace(/\s+/g, " ")
        .trim()
        .slice(0, 200)
        .replace(/[.\s]+$/, "");
    return `❌ ${label} thất bại (${status}${code})${reason ? `: ${reason}` : ""}.`;
}

function actionHandler(label, run, onOk = null) {
    return async (req, res) => {
        if (req.headers.authorization !== `Bearer ${GATEWAY_TOKEN}`) return reply(res, 401, "unauthorized");
        const payload = await readJSON(req, res);
        if (!payload) return;
        const api = apis.get(payload.account);
        if (!api) return replyJSON(res, 404, { code: null, error: UNKNOWN_ACCOUNT });
        const { status, body } = await run(api, payload);
        if (status === 200) {
            onOk?.(payload, body);
        } else {
            log(payload.account, "gateway", actionFailureLine(label, status, body));
        }
        replyJSON(res, status, body);
    };
}

/** Tin bot gửi ngoài /send (danh thiếp, link): nhớ id để tin vọng lại không thành "chủ tài khoản tự gửi". */
const rememberSent = (payload, body) => {
    if (body?.message_id) botSent.remember([`${payload.account}:${body.message_id}`], true);
};

/** Thao tác kết bạn xong: trạng thái kết bạn đang nhớ của người đó không còn đúng. */
const forgetFriendStatus = (payload, body) => {
    const uid = String(payload?.uid ?? payload?.user_id ?? body?.uid ?? "").trim();
    if (uid) directory.status.invalidate(payload.account, uid);
};

/** Đường của các thao tác theo hội thoại (POST, cùng token với /send). */
export const ACTION_ROUTES = {
    "/friend/request-uid": actionHandler("Kết bạn", requestFriendByUid, (p, b) => {
        forgetFriendStatus(p, b);
        log(p.account, "gateway", `Kết bạn ${p.uid}: ${b.status}.`);
    }),
    "/friend/requests": actionHandler("Xem lời mời kết bạn", (api) => listFriendRequests(api)),
    "/friend/reject": actionHandler(
        "Từ chối lời mời kết bạn",
        (api, p) => answerFriendRequest(api, p, "reject"),
        forgetFriendStatus,
    ),
    "/friend/undo": actionHandler(
        "Thu hồi lời mời kết bạn",
        (api, p) => answerFriendRequest(api, p, "undo"),
        forgetFriendStatus,
    ),
    "/reminder/list": actionHandler("Xem nhắc hẹn", listUserReminders),
    "/reminder/edit": actionHandler("Sửa nhắc hẹn", editUserReminder, rememberReminderAct),
    "/reminder/remove": actionHandler("Xoá nhắc hẹn", removeUserReminder, rememberReminderAct),
    "/seen": actionHandler("Báo đã xem", (api, p) =>
        markSeen(api, lastInbound.get(`${p.account}:${p.thread_id}`), !!p.is_group),
    ),
    "/typing": actionHandler("Báo đang soạn", sendTyping),
    "/friends": actionHandler("Xem danh sách bạn bè", (api, p) => cachedFriends(api, p)),
    // Danh thiếp theo số: số -> uid qua danh bạ (lượt của nhân viên), không gọi findUser thẳng.
    "/card": actionHandler(
        "Gửi danh thiếp",
        (api, p) =>
            sendContactCard(api, p, normalizePhone, (phone) =>
                directory.resolve(api, p.account, phone, { purpose: p.purpose }),
            ),
        rememberSent,
    ),
    // Lượt tìm số còn lại của tài khoản (giao diện, omi-api).
    "/directory/budget": actionHandler("Xem lượt tìm số", (api, p) => ({
        status: 200,
        body: directory.budget(p.account),
    })),
    "/link": actionHandler("Gửi link", sendLinkPreview, rememberSent),
};

/** zalo-call gửi lệnh báo hiệu cuộc gọi qua phiên của bot (deploy/call.mjs). */
async function handleCallSignalRequest(req, res) {
    if (req.headers.authorization !== `Bearer ${GATEWAY_TOKEN}`) return reply(res, 401, "unauthorized");
    const payload = await readJSON(req, res);
    if (!payload) return;
    await handleCallSignal({ payload, apis, reply, res, log, isPermanent });
}

/** HTTP cho gateway: POST /send (tin nhân viên) và `extra` (vd. /accounts), cùng token. */
export function startSendServer(extra = null) {
    if (GATEWAY_TOKEN.length < 32) {
        log("", "gateway", "GATEWAY_TOKEN phải dài ít nhất 32 ký tự.");
        process.exit(1);
    }
    const server = http.createServer((req, res) => {
        if (req.method === "POST" && req.url === "/send") {
            handleSend(req, res).catch(() => reply(res, 500, "error"));
        } else if (req.method === "POST" && req.url === "/resolve") {
            handleResolve(req, res).catch(() => reply(res, 500, "error"));
        } else if (req.method === "POST" && req.url === "/react") {
            handleReact(req, res).catch(() => reply(res, 500, "error"));
        } else if (req.method === "POST" && req.url === "/recall") {
            handleRecall(req, res).catch(() => reply(res, 500, "error"));
        } else if (req.method === "POST" && req.url === "/friend/accept") {
            handleAcceptFriend(req, res).catch(() => reply(res, 500, "error"));
        } else if (req.method === "POST" && req.url === "/friend/request") {
            handleFriendRequest(req, res).catch(() => reply(res, 500, "error"));
        } else if (req.method === "POST" && req.url === "/friend/status") {
            handleFriendStatus(req, res).catch(() => reply(res, 500, "error"));
        } else if (req.method === "POST" && req.url === "/reminder") {
            handleReminder(req, res).catch(() => reply(res, 500, "error"));
        } else if (req.method === "POST" && Object.hasOwn(ACTION_ROUTES, req.url)) {
            ACTION_ROUTES[req.url](req, res).catch(() => reply(res, 500, "error"));
        } else if (req.method === "POST" && req.url === "/call/signal") {
            handleCallSignalRequest(req, res).catch(() => reply(res, 500, "error"));
        } else if (extra && req.headers.authorization === `Bearer ${GATEWAY_TOKEN}`) {
            extra(req, res, reply)
                .then((handled) => handled || reply(res, 404, "not found"))
                .catch((error) => {
                    log("", "gateway", `❌ ${req.method} ${req.url}: ${error?.message || error}`);
                    if (!res.headersSent) reply(res, 500, "error");
                });
        } else if (extra) {
            reply(res, 401, "unauthorized");
        } else {
            reply(res, 404, "not found");
        }
    });
    server.listen(LISTEN_PORT, "0.0.0.0", () => log("", "gateway", `Nhận tin trả lời tại :${LISTEN_PORT}/send`));
    return server;
}
