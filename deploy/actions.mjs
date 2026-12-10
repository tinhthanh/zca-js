// Thao tác Zalo theo hội thoại cho gateway (hộp thư omi): kết bạn theo uid, lời mời đang chờ (nhận / đã gửi),
// nhắc hẹn 1-1 (xem, sửa, xoá), đã xem / đang soạn, danh thiếp, link có xem trước.
// Hàm thuần nhận `api` của zca-js và trả {status, body}: test không cần Zalo (deploy/tests/deploy.test.mjs).
import { ThreadType, ZaloApiError } from "../dist/index.js";
import { limitedBody } from "./directory.mjs";

const UID = /^\d{5,25}$/;
const REPEATS = new Set([0, 1, 2, 3]); // ReminderRepeatMode: không lặp, hằng ngày, hằng tuần, hằng tháng
const MAX_TITLE = 1000;
const MAX_LINK = 2000;

const bad = (error) => ({ status: 400, body: { error } });

/** Lỗi Zalo thô cho gateway: 502 kèm mã gốc (null nếu là lỗi mạng). */
export function zaloFailure(error, extra = {}) {
    const code = error instanceof ZaloApiError && error.code != null ? error.code : null;
    return { status: 502, body: { ...extra, code, error: String(error?.message || error) } };
}

function uidOf(value) {
    const uid = String(value ?? "").trim();
    return UID.test(uid) ? uid : null;
}

/**
 * Kết bạn với `uid` (đã biết, vd. khách của một hội thoại): đã là bạn -> friend; đã mời -> sent; khách đã mời mình
 * -> đồng ý luôn -> friend; chưa có gì -> gửi lời mời -> sent. `action` cho biết lần gọi này đã làm gì: `sent` (vừa
 * gửi lời mời), `accepted` (vừa đồng ý lời mời của khách), `none` (đã là bạn hay đã mời từ trước: không đổi gì).
 * `info` gộp vào body (uid, tên... khi tra từ số).
 */
export async function befriend(api, uid, message = "", info = { uid }) {
    const ok = (status, action) => ({ status: 200, body: { status, action, ...info } });
    try {
        const state = await api.getFriendRequestStatus(uid);
        if (state?.is_friend) return ok("friend", "none");
        if (state?.is_requested) return ok("sent", "none");
        if (state?.is_requesting) {
            await api.acceptFriendRequest(uid);
            return ok("friend", "accepted");
        }
        await api.sendFriendRequest(message, uid);
        return ok("sent", "sent");
    } catch (error) {
        const code = error instanceof ZaloApiError ? error.code : null;
        // 225: đã là bạn; 222: khách đã mời mình, Zalo coi lời mời là chấp nhận.
        if (code === 225) return ok("friend", "none");
        if (code === 222) return ok("friend", "accepted");
        if (code === 215) {
            return { status: 403, body: { status: "blocked", code: 215, error: "Khách đã chặn tài khoản Zalo này." } };
        }
        return zaloFailure(error, { status: "error" });
    }
}

/** POST /friend/request-uid {uid, message?}: kết bạn với khách của hội thoại (không tra số điện thoại). */
export async function requestFriendByUid(api, payload) {
    const uid = uidOf(payload?.uid);
    if (!uid) return bad("uid phải là uid Zalo (chữ số).");
    const message = typeof payload?.message === "string" ? payload.message.slice(0, 500) : "";
    return befriend(api, uid, message);
}

/**
 * Lời mời kết bạn đang chờ: `received` (khách mời mình, kể cả lúc bot tắt) từ getFriendRecommendations
 * (recommType 2), `sent` (mình đã mời) từ getSentFriendRequest (Zalo trả mã 112 khi danh sách trống).
 */
export async function listFriendRequests(api) {
    try {
        const recomm = await api.getFriendRecommendations();
        const received = (recomm?.recommItems || [])
            .map((item) => item?.dataInfo)
            .filter((d) => d && d.recommType === 2 && d.userId)
            .map((d) => ({
                uid: String(d.userId),
                name: d.displayName || d.zaloName || "",
                avatar: d.avatar || "",
                message: d.recommInfo?.message || "",
                time: Number(d.recommTime) || 0,
            }));
        let sentMap = {};
        try {
            sentMap = (await api.getSentFriendRequest()) || {};
        } catch (error) {
            if (!(error instanceof ZaloApiError && error.code === 112)) throw error;
        }
        const sent = Object.values(sentMap)
            .filter((s) => s?.userId)
            .map((s) => ({
                uid: String(s.userId),
                name: s.displayName || s.zaloName || "",
                avatar: s.avatar || "",
                message: s.fReqInfo?.message || "",
                time: Number(s.fReqInfo?.time) || 0,
            }));
        const newest = (a, b) => b.time - a.time;
        return { status: 200, body: { received: received.sort(newest), sent: sent.sort(newest) } };
    } catch (error) {
        return zaloFailure(error);
    }
}

/** Từ chối lời mời khách gửi (`reject`) hay thu hồi lời mời mình đã gửi (`undo`). */
export async function answerFriendRequest(api, payload, action) {
    const uid = uidOf(payload?.uid);
    if (!uid) return bad("uid phải là uid Zalo (chữ số).");
    try {
        if (action === "reject") await api.rejectFriendRequest(uid);
        else if (action === "undo") await api.undoFriendRequest(uid);
        else return bad("Thao tác không hợp lệ.");
        return { status: 200, body: { ok: true } };
    } catch (error) {
        return zaloFailure(error);
    }
}

/** Kiểm nội dung nhắc hẹn chung cho tạo và sửa; trả {options} hay {error}. */
export function reminderOptions(payload) {
    const title = typeof payload?.title === "string" ? payload.title.trim() : "";
    if (!title) return { error: "Thiếu nội dung nhắc hẹn." };
    if ([...title].length > MAX_TITLE) return { error: "Nội dung nhắc hẹn quá dài." };
    const startTime = payload?.start_time;
    if (!Number.isSafeInteger(startTime) || startTime <= 0)
        return { error: "start_time phải là thời điểm (ms epoch)." };
    const repeat = payload?.repeat ?? 0;
    if (!REPEATS.has(repeat)) return { error: "repeat phải là 0 (không lặp), 1 (ngày), 2 (tuần) hay 3 (tháng)." };
    const options = { title, startTime, repeat };
    if (typeof payload.emoji === "string" && payload.emoji.trim()) options.emoji = payload.emoji.trim();
    return { options };
}

/** Nhắc hẹn 1-1 dạng gọn cho gateway. */
export function reminderView(r) {
    return {
        reminder_id: String(r?.reminderId ?? ""),
        title: r?.params?.title || "",
        emoji: r?.emoji || "",
        start_time: Number(r?.startTime) || 0,
        repeat: Number(r?.repeat) || 0,
        creator_uid: r?.creatorUid ? String(r.creatorUid) : "",
        created_at: Number(r?.createTime) || 0,
    };
}

/** Nhắc hẹn 1-1 trong hội thoại với khách (cả do khách tạo), sớm nhất trước. */
export async function listUserReminders(api, payload) {
    const threadId = uidOf(payload?.thread_id);
    if (!threadId) return bad("thread_id phải là uid Zalo (chữ số).");
    try {
        const list = await api.getListReminder({ page: 1, count: 50 }, threadId, ThreadType.User);
        const reminders = (Array.isArray(list) ? list : [])
            .map(reminderView)
            .filter((r) => r.reminder_id)
            .sort((a, b) => a.start_time - b.start_time);
        return { status: 200, body: { reminders } };
    } catch (error) {
        // Khách chưa có nhắc hẹn nào: Zalo trả error_code -1 kèm dữ liệu null (đo 10/12/2026: 11/14 hội thoại),
        // không phải lỗi. Trả danh sách rỗng, kẻo khung Zalo hiện lỗi "null" và log báo 502.
        if (noReminders(error)) return { status: 200, body: { reminders: [] } };
        return zaloFailure(error);
    }
}

/** Lỗi -1 "null" của board/oneone/list nghĩa là chưa có nhắc hẹn nào. */
export function noReminders(error) {
    if (!(error instanceof ZaloApiError) || Number(error.code) !== -1) return false;
    const message = String(error.message ?? "").trim();
    return message === "" || message === "null";
}

/**
 * Sửa nhắc hẹn 1-1. Zalo ghi đè mọi trường (thiếu emoji / repeat / giờ thì về mặc định), nên gateway gửi đủ:
 * title, start_time, repeat, emoji.
 */
export async function editUserReminder(api, payload) {
    const threadId = uidOf(payload?.thread_id);
    if (!threadId) return bad("thread_id phải là uid Zalo (chữ số).");
    const reminderId = String(payload?.reminder_id ?? "").trim();
    if (!/^[\w-]{1,64}$/.test(reminderId)) return bad("Thiếu mã nhắc hẹn.");
    const { options, error } = reminderOptions(payload);
    if (error) return bad(error);
    try {
        const result = await api.editReminder(
            { ...options, emoji: options.emoji ?? "⏰", topicId: reminderId },
            threadId,
            ThreadType.User,
        );
        return {
            status: 200,
            body: { reminder: reminderView({ ...result, reminderId: result?.reminderId ?? reminderId }) },
        };
    } catch (error) {
        return zaloFailure(error);
    }
}

export async function removeUserReminder(api, payload) {
    const threadId = uidOf(payload?.thread_id);
    if (!threadId) return bad("thread_id phải là uid Zalo (chữ số).");
    const reminderId = String(payload?.reminder_id ?? "").trim();
    if (!/^[\w-]{1,64}$/.test(reminderId)) return bad("Thiếu mã nhắc hẹn.");
    try {
        await api.removeReminder(reminderId, threadId, ThreadType.User);
        return { status: 200, body: { ok: true } };
    } catch (error) {
        return zaloFailure(error);
    }
}

/** Dữ liệu sendSeenEvent cần, lấy từ tin gốc của khách (message.data). null nếu thiếu. */
export function seenParams(d) {
    if (!d?.msgId || !d?.cliMsgId || !d?.uidFrom) return null;
    return {
        msgId: String(d.msgId),
        cliMsgId: String(d.cliMsgId),
        uidFrom: String(d.uidFrom),
        idTo: String(d.idTo ?? ""),
        msgType: String(d.msgType ?? ""),
        st: Number(d.st) || 0,
        at: Number(d.at) || 0,
        cmd: Number(d.cmd) || 0,
        ts: d.ts ?? 0,
    };
}

/** Báo "đã xem" tin cuối của khách (`last`: message.data bot nhớ). Không có tin nào thì bỏ qua (200, seen:false). */
export async function markSeen(api, last, isGroup) {
    const params = seenParams(last);
    if (!params) return { status: 200, body: { seen: false } };
    try {
        await api.sendSeenEvent(params, isGroup ? ThreadType.Group : ThreadType.User);
        return { status: 200, body: { seen: true } };
    } catch (error) {
        return zaloFailure(error);
    }
}

export async function sendTyping(api, payload) {
    const threadId = String(payload?.thread_id ?? "").trim();
    if (!/^\d{5,25}$/.test(threadId)) return bad("thread_id không hợp lệ.");
    try {
        await api.sendTypingEvent(threadId, payload?.is_group ? ThreadType.Group : ThreadType.User);
        return { status: 200, body: { ok: true } };
    } catch (error) {
        return zaloFailure(error);
    }
}

/**
 * Gửi danh thiếp Zalo của `user_id` (hay của số `phone`, tra ra uid) vào hội thoại. Trả {status, body:{message_id,
 * uid, name}}; gateway nhớ message_id để tin vọng lại không thành "chủ tài khoản tự gửi".
 */
export async function sendContactCard(api, payload, normalizePhone, resolvePhone = null) {
    const threadId = String(payload?.thread_id ?? "").trim();
    if (!/^\d{5,25}$/.test(threadId)) return bad("thread_id không hợp lệ.");
    let userId = uidOf(payload?.user_id);
    let name = "";
    let phone = "";
    if (userId) {
        // Tên để gateway ghi lại "👤 Danh thiếp Zalo: <tên>"; không tra được thì để trống (gateway ghi uid).
        try {
            const changed = (await api.getUserInfo(userId))?.changed_profiles || {};
            const user = changed[userId] || changed[`${userId}_0`];
            name = user?.displayName || user?.zaloName || "";
        } catch {
            name = "";
        }
    } else {
        phone = normalizePhone(payload?.phone) || "";
        if (!phone) return bad("Nhập số điện thoại Zalo cần gửi danh thiếp.");
        if (resolvePhone) {
            // Qua danh bạ (directory.mjs): số đã biết thì không tốn lượt tìm số của Zalo.
            const found = await resolvePhone(phone);
            if (found.kind === "limited") return { status: 429, body: limitedBody(found) };
            if (found.kind === "error") return { status: 502, body: { code: found.code, error: found.error } };
            if (found.kind !== "found")
                return { status: 404, body: { error: "Không tìm thấy tài khoản Zalo với số này." } };
            userId = found.uid;
            name = found.name || "";
        } else {
            try {
                const user = await api.findUser(phone);
                if (!user?.uid) return { status: 404, body: { error: "Không tìm thấy tài khoản Zalo với số này." } };
                userId = String(user.uid);
                name = user.display_name || user.zalo_name || "";
            } catch (error) {
                return zaloFailure(error);
            }
        }
    }
    try {
        const options = { userId };
        if (phone) options.phoneNumber = phone;
        const result = await api.sendCard(options, threadId, payload?.is_group ? ThreadType.Group : ThreadType.User);
        return { status: 200, body: { message_id: String(result?.msgId ?? ""), uid: userId, name } };
    } catch (error) {
        return zaloFailure(error);
    }
}

/** Gửi link có xem trước (Zalo tự lấy tiêu đề, ảnh). Chỉ http(s). */
export async function sendLinkPreview(api, payload) {
    const threadId = String(payload?.thread_id ?? "").trim();
    if (!/^\d{5,25}$/.test(threadId)) return bad("thread_id không hợp lệ.");
    const link = typeof payload?.url === "string" ? payload.url.trim() : "";
    let parsed;
    try {
        parsed = new URL(link);
    } catch {
        parsed = null;
    }
    if (!parsed || !/^https?:$/.test(parsed.protocol) || link.length > MAX_LINK) {
        return bad("Link phải bắt đầu bằng http:// hoặc https://.");
    }
    const msg = typeof payload?.text === "string" ? payload.text.trim().slice(0, 2000) : "";
    try {
        const result = await api.sendLink(
            msg ? { link, msg } : { link },
            threadId,
            payload?.is_group ? ThreadType.Group : ThreadType.User,
        );
        return { status: 200, body: { message_id: String(result?.msgId ?? "") } };
    } catch (error) {
        return zaloFailure(error);
    }
}

/** Bạn bè dạng gọn cho gateway: uid, tên (tên gợi nhớ trước), ảnh, số (Zalo chỉ trả khi người đó cho xem). */
export function friendView(u) {
    return {
        uid: String(u?.userId ?? ""),
        name: u?.displayName || u?.zaloName || "",
        avatar: u?.avatar || "",
        phone: u?.phoneNumber ? String(u.phoneNumber) : "",
    };
}

/**
 * Mọi bạn bè của tài khoản (getAllFriends, một trang tới 20.000 người), theo tên. Bỏ tài khoản không còn dùng
 * (`isValid` 0) và người đã chặn (`isBlocked`).
 */
export async function listFriends(api) {
    try {
        const list = await api.getAllFriends();
        const friends = (Array.isArray(list) ? list : [])
            .filter((u) => u?.userId && u.isValid !== 0 && !u.isBlocked)
            .map(friendView)
            .sort((a, b) => a.name.localeCompare(b.name, "vi"));
        return { status: 200, body: { friends } };
    } catch (error) {
        return zaloFailure(error);
    }
}
