// Chuyển tin/sự kiện Zalo thành chữ hiển thị được trong Libredesk (hàm thuần, không gọi mạng).
// Dựa trên payload thật ghi lại từ zca-js: chat.recommended (link, danh thiếp),
// group.poll, chat.sticker, quote, reaction, undo, group_event, friend_event.

import { FriendEventType } from "../dist/index.js";
import { cardText } from "./cards.mjs";

const REACTION_EMOJI = {
    "/-heart": "❤️",
    "/-strong": "👍",
    ":>": "😆",
    ":o": "😮",
    ":-((": "😢",
    ":-h": "😡",
    ":-*": "😘",
    ":')": "😂",
    "/-shit": "💩",
    "/-rose": "🌹",
    "/-break": "💔",
    "/-weak": "👎",
    ";xx": "😍",
    ";-/": "😕",
    ";-)": "😉",
    "/-fade": "🌸",
    "/-li": "☀️",
    "/-bd": "🎂",
    "/-bome": "💣",
    "/-ok": "👌",
    "/-v": "✌️",
    "/-thanks": "🙏",
    "/-punch": "👊",
    "/-share": "↗️",
    "_()_": "🙏",
    "/-no": "🙅",
    "/-bad": "👎",
    "/-loveu": "🤟",
};

function parseJson(value) {
    if (typeof value !== "string" || !value.trim().startsWith("{")) return null;
    try {
        return JSON.parse(value);
    } catch {
        return null;
    }
}

function joinLines(...lines) {
    return lines.filter((line) => typeof line === "string" && line.trim()).join("\n");
}

/** Tìm toạ độ trong content/params với các tên khoá thường gặp. */
export function findCoordinates(content) {
    const sources = [content, parseJson(content?.params), parseJson(content?.description)].filter(Boolean);
    for (const src of sources) {
        const lat = src.latitude ?? src.lat;
        const lng = src.longitude ?? src.lng ?? src.long ?? src.lon;
        if (Number.isFinite(Number(lat)) && Number.isFinite(Number(lng)) && lat !== "" && lng !== "") {
            return { lat: Number(lat), lng: Number(lng) };
        }
    }
    return null;
}

/** Nhật ký cuộc gọi (chat.recommended, action recommened.misscall/...): params có callId, duration (giây), calltype. */
export function callText(action, params) {
    const kind = Number(params.calltype) === 1 ? "video" : "thoại";
    if (String(action || "").includes("misscall")) return `📞 Cuộc gọi ${kind} nhỡ`;
    const seconds = Number(params.duration) || 0;
    if (seconds <= 0) return `📞 Cuộc gọi ${kind}`;
    const mm = Math.floor(seconds / 60);
    const ss = String(seconds % 60).padStart(2, "0");
    return `📞 Cuộc gọi ${kind} · ${mm}:${ss}`;
}

/** Chữ hiển thị cho một tin Zalo (không gồm phần file tải về). */
// Hành động của tin group.poll (thử thật 25/11/2026: tạo rồi bỏ phiếu từ app Zalo).
const POLL_VERBS = { create: "tạo bình chọn", vote: "bỏ phiếu" };

/** Id bình chọn của tin group.poll; null nếu không phải bình chọn hoặc thiếu id. */
export function pollIdOf(message) {
    const data = message.data || {};
    if (data.msgType !== "group.poll") return null;
    const c = data.content && typeof data.content === "object" ? data.content : {};
    const params = parseJson(c.params) || {};
    const id = Number(params.pollId ?? params.poll_id ?? c.pollId);
    return Number.isFinite(id) && id > 0 ? id : null;
}

/**
 * Các dòng thêm từ getPollDetail: phương án (tạo) hoặc phương án người bỏ phiếu chọn và
 * số phiếu hiện tại (bỏ phiếu). Tin group.poll chỉ có câu hỏi, không có phương án.
 */
export function pollDetailText(detail, action, voterId) {
    const options = Array.isArray(detail?.options) ? detail.options.filter((o) => o && o.content) : [];
    if (!options.length) return "";
    if (action === "create") return options.map((o) => `• ${o.content}`).join("\n");
    const chosen = options.filter((o) => Array.isArray(o.voters) && o.voters.map(String).includes(String(voterId)));
    return joinLines(
        chosen.length ? `Chọn: ${chosen.map((o) => o.content).join(", ")}` : "",
        `Kết quả: ${options.map((o) => `${o.content} (${Number(o.votes) || 0})`).join(" · ")}`,
    );
}

/**
 * Tin chữ có định dạng (đậm, nghiêng, gạch chân, màu, cỡ chữ... từ nút "Định dạng tin nhắn"): msgType webchat như tin
 * chữ thường nhưng content là object { title: chữ, action: "rtf", params: '{"styles":[...]}' }. Trả về chữ; null nếu
 * không phải (thông báo hệ thống webchat cũng là object nhưng không có styles).
 */
export function styledText(message) {
    const data = message.data || {};
    const c = data.content;
    if (data.msgType !== "webchat" || !c || typeof c !== "object" || typeof c.title !== "string") return null;
    const params = parseJson(c.params) || {};
    if (c.action !== "rtf" && !Array.isArray(params.styles)) return null;
    return c.title;
}

/** Thẻ "zinstant" của tin chat.webcontent: {action, label, url}; null với tin khác. */
export function zinstantCard(message) {
    const data = message.data || {};
    if (data.msgType !== "chat.webcontent") return null;
    const c = data.content && typeof data.content === "object" ? data.content : {};
    const params = parseJson(c.params) || {};
    return {
        action: c.action || "",
        label: params.customMsg?.msg?.vi || params.customMsg?.msg?.en || c.title || "",
        url: params.pcItem?.data_url || params.item?.data_url || "",
    };
}

export function describeContent(message) {
    const data = message.data || {};
    const content = data.content;
    if (typeof content === "string") return content;
    const styled = styledText(message);
    if (styled != null) return styled;
    const type = data.msgType || "attachment";
    const c = content && typeof content === "object" ? content : {};
    const params = parseJson(c.params) || {};
    switch (type) {
        case "chat.recommended":
            if (params.callId != null) return callText(c.action, params);
            if (c.action === "recommened.user") {
                const card = parseJson(c.description) || {};
                return joinLines(
                    `👤 Danh thiếp: ${c.title || "(không tên)"}`,
                    card.qrCodeUrl && `Mã QR: ${card.qrCodeUrl}`,
                );
            }
            if (c.action === "recommened.link" && c.href && (c.title || "").includes(c.href)) {
                // Khách gõ câu có link, Zalo gắn thẻ xem trước: title là câu khách gõ, description là tiêu đề trang
                // (thử thật 01/12/2026). Câu của khách trước, rồi thẻ "🔗 tiêu đề trang" + URL (như Messenger).
                const page = c.description || params.mediaTitle || params.src || c.href;
                return joinLines(c.title, `🔗 ${page}`, c.href);
            }
            return joinLines(
                `🔗 ${c.title || c.href || "Liên kết"}`,
                !(c.title || "").includes(c.href || "\u0000") && c.href,
                c.description,
            );
        case "chat.link":
            return joinLines(`🔗 ${c.title || c.href || "Liên kết"}`, c.href, c.description);
        case "group.poll": {
            const question = params.question || c.title || "";
            const verb = POLL_VERBS[c.action] || "cập nhật bình chọn";
            return `📊 ${params.dName || data.dName || "Thành viên"} ${verb}: ${question}`;
        }
        case "chat.location.new": {
            const where = findCoordinates(c);
            return joinLines(
                `📍 Vị trí${c.title ? `: ${c.title}` : ""}`,
                c.description,
                where && `https://maps.google.com/?q=${where.lat},${where.lng}`,
            );
        }
        case "chat.todo":
            return joinLines(`✅ Việc cần làm: ${c.title || params.content || ""}`, c.description);
        case "chat.sticker":
            return MEDIA_LABELS["chat.sticker"];
        case "chat.webcontent":
            // Thẻ "zinstant" (tài khoản ngân hàng, nhắc hẹn...): chỉ có nhãn và link tới thẻ đã render (cards.mjs).
            return cardText(zinstantCard(message));
        case "chat.ecard":
            // Thẻ hệ thống (nhắc hẹn, ...): href chỉ là ảnh nền của thẻ.
            return joinLines(`🎴 ${c.title || "Thẻ"}`, c.description);
        default: {
            // Tin có tệp mà bot không tải được (quá lớn, link hết hạn): nhãn + link gốc.
            const media = mediaSummary(message);
            if (media) {
                const href = typeof c.href === "string" && /^https?:\/\//.test(c.href) ? c.href : "";
                return joinLines(media, href);
            }
            const parts = [c.title, c.description, c.href].filter((v) => typeof v === "string" && v.trim());
            return `[${type}]${parts.length ? " " + parts.join(" ") : ""}`;
        }
    }
}

/**
 * Nhãn tin "Quan trọng" / "Khẩn cấp" (menu "Tùy chọn thêm" của Zalo): data.specialMsgType 1 / 2 (thử thật
 * 01/12/2026: 1 = quan trọng). "" nếu tin thường.
 */
export function urgencyLabel(message) {
    const kind = Number(message.data?.specialMsgType ?? message.data?.urgency) || 0;
    if (kind === 1) return "❗ Quan trọng";
    if (kind === 2) return "🚨 Khẩn cấp";
    return "";
}

/**
 * Tin khách chuyển tiếp từ cuộc trò chuyện khác (Zalo ghi `data.reference.type` 3, kèm fwLvl): dòng nhãn đầu tin để
 * nhân viên biết đây không phải lời khách tự viết; giao diện VetGo vẽ thành nhãn "Đã chuyển tiếp".
 */
export const FORWARDED_LABEL = "🔁 Tin được chuyển tiếp";

export function forwardedLabel(message) {
    return Number(message.data?.reference?.type) === 3 ? FORWARDED_LABEL : "";
}

/** Thẻ chat.ecard luôn do Zalo tạo (nhắc hẹn, "đã đồng ý kết bạn"...): ghi chú, không phải tin khách. */
function ecardNotice(data) {
    const c = data.content && typeof data.content === "object" ? data.content : {};
    const title = typeof c.title === "string" ? c.title.trim() : "";
    const description = typeof c.description === "string" ? c.description.trim() : "";
    const fromZalo = data.uidFrom === "0" || data.dName === "Zalo";
    if (title.startsWith("⏰") && !fromZalo) {
        // Thẻ lúc tạo nhắc hẹn; thay cho tin webchat "… tạo nhắc hẹn mới …" (bị bỏ).
        return joinLines(title, description, data.dName && `Người tạo: ${data.dName}`);
    }
    if (!title && description) {
        const friend = description.match(/^(.+?) just became your friend\.?$/i);
        if (friend) return `🤝 ${friend[1]} đã trở thành bạn bè`;
        if (/kết bạn/i.test(description)) return `🤝 ${description}`;
        return description;
    }
    return joinLines(`🎴 ${title || "Thẻ"}`, description);
}

/** Tin hệ thống webchat trùng với thẻ nhắc hẹn (thẻ có đủ ngày giờ): bỏ qua. */
export function isRedundantNotice(message) {
    const data = message.data || {};
    const c = data.content;
    if (data.msgType !== "webchat" || !c || typeof c !== "object") return false;
    // Zalo dịch theo ngôn ngữ của tài khoản: params.msg có cả mẫu vi và en.
    return /tạo nhắc hẹn mới|created a new (time )?reminder/i.test(`${c.title || ""} ${c.description || ""}`);
}

/** Thông báo hệ thống của Zalo ("Bạn vừa kết bạn với ...") có msgType webchat nhưng
 *  content là object: không phải tin khách, nên thành ghi chú. Trả về chữ hoặc null. */
export function systemNoticeText(message) {
    const data = message.data || {};
    const c = data.content;
    if (data.msgType === "chat.ecard") return ecardNotice(data);
    if (data.msgType !== "webchat" || !c || typeof c !== "object") return null;
    // Tin khách gõ có định dạng: tin thật, không phải thông báo.
    if (styledText(message) != null) return null;
    return [c.title, c.description].filter((v) => typeof v === "string" && v.trim()).join("\n") || null;
}

// Tin có tệp: nhãn ngắn thay cho "[chat.photo] URL" khi tóm tắt.
const MEDIA_LABELS = {
    "chat.photo": "🖼️ Ảnh",
    "chat.video.msg": "🎬 Video",
    "chat.voice": "🎤 Tin thoại",
    "chat.gif": "🖼️ GIF",
    "chat.doodle": "✏️ Hình vẽ",
    "chat.sticker": "🧩 Sticker",
};

function mediaSummary(message) {
    const type = message.data?.msgType;
    const c = message.data?.content;
    if (!c || typeof c !== "object") return null;
    const title = typeof c.title === "string" && !/^https?:\/\//.test(c.title.trim()) ? c.title.trim() : "";
    if (type === "share.file") return `📎 ${title || "Tệp"}`;
    if (!MEDIA_LABELS[type]) return null;
    return title && type !== "chat.sticker" ? `${MEDIA_LABELS[type]}: ${title}` : MEDIA_LABELS[type];
}

/** Kích thước tệp cho nhân viên đọc, vd. 27919601 -> "26,6 MB" (MiB, dấu phẩy thập phân). */
export function formatBytes(bytes) {
    const mb = Number(bytes) / (1024 * 1024);
    if (!Number.isFinite(mb) || mb <= 0) return "";
    const rounded = mb >= 10 ? Math.round(mb * 10) / 10 : Math.round(mb * 100) / 100;
    return `${String(rounded).replace(".", ",")} MB`;
}

/**
 * Tin có tệp vượt giới hạn tải về (GATEWAY_MAX_FILE_MB): nhãn kèm kích thước, lời giải thích
 * và link gốc. Link CDN của Zalo hết hạn sau một thời gian nên nhắc mở sớm hoặc xem trên Zalo.
 */
export function tooLargeText(message, bytes, limitBytes) {
    const c = message.data?.content && typeof message.data.content === "object" ? message.data.content : {};
    const size = formatBytes(bytes);
    const limit = formatBytes(limitBytes);
    const href = typeof c.href === "string" && /^https?:\/\//.test(c.href) ? c.href : "";
    return joinLines(
        `${mediaSummary(message) || "📎 Tệp"}${size ? ` (${size})` : ""}`,
        `⚠️ Tệp lớn hơn giới hạn ${limit || "tải về"} nên không lưu được vào hộp thư. ` +
            (href ? "Mở link bên dưới sớm (link Zalo sẽ hết hạn) hoặc xem trên Zalo." : "Xem trên Zalo."),
        href,
    );
}

/** Dòng tóm tắt một tin để nhớ (cho thu hồi/reaction) và để trích dẫn. */
export function summarize(message) {
    const text = (mediaSummary(message) || describeContent(message)).replace(/\s+/g, " ").trim();
    return text.length > 200 ? `${text.slice(0, 199)}…` : text;
}

/**
 * "Tên: nội dung" của tin được trích dẫn, hoặc "" nếu không có quote.
 * Zalo không gửi chữ của tin có tệp (ảnh, video...) trong quote: `remembered(quote)` trả
 * tóm tắt bot đã nhớ của tin gốc (vd. "Chú thích 🎬 Video"), không có thì "[Tệp đính kèm]".
 * Trích dẫn 1-1 gửi từ Zalo Web/zca-js không kèm `attach` nữa (chỉ nhóm có `qmsgAttach`):
 * vẫn tra tin gốc theo id, nếu không dòng trích dẫn bị bỏ hẳn (canary 24/11/2026).
 */
export function quoteText(message, remembered = () => "") {
    const quote = message.data?.quote;
    if (!quote || typeof quote !== "object") return "";
    const body =
        (typeof quote.msg === "string" && quote.msg.trim()) ||
        remembered(quote) ||
        (quote.attach ? "[Tệp đính kèm]" : "");
    if (!body) return "";
    return quote.fromD ? `${quote.fromD}: ${body}` : body;
}

/**
 * Mã Zalo của tin được trả lời (globalMsgId, cùng loại với message_id bot gửi gateway): gateway nối tin trả lời với
 * đúng tin gốc trong Libredesk, giao diện bấm trích dẫn là tới tin đó, trích ảnh thì hiện đúng ảnh. "" khi không có.
 */
export function quoteId(message) {
    const quote = message.data?.quote;
    if (!quote || typeof quote !== "object") return "";
    const id = quote.globalMsgId ?? "";
    return id === "" || id === 0 || id === "0" ? "" : String(id);
}

export function reactionEmoji(icon) {
    return REACTION_EMOJI[icon] || icon || "❓";
}

/** Emoji nhân viên chọn -> mã cảm xúc Zalo; "" (bỏ cảm xúc) giữ nguyên; null nếu Zalo không có. */
export function reactionIcon(emoji) {
    if (emoji === "") return "";
    const bare = (s) => String(s).replace(/\uFE0F/g, "");
    const hit = Object.entries(REACTION_EMOJI).find(([, e]) => bare(e) === bare(emoji));
    return hit ? hit[0] : null;
}

/** Chữ ghi chú cho reaction: emoji (hoặc bỏ cảm xúc) + tin được thả, kèm người gửi tin trong nhóm. */
export function reactionText(icon, target, isGroup) {
    const action = icon ? reactionEmoji(icon) : "Bỏ cảm xúc";
    if (!target) return `${action} vào một tin cũ (bot không còn nhớ nội dung)`;
    const owner = isGroup && target.sender ? ` của ${target.sender}` : "";
    return `${action} vào tin${owner} «${target.summary}»`;
}

// Cài đặt nhóm Zalo (groupSetting) -> nhãn cho nhân viên.
const GROUP_SETTING_LABELS = {
    blockName: "Chỉ trưởng/phó nhóm đổi tên, ảnh nhóm",
    signAdminMsg: "Làm nổi tin của trưởng/phó nhóm",
    addMemberOnly: "Chỉ trưởng/phó nhóm thêm thành viên",
    setTopicOnly: "Chỉ trưởng/phó nhóm ghim tin, tạo ghi chú, nhắc hẹn",
    enableMsgHistory: "Thành viên mới xem được tin cũ",
    joinAppr: "Duyệt thành viên mới",
    lockCreatePost: "Khoá tạo ghi chú, nhắc hẹn",
    lockCreatePoll: "Khoá tạo bình chọn",
    lockSendMsg: "Chỉ trưởng/phó nhóm được gửi tin",
    lockViewMember: "Ẩn danh sách thành viên",
};

/** Dòng mô tả các cài đặt nhóm đã đổi so với lần trước; [] nếu không biết lần trước. */
export function groupSettingChanges(previous, next) {
    if (!previous || !next) return [];
    return Object.entries(GROUP_SETTING_LABELS)
        .filter(([key]) => key in next && Boolean(previous[key]) !== Boolean(next[key]))
        .map(([key, label]) => `${label}: ${next[key] ? "bật" : "tắt"}`);
}

/** Chữ cho group_event; null nếu loại sự kiện không đáng ghi chú. Ghi chú, nhắc hẹn
 *  và ghim ghi chú không xử lý ở đây: Zalo đã gửi kèm tin hệ thống webchat. */
export function groupEventText(event, previousSetting = null) {
    const d = event.data || {};
    const names = (d.updateMembers || [])
        .map((m) => (typeof m === "string" ? m : m?.dName))
        .filter(Boolean)
        .join(", ");
    switch (event.type) {
        case "join":
            return `${names || "Thành viên mới"} đã vào nhóm`;
        case "leave":
            return `${names || "Một thành viên"} đã rời nhóm`;
        case "remove_member":
            return `${names || "Một thành viên"} bị mời ra khỏi nhóm`;
        case "block_member":
            return `${names || "Một thành viên"} bị chặn khỏi nhóm`;
        case "update":
            return d.groupName ? `Nhóm đổi tên thành «${d.groupName}»` : "Thông tin nhóm thay đổi";
        case "add_admin":
            return `${names || "Một thành viên"} được làm phó nhóm`;
        case "remove_admin":
            return `${names || "Một thành viên"} không còn là phó nhóm`;
        case "new_link":
            return "Nhóm tạo link mời mới";
        case "update_avatar":
            return "Nhóm đổi ảnh đại diện";
        case "update_setting": {
            const changes = groupSettingChanges(previousSetting, d.groupSetting);
            return changes.length ? `Cài đặt nhóm thay đổi:\n${changes.join("\n")}` : "Cài đặt nhóm thay đổi";
        }
        case "join_request": {
            const count = (d.uids || []).length || 1;
            return `${count} người xin vào nhóm${d.totalPending ? ` (đang chờ duyệt: ${d.totalPending})` : ""}`;
        }
        case "accept_remind":
            return `${(d.updateMembers || []).length || 1} người tham gia nhắc hẹn`;
        case "reject_remind":
            return `${(d.updateMembers || []).length || 1} người từ chối nhắc hẹn`;
        default:
            return null;
    }
}

/** Sự kiện bạn bè -> {threadId, kind, text} để ghi chú/chuyển; null nếu bỏ qua.
 *  `kind` là "request" (lời mời từ người khác: thành tin của khách) hoặc "note".
 *  zca-js đặt threadId của REQUEST/UNDO/REJECT là toUid (có thể là chính mình),
 *  nên lấy phía còn lại theo ownId. */
export function friendEventInfo(event, ownId) {
    const d = event.data;
    const other = (r) => (String(r?.fromUid) === String(ownId) ? r?.toUid : r?.fromUid);
    switch (event.type) {
        case FriendEventType.REQUEST: {
            const fromMe = String(d?.fromUid) === String(ownId);
            const msg = typeof d?.message === "string" ? d.message.trim() : "";
            if (fromMe) {
                return {
                    threadId: d?.toUid,
                    kind: "note",
                    text: `Chủ tài khoản đã gửi lời mời kết bạn${msg ? `: «${msg}»` : ""}`,
                };
            }
            return { threadId: d?.fromUid, kind: "request", text: joinLines("🤝 Lời mời kết bạn", msg && `«${msg}»`) };
        }
        case FriendEventType.UNDO_REQUEST:
            return { threadId: other(d), kind: "note", text: "Lời mời kết bạn đã bị thu hồi" };
        case FriendEventType.REJECT_REQUEST:
            return { threadId: other(d), kind: "note", text: "Lời mời kết bạn bị từ chối" };
        case FriendEventType.ADD:
            // Zalo đã gửi tin hệ thống "Bạn vừa kết bạn với ..." (ghi chú ℹ️): không lặp.
            return null;
        case FriendEventType.REMOVE:
            return { threadId: event.threadId, kind: "note", text: "Đã huỷ kết bạn" };
        case FriendEventType.BLOCK:
            return { threadId: event.threadId, kind: "note", text: "Chủ tài khoản đã chặn người này" };
        case FriendEventType.UNBLOCK:
            return { threadId: event.threadId, kind: "note", text: "Chủ tài khoản đã bỏ chặn người này" };
        default:
            return null;
    }
}

/** LRU nhỏ nhớ tin gần đây theo khoá (account + cliMsgId/msgId). */
/** Trường zca-js cần để gửi trích dẫn một tin (sendMessage `quote`): lưu gọn xuống file thay cho nguyên tin. */
const QUOTE_FIELDS = ["msgId", "cliMsgId", "uidFrom", "msgType", "content", "propertyExt", "ts", "ttl"];

export function quoteFields(data) {
    const out = {};
    for (const key of QUOTE_FIELDS) if (data?.[key] !== undefined) out[key] = data[key];
    return out;
}

/** Dòng trích dẫn bằng chữ khi bot không còn dữ liệu để gửi trích dẫn thật (chỉ còn tóm tắt đã nhớ). */
export function quoteFallbackText(text, remembered) {
    const summary = String(remembered?.summary || "").trim();
    return summary ? `↪ «${summary}»\n${text}` : text;
}

export class RecentMessages {
    constructor(max = 4096) {
        this.max = max;
        this.items = new Map();
    }
    remember(keys, value) {
        for (const key of keys.filter(Boolean)) {
            this.items.delete(key);
            this.items.set(key, value);
        }
        while (this.items.size > this.max) this.items.delete(this.items.keys().next().value);
    }
    get(key) {
        return key ? this.items.get(key) : undefined;
    }
    /** Bỏ mọi khoá bắt đầu bằng prefix (vd. `${account}:` của tài khoản vừa gỡ); trả về số khoá bỏ. */
    forget(prefix) {
        let n = 0;
        for (const key of [...this.items.keys()]) {
            if (key.startsWith(prefix)) {
                this.items.delete(key);
                n++;
            }
        }
        return n;
    }
    /** Các cặp [key, value] để lưu xuống file (cũ trước, mới sau). */
    entries() {
        return [...this.items];
    }
    /** Nạp lại từ entries() đã lưu; bỏ qua dữ liệu hỏng. */
    restore(entries) {
        if (!Array.isArray(entries)) return;
        for (const entry of entries) {
            if (Array.isArray(entry) && typeof entry[0] === "string") this.remember([entry[0]], entry[1]);
        }
    }
}

/** Trường của sự kiện voip được phép in nguyên giá trị: định danh và trạng thái, không có địa chỉ relay/RTP, session hay extendData. */
const VOIP_SAFE_FIELDS = [
    "callId",
    "callerId",
    "calleeId",
    "uidFrom",
    "idTo",
    "groupId",
    "callType",
    "calltype",
    "type",
    "typeRequest",
    "isVideo",
    "status",
    "reason",
    "duration",
];

/**
 * Một dòng log cho sự kiện điều khiển cuộc gọi (act_type "voip"), dùng khi dò xem phiên Web có nhận lời mời gọi không.
 * Chỉ in tên khoá và giá trị của các trường an toàn; payload chưa từng thấy nên đọc khoan dung.
 */
export function voipSummary(control) {
    const content = control && typeof control === "object" ? control : {};
    const data = content.data && typeof content.data === "object" ? content.data : {};
    const safe = [];
    for (const source of [content, data]) {
        for (const key of VOIP_SAFE_FIELDS) {
            const value = source[key];
            if (value == null || typeof value === "object") continue;
            const text = String(value).slice(0, 40);
            if (!safe.some((item) => item.startsWith(`${key}=`))) safe.push(`${key}=${text}`);
        }
    }
    const dataKind =
        typeof content.data === "string" ? "string" : Array.isArray(content.data) ? "array" : typeof content.data;
    const keys = (obj) => Object.keys(obj).sort().join(",");
    return [
        `act=${String(content.act ?? "?").slice(0, 40)}`,
        ...safe,
        `keys=[${keys(content)}]`,
        `data(${dataKind})=[${keys(data)}]`,
    ].join(" ");
}
