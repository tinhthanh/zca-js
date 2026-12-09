// Thử đồng bộ tin cũ từ điện thoại (api.syncMessages, như "Đồng bộ tin nhắn" của Zalo Web) trên chính
// phiên của bot: mở phiên thứ hai sẽ đá phiên của bot (cmd 3000, D37). Chỉ để đo trước khi làm nhập
// lịch sử vào omi: trả số liệu (bao nhiêu hội thoại, tin, loại tin, tệp, khoảng thời gian, lỗi), không
// trả nội dung, tên hay id. Điện thoại phải online và chủ tài khoản bấm xác nhận trong app Zalo.

const DAY_MS = 24 * 60 * 60 * 1000;
export const PROBE_MAX_DAYS = 90;

const ATTACH_FIELDS = [
    "type",
    "action",
    "href",
    "params",
    "thumb",
    "title",
    "description",
    "extInfo",
    "catId",
    "id",
    "childNumber",
];
/** Đính kèm có thật (giao thức đồng bộ trả cả phần tử rỗng cho tin chữ). */
const realAttach = (a) => Boolean(a && (a.href || a.type || a.params || a.thumb || a.title));
const SHORT_LABEL = /^[\w.-]{1,40}$/;

/** Dạng nội dung: rỗng, JSON (kèm tên khoá cấp đầu) hay chữ thường. Không trả giá trị. */
function contentShape(content) {
    if (!content) return { kind: "empty", keys: [] };
    if (content[0] === "{") {
        try {
            const value = JSON.parse(content);
            if (value && typeof value === "object" && !Array.isArray(value))
                return { kind: "json", keys: Object.keys(value) };
        } catch {
            // Không phải JSON: chữ thường bắt đầu bằng "{".
        }
    }
    return { kind: "text", keys: [] };
}

/** Theo từng msgType: số tin, đính kèm thật, nhãn loại đính kèm, trường có mặt, dạng nội dung. */
export function shapesByType(conversations) {
    const out = {};
    const add = (set, value) => {
        if (value !== undefined && value !== null && value !== "") set.add(value);
    };
    for (const c of conversations || []) {
        for (const m of c.messages || []) {
            const t = (out[m.msgType] ||= {
                count: 0,
                real_attachments: 0,
                attach_types: new Set(),
                attach_actions: new Set(),
                attach_fields: new Set(),
                content: {},
                json_keys: new Set(),
                quotes: 0,
            });
            t.count++;
            if (m.meta?.quote) t.quotes++;
            for (const a of m.meta?.attachs || []) {
                if (!realAttach(a)) continue;
                t.real_attachments++;
                // type/action là nhãn ngắn của Zalo ("photo", "recommened.link"...); giá trị dài thì không ghi.
                if (SHORT_LABEL.test(a.type || "")) add(t.attach_types, a.type);
                if (SHORT_LABEL.test(a.action || "")) add(t.attach_actions, a.action);
                for (const f of ATTACH_FIELDS)
                    if (a[f] !== undefined && a[f] !== "" && a[f] !== 0) t.attach_fields.add(f);
            }
            const shape = contentShape(m.content);
            t.content[shape.kind] = (t.content[shape.kind] || 0) + 1;
            for (const k of shape.keys) t.json_keys.add(k);
        }
    }
    for (const t of Object.values(out)) {
        for (const k of ["attach_types", "attach_actions", "attach_fields", "json_keys"]) t[k] = [...t[k]].sort();
    }
    return out;
}

/** Số liệu của một lần syncMessages (SyncMessagesResponse), không có nội dung tin. */
export function summarizeSync(result, { from, startedAt, finishedAt }) {
    const conversations = result?.conversations || [];
    const byMsgType = {};
    let messages = 0;
    let withAttachments = 0;
    let attachments = 0;
    let quotes = 0;
    let unknownSender = 0;
    let oldest = 0;
    let newest = 0;
    let maxPerConversation = 0;
    let emptyConversations = 0;
    const kinds = { user: 0, group: 0, unresolved: 0 };
    for (const c of conversations) {
        if (!c.threadId) kinds.unresolved++;
        else if (c.type === 1) kinds.group++;
        else kinds.user++;
        const list = c.messages || [];
        if (!list.length) emptyConversations++;
        maxPerConversation = Math.max(maxPerConversation, list.length);
        for (const m of list) {
            messages++;
            byMsgType[m.msgType] = (byMsgType[m.msgType] || 0) + 1;
            const n = (m.meta?.attachs || []).filter(realAttach).length;
            if (n) withAttachments++;
            attachments += n;
            if (m.meta?.quote) quotes++;
            if (!m.uidFrom) unknownSender++;
            if (m.ts && (!oldest || m.ts < oldest)) oldest = m.ts;
            if (m.ts > newest) newest = m.ts;
        }
    }
    return {
        from: new Date(from).toISOString(),
        ms: finishedAt - startedAt,
        conversations: { total: conversations.length, ...kinds, empty: emptyConversations },
        messages: {
            total: messages,
            by_msg_type: byMsgType,
            with_attachments: withAttachments,
            attachments,
            quotes,
            unknown_sender: unknownSender,
            max_per_conversation: maxPerConversation,
            oldest: oldest ? new Date(oldest).toISOString() : null,
            newest: newest ? new Date(newest).toISOString() : null,
        },
        errors: (result?.errors || []).map((e) => e.code),
        by_type: shapesByType(conversations),
    };
}

/** Một lần thử cho một tài khoản (chỉ trong RAM). */
export class SyncProbe {
    constructor() {
        this.status = "idle"; // idle | waiting_phone | syncing | done | error
        this.progress = null;
        this.result = null;
        this.error = null;
        this.startedAt = 0;
    }

    get busy() {
        return this.status === "waiting_phone" || this.status === "syncing";
    }

    toJSON() {
        return { status: this.status, progress: this.progress, result: this.result, error: this.error };
    }

    /** Bắt đầu đồng bộ `days` ngày gần nhất; chạy nền, xem kết quả qua toJSON(). */
    start(api, days, log = () => {}) {
        const from = Date.now() - Math.min(Math.max(days, 1), PROBE_MAX_DAYS) * DAY_MS;
        this.status = "waiting_phone";
        this.progress = null;
        this.result = null;
        this.error = null;
        this.startedAt = Date.now();
        void (async () => {
            try {
                const result = await api.syncMessages({
                    from,
                    onProgress: (p) => {
                        if (p.type !== "device_status") this.status = "syncing";
                        this.progress = p;
                    },
                });
                this.result = summarizeSync(result, { from, startedAt: this.startedAt, finishedAt: Date.now() });
                this.status = "done";
                log(
                    `Thử đồng bộ xong: ${this.result.conversations.total} hội thoại, ${this.result.messages.total} tin.`,
                );
            } catch (error) {
                this.error = String(error?.message || error).slice(0, 300);
                this.status = "error";
                log(`Thử đồng bộ lỗi: ${this.error}`);
            }
        })();
    }
}
