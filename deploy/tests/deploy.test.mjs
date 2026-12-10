// Chạy trong image (cần dist/): xem deploy/README.md, mục Test.
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";

import { LoginQRCallbackEventType } from "../../dist/apis/loginQR.js";
import { FriendEventType, ThreadType, ZaloApiError } from "../../dist/index.js";

import {
    discoverAccounts,
    isValidCredentials,
    onlyAccount,
    readCredentials,
    readOwner,
    readOwnerInfo,
    rememberOwner,
    rememberOwnerProfile,
    writePrivateJson,
    wrongOwnerMessage,
} from "../common.mjs";
import { summarizeSync } from "../syncprobe.mjs";
import {
    chunk,
    convertContent,
    convertThread,
    GATEWAY_TOO_OLD,
    historyMessageId,
    HISTORY_CONFIRM_TIMEOUT_MS,
    HistoryImport,
    jsonText,
    postHistory,
    resolveProfiles,
    selectThreads,
} from "../historyimport.mjs";
import {
    findCoordinates,
    formatBytes,
    friendEventInfo,
    groupEventText,
    groupSettingChanges,
    pollDetailText,
    pollIdOf,
    quoteFallbackText,
    quoteFields,
    quoteId,
    quoteText,
    reactionEmoji,
    reactionText,
    reactionIcon,
    RecentMessages,
    summarize,
    styledText,
    systemNoticeText,
    urgencyLabel,
    forwardedLabel,
    isRedundantNotice,
    tooLargeText,
    voipSummary,
} from "../content.mjs";
import {
    accountRoutes,
    describeAccountError,
    LoginSession,
    QR_LIFETIME_MS,
    retryDelay,
    SESSION_EXPIRED_MESSAGE,
    sessionExpired,
} from "../accounts.mjs";
import {
    answerFriendRequest,
    befriend,
    editUserReminder,
    friendView,
    listFriendRequests,
    listFriends,
    listUserReminders,
    markSeen,
    reminderOptions,
    removeUserReminder,
    requestFriendByUid,
    seenParams,
    sendContactCard,
    sendLinkPreview,
    sendTyping,
} from "../actions.mjs";
import { CatchUp, isRecall, recallOf } from "../catchup.mjs";
import { CALL_PATHS, createCallAccounts, ensureVoicecallApi, forwardVoip, validateSignal } from "../call.mjs";
import { DEFAULT_WATCHDOG_STALE_MS, watchdogStaleMs, watchSocket } from "../watchdog.mjs";
import { EventTrace, openTrace, removeTrace, traceAccounts } from "../trace.mjs";
import { closeCause, ConnectionHistory } from "../history.mjs";
import {
    acceptFriend,
    sendFailure,
    createUserReminder,
    requestFriend,
    friendStatus,
    mp4Info,
    solidPng,
    captionOf,
    describeContent,
    downloadAttachment,
    FileTooLargeError,
    imageSize,
    sniffType,
    isBotEcho,
    toAttachmentSource,
    videoText,
    sendContent,
    forwardSeen,
    forwardTyping,
    normalizePhone,
    splitVoices,
    forgetAccount,
    restoreRecent,
    isOwnReminderEcho,
    rememberReminderAct,
    cachedFriends,
    FRIENDS_CACHE_MS,
    forwardMessage,
    groupAvatarParts,
    groupMemberIds,
    resolveGroupAvatarParts,
    actionFailureLine,
} from "../gateway.mjs";
import {
    directoryConfig,
    friendEventUid,
    isLimitError,
    resolveReply,
    SearchBudget,
    ZaloDirectory,
} from "../directory.mjs";

/** Danh bạ riêng cho một test (không dùng chung bảng, lượt với test khác); không chờ giãn cách thật. */
function freshDir(env = {}, opts = {}) {
    return new ZaloDirectory({
        config: directoryConfig(env),
        normalizePhone,
        load: (api) => listFriends(api),
        sleep: async () => {},
        ...opts,
    });
}

function tempDir() {
    return fs.mkdtempSync(path.join(os.tmpdir(), "zalo-deploy-"));
}

const credentials = { cookie: [{ key: "zpw_sek", value: "x" }], imei: "imei", userAgent: "ua" };

test("isValidCredentials cần cookie, imei và userAgent", () => {
    assert.equal(isValidCredentials(credentials), true);
    assert.equal(isValidCredentials({ ...credentials, cookie: [] }), false);
    assert.equal(isValidCredentials({ ...credentials, imei: "" }), false);
    assert.equal(isValidCredentials(null), false);
});

test("writePrivateJson ghi atomically với quyền 0600 và thư mục 0700", () => {
    const root = tempDir();
    const file = path.join(root, "acc", "credentials.json");
    writePrivateJson(file, credentials);
    assert.deepEqual(readCredentials(file), credentials);
    assert.equal(fs.statSync(file).mode & 0o777, 0o600);
    assert.equal(fs.statSync(path.dirname(file)).mode & 0o777, 0o700);
    assert.deepEqual(
        fs.readdirSync(path.dirname(file)).filter((name) => name.endsWith(".tmp")),
        [],
    );
});

test("readCredentials trả null khi file hỏng", () => {
    const root = tempDir();
    const file = path.join(root, "credentials.json");
    fs.writeFileSync(file, "{not json");
    assert.equal(readCredentials(file), null);
});

test("discoverAccounts chỉ lấy thư mục có credentials và tên hợp lệ", () => {
    const root = tempDir();
    for (const name of ["beta", "alpha", "-bad"])
        writePrivateJson(path.join(root, name, "credentials.json"), credentials);
    fs.mkdirSync(path.join(root, "empty"));
    assert.deepEqual(
        discoverAccounts(root).map((account) => account.name),
        ["alpha", "beta"],
    );
    assert.deepEqual(discoverAccounts(path.join(root, "missing")), []);
});

test("describeContent giữ chữ và mô tả file đính kèm", () => {
    assert.equal(describeContent({ data: { content: "xin chào" } }), "xin chào");
    assert.equal(
        describeContent({ data: { msgType: "chat.photo", content: { title: "", href: "https://x/y.jpg" } } }),
        "🖼️ Ảnh\nhttps://x/y.jpg",
    );
    assert.equal(describeContent({ data: { msgType: "chat.sticker", content: {} } }), "🧩 Sticker");
    // Tải tệp thất bại: nhãn, tên/chú thích và link gốc thay cho "[share.file] ...".
    assert.equal(
        describeContent({ data: { msgType: "share.file", content: { title: "kq.pdf", href: "https://f/kq.pdf" } } }),
        "📎 kq.pdf\nhttps://f/kq.pdf",
    );
    assert.equal(
        describeContent({ data: { msgType: "chat.photo", content: { title: "Chào anh", href: "https://x/y.jpg" } } }),
        "🖼️ Ảnh: Chào anh\nhttps://x/y.jpg",
    );
    assert.equal(
        describeContent({ data: { msgType: "chat.voice", content: { href: "https://v/a.aac" } } }),
        "🎤 Tin thoại\nhttps://v/a.aac",
    );
    assert.equal(describeContent({ data: { msgType: "chat.unknown", content: { title: "x" } } }), "[chat.unknown] x");
});

function png(width, height) {
    const buf = Buffer.alloc(33);
    buf.writeUInt32BE(0x89504e47, 0);
    buf.writeUInt32BE(width, 16);
    buf.writeUInt32BE(height, 20);
    return buf;
}

function jpeg(width, height) {
    // SOI, APP0 (độ dài 16), SOF0 với chiều cao/rộng.
    const app0 = Buffer.concat([Buffer.from([0xff, 0xe0, 0x00, 0x10]), Buffer.alloc(14)]);
    const sof = Buffer.from([0xff, 0xc0, 0x00, 0x11, 0x08, height >> 8, height & 0xff, width >> 8, width & 0xff, 3]);
    return Buffer.concat([Buffer.from([0xff, 0xd8]), app0, sof, Buffer.alloc(16)]);
}

test("captionOf giữ chú thích ảnh/video, bỏ tên file", () => {
    const of = (msgType, title) => captionOf({ data: { msgType, content: { title } } });
    assert.equal(of("chat.photo", "ảnh đẹp"), "ảnh đẹp");
    assert.equal(of("chat.video.msg", "UI-10 video"), "UI-10 video");
    assert.equal(of("share.file", "bao-gia.pdf"), "");
    assert.equal(of("chat.voice", ""), "");
});

test("videoText giữ chú thích và thêm thời lượng", () => {
    const video = (title, params) => ({ data: { msgType: "chat.video.msg", content: { title, params } } });
    assert.equal(videoText(video("Clip", JSON.stringify({ duration: 65000 }))), "Clip\n🎬 Video · 1:05");
    assert.equal(videoText(video("", "không phải json")), "🎬 Video");
});

test("imageSize đọc PNG, JPEG, GIF và bỏ qua dữ liệu lạ", () => {
    assert.deepEqual(imageSize(png(640, 480)), { width: 640, height: 480 });
    assert.deepEqual(imageSize(jpeg(1280, 720)), { width: 1280, height: 720 });
    const gif = Buffer.concat([Buffer.from("GIF89a"), Buffer.from([10, 0, 20, 0]), Buffer.alloc(4)]);
    assert.deepEqual(imageSize(gif), { width: 10, height: 20 });
    assert.deepEqual(imageSize(Buffer.from("not an image at all")), {});
});

test("toAttachmentSource thêm đuôi file và kích thước ảnh", () => {
    const source = toAttachmentSource({ name: "anh", content_type: "image/png", data: png(3, 4).toString("base64") });
    assert.equal(source.filename, "anh.png");
    assert.deepEqual(source.metadata, { totalSize: 33, width: 3, height: 4 });
    assert.equal(toAttachmentSource({ name: "x.pdf", content_type: "application/pdf", data: "" }), null);
});

function fakeFetch(body, headers = {}) {
    return async () => new Response(body, { status: 200, headers });
}

test("downloadAttachment lấy file Zalo, dùng title làm tên file", async () => {
    const message = {
        data: { msgType: "share.file", content: { title: "bao-gia.pdf", href: "https://cdn.zalo/x/abc" } },
    };
    const file = await downloadAttachment(message, fakeFetch("PDFDATA", { "content-type": "application/pdf" }));
    assert.deepEqual(file, {
        name: "bao-gia.pdf",
        content_type: "application/pdf",
        data: Buffer.from("PDFDATA").toString("base64"),
    });
    const photo = { data: { msgType: "chat.photo", content: { title: "", href: "https://cdn.zalo/p/img.jpg" } } };
    assert.equal((await downloadAttachment(photo, fakeFetch("J", { "content-type": "image/jpeg" }))).name, "img.jpg");
});

test("downloadAttachment tải lại khi CDN trả body rỗng (ảnh album chưa sẵn sàng)", async () => {
    const photo = { data: { msgType: "chat.photo", content: { href: "https://cdn.zalo/p/album.jpg" } } };
    const bodies = ["", "", Buffer.from([0xff, 0xd8, 0xff, 0xe0, 1, 2])];
    let calls = 0;
    const slept = [];
    const fetchImpl = async () =>
        new Response(bodies[calls++], { status: 200, headers: { "content-type": "image/jpeg" } });
    const file = await downloadAttachment(photo, fetchImpl, { delays: [1, 2, 4], sleep: async (ms) => slept.push(ms) });
    assert.equal(calls, 3);
    assert.deepEqual(slept, [1, 2]);
    assert.equal(file.content_type, "image/jpeg");
    assert.equal(Buffer.from(file.data, "base64").length, 6);

    // Vẫn rỗng sau mọi lần thử: báo lỗi để bot gửi mô tả thay vì tệp rỗng.
    await assert.rejects(downloadAttachment(photo, fakeFetch(""), { delays: [1, 1], sleep: async () => {} }), /rỗng/);
});

test("downloadAttachment nhận loại file theo byte đầu (CDN Zalo ghi GIF là image/jpeg)", async () => {
    const gifBytes = Buffer.from("GIF89a....");
    const gif = { data: { msgType: "chat.gif", content: { href: "https://zgif-v2.zdn.vn/a.gif" } } };
    const file = await downloadAttachment(gif, fakeFetch(gifBytes, { "content-type": "image/jpeg" }));
    assert.equal(file.content_type, "image/gif");
    assert.equal(file.name, "a.gif");
    // Hình vẽ: tên .jpg nhưng là PNG.
    const pngBytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0]);
    const doodle = { data: { msgType: "chat.doodle", content: { href: "https://cdn.zalo/d/x.jpg" } } };
    const drawn = await downloadAttachment(doodle, fakeFetch(pngBytes, { "content-type": "image/jpeg" }));
    assert.deepEqual([drawn.content_type, drawn.name], ["image/png", "x.png"]);
    assert.equal(sniffType(Buffer.from([0xff, 0xd8, 0xff, 0xe0])), "image/jpeg");
    assert.equal(sniffType(Buffer.from("RIFF0000WEBPVP8 ")), "image/webp");
    assert.equal(sniffType(Buffer.from("%PDF-1.4")), null);
});

test("downloadAttachment bỏ qua sticker và từ chối file quá lớn", async () => {
    const sticker = { data: { msgType: "chat.sticker", content: { href: "https://x" } } };
    assert.equal(await downloadAttachment(sticker, fakeFetch("x")), null);
    const big = { data: { msgType: "share.file", content: { title: "big.zip", href: "https://cdn.zalo/big" } } };
    await assert.rejects(
        downloadAttachment(big, fakeFetch("x", { "content-length": String(999 * 1024 * 1024) })),
        (error) => error instanceof FileTooLargeError && error.bytes === 999 * 1024 * 1024,
    );
});

test("tooLargeText nói rõ kích thước, giới hạn và giữ link gốc", () => {
    // Video gửi dạng tệp trong nhóm (26/11/2026): 27919601 byte, vượt 20 MiB.
    const file = {
        data: {
            msgType: "share.file",
            content: { title: "Recording 2026-11-26 123845.mp4", href: "https://file-stal.dlfl.vn/gr/x" },
        },
    };
    assert.equal(
        tooLargeText(file, 27919601, 20 * 1024 * 1024),
        "📎 Recording 2026-11-26 123845.mp4 (26,6 MB)\n" +
            "⚠️ Tệp lớn hơn giới hạn 20 MB nên không lưu được vào hộp thư. " +
            "Mở link bên dưới sớm (link Zalo sẽ hết hạn) hoặc xem trên Zalo.\n" +
            "https://file-stal.dlfl.vn/gr/x",
    );
    const video = { data: { msgType: "chat.video.msg", content: { title: "Bé ăn", href: "ftp://x" } } };
    assert.equal(
        tooLargeText(video, 0, 20 * 1024 * 1024),
        "🎬 Video: Bé ăn\n⚠️ Tệp lớn hơn giới hạn 20 MB nên không lưu được vào hộp thư. Xem trên Zalo.",
    );
    assert.equal(formatBytes(5.5 * 1024 * 1024), "5,5 MB");
    assert.equal(formatBytes(1234567), "1,18 MB");
    assert.equal(formatBytes(0), "");
});

// --- Nội dung giàu (payload rút gọn từ tin thật, dữ liệu giả) ---

test("describeContent hiển thị link, danh thiếp, bình chọn, vị trí, sticker", () => {
    const link = {
        data: {
            msgType: "chat.recommended",
            content: {
                title: "Xem https://zalo.me",
                href: "https://zalo.me",
                description: "Mô tả",
                action: "recommened.link",
            },
        },
    };
    // Câu khách gõ có URL (Zalo gắn thẻ xem trước): câu của khách, rồi thẻ "🔗 mô tả" + URL.
    assert.equal(describeContent(link), "Xem https://zalo.me\n🔗 Mô tả\nhttps://zalo.me");
    const card = {
        data: {
            msgType: "chat.recommended",
            content: {
                title: "Nguyễn Văn A",
                description: '{"qrCodeUrl":"https://qr/x.jpg"}',
                action: "recommened.user",
            },
        },
    };
    assert.equal(describeContent(card), "👤 Danh thiếp: Nguyễn Văn A\nMã QR: https://qr/x.jpg");
    const poll = {
        data: {
            msgType: "group.poll",
            content: { action: "create", params: '{"question":"Ăn gì?","dName":"Bình"}' },
        },
    };
    assert.equal(describeContent(poll), "📊 Bình tạo bình chọn: Ăn gì?");
    const vote = {
        data: {
            msgType: "group.poll",
            content: { action: "vote", params: '{"question":"Ăn gì?","dName":"Bình","pollId":42}' },
        },
    };
    assert.equal(describeContent(vote), "📊 Bình bỏ phiếu: Ăn gì?");
    assert.equal(pollIdOf(vote), 42);
    assert.equal(pollIdOf(poll), null);
    assert.equal(pollIdOf({ data: { msgType: "webchat", content: "x" } }), null);
    const detail = {
        options: [
            { content: "Phở", votes: 2, voters: ["7", "9"] },
            { content: "Bún", votes: 0, voters: [] },
        ],
    };
    assert.equal(pollDetailText(detail, "create", "7"), "• Phở\n• Bún");
    assert.equal(pollDetailText(detail, "vote", 7), "Chọn: Phở\nKết quả: Phở (2) · Bún (0)");
    // Ẩn người bỏ phiếu: không biết ai chọn gì, vẫn có kết quả.
    assert.equal(pollDetailText(detail, "vote", "8"), "Kết quả: Phở (2) · Bún (0)");
    assert.equal(pollDetailText({}, "create", "7"), "");
    const place = {
        data: {
            msgType: "chat.location.new",
            content: { title: "Quán", params: '{"latitude":10.77,"longitude":106.7}' },
        },
    };
    assert.equal(describeContent(place), "📍 Vị trí: Quán\nhttps://maps.google.com/?q=10.77,106.7");
    assert.deepEqual(findCoordinates({ params: "not json" }), null);
    assert.equal(describeContent({ data: { msgType: "chat.sticker", content: { id: 1, catId: 2 } } }), "🧩 Sticker");
    // Thẻ nhắc hẹn ghi từ Zalo desktop: href là ảnh nền, không hiện.
    const ecard = {
        data: {
            msgType: "chat.ecard",
            content: {
                title: "⏰ Họp",
                description: "Thứ Hai, 19 tháng 10 lúc 23:43",
                href: "https://res-zalo.zadn.vn/upload/media/2018/8/3/reminder_02.png",
            },
        },
    };
    assert.equal(describeContent(ecard), "🎴 ⏰ Họp\nThứ Hai, 19 tháng 10 lúc 23:43");
    // Thẻ tài khoản ngân hàng (payload thật rút gọn): không có số tài khoản, chỉ nhãn và link.
    const bank = {
        data: {
            msgType: "chat.webcontent",
            content: {
                title: "",
                href: "",
                action: "zinstant.bankcard",
                params: JSON.stringify({
                    pcItem: { data_url: "https://zinst-stc.zadn.vn/static/x?data=html" },
                    customMsg: { msg: { en: "[Bank account]", vi: "[Tài khoản ngân hàng]" } },
                }),
            },
        },
    };
    assert.equal(
        describeContent(bank),
        "💳 Tài khoản ngân hàng\nXem thẻ: https://zinst-stc.zadn.vn/static/x?data=html",
    );
});

test("quoteText, reactionEmoji và groupEventText", () => {
    assert.equal(quoteText({ data: { quote: { msg: "giá?", fromD: "An" } } }), "An: giá?");
    assert.equal(quoteText({ data: { quote: { msg: "", attach: "{...}", fromD: "An" } } }), "An: [Tệp đính kèm]");
    // Tin có tệp: dùng tóm tắt đã nhớ của tin gốc (theo globalMsgId).
    const quoted = { data: { quote: { msg: "", attach: "{...}", fromD: "An", globalMsgId: 42 } } };
    assert.equal(
        quoteText(quoted, (q) => (q.globalMsgId === 42 ? "Chú thích 🎬 Video" : "")),
        "An: Chú thích 🎬 Video",
    );
    // Trích dẫn 1-1 từ Zalo Web/zca-js: không có attach, vẫn tra tin gốc theo id.
    const bare = { data: { quote: { msg: "", attach: "", fromD: "An", globalMsgId: 7 } } };
    assert.equal(
        quoteText(bare, (q) => (q.globalMsgId === 7 ? "🖼️ Ảnh" : "")),
        "An: 🖼️ Ảnh",
    );
    assert.equal(quoteText(bare), "");
    assert.equal(quoteText({ data: {} }), "");
    // Mã tin được trích: gateway nối tin trả lời với đúng tin gốc.
    assert.equal(quoteId(quoted), "42");
    assert.equal(quoteId({ data: { quote: { globalMsgId: "7712345678901" } } }), "7712345678901");
    assert.equal(quoteId({ data: { quote: { globalMsgId: 0 } } }), "");
    assert.equal(quoteId({ data: {} }), "");
    assert.equal(quoteId({ data: { quote: "x" } }), "");
    assert.equal(reactionEmoji("/-heart"), "❤️");
    assert.equal(reactionEmoji("/-unknown"), "/-unknown");
    assert.equal(groupEventText({ type: "update", data: { groupName: "Nhóm mới" } }), "Nhóm đổi tên thành «Nhóm mới»");
    assert.equal(
        groupEventText({ type: "join", data: { updateMembers: [{ dName: "An" }, { dName: "Bình" }] } }),
        "An, Bình đã vào nhóm",
    );
    assert.equal(groupEventText({ type: "update_board", data: {} }), null);
});

test("RecentMessages giới hạn kích thước theo LRU", () => {
    const cache = new RecentMessages(2);
    cache.remember(["a", "b"], 1);
    cache.remember(["c"], 2);
    assert.equal(cache.get("a"), undefined);
    assert.equal(cache.get("c"), 2);
});

test("isBotEcho bỏ qua tin isSelf vừa được bot gửi, giữ tin chủ tài khoản tự gửi", () => {
    // Không có tin chờ: tin isSelf là của chủ tài khoản.
    assert.equal(isBotEcho("acc", { threadId: "t1", data: { msgId: "x1", content: "chào" } }), false);
});

test("describeContent hiển thị nhật ký cuộc gọi Zalo", () => {
    const call = (action, params) =>
        describeContent({
            data: {
                msgType: "chat.recommended",
                content: {
                    title: "sendBubbleMessage",
                    description: "Cuộc gọi",
                    action,
                    params: JSON.stringify(params),
                },
            },
        });
    // Payload thật của cuộc gọi nhỡ từ Zalo desktop.
    assert.equal(
        call("recommened.misscall", { callId: 1427313081, duration: 0, reason: 0, isCaller: 0, calltype: 0 }),
        "📞 Cuộc gọi thoại nhỡ",
    );
    assert.equal(call("recommened.calltime", { callId: 1, duration: 83, calltype: 1 }), "📞 Cuộc gọi video · 1:23");
    assert.equal(call("recommened.calltime", { callId: 1, duration: 0, calltype: 0 }), "📞 Cuộc gọi thoại");
});

test("systemNoticeText: nhắc hẹn đến giờ do Zalo gửi là thông báo", () => {
    const ecard = (dName) => ({
        data: { msgType: "chat.ecard", dName, uidFrom: "123", content: { title: "⏰ Họp", description: "23:43" } },
    });
    assert.equal(systemNoticeText(ecard("Zalo")), "🎴 ⏰ Họp\n23:43");
    // Thẻ lúc tạo nhắc hẹn: ghi chú kèm người tạo, thay cho tin webchat "… tạo nhắc hẹn mới …".
    assert.equal(systemNoticeText(ecard("An")), "⏰ Họp\n23:43\nNgười tạo: An");
    const created = { data: { msgType: "webchat", content: { title: "An tạo nhắc hẹn mới Họp - 23:43." } } };
    assert.equal(isRedundantNotice(created), true);
    assert.equal(isRedundantNotice({ data: { msgType: "webchat", content: { title: "An tạo ghi chú" } } }), false);
    const english = { data: { msgType: "webchat", content: { title: "An created a new time reminder Họp - 23:43." } } };
    assert.equal(isRedundantNotice(english), true);
    // Nhãn cho ghi chú chủ tài khoản gửi GIF/hình vẽ không chú thích.
    assert.equal(
        summarize({ data: { msgType: "chat.gif", content: { title: "", href: "https://g/a.gif" } } }),
        "🖼️ GIF",
    );
    assert.equal(
        summarize({ data: { msgType: "chat.doodle", content: { title: "", href: "https://d/x.jpg" } } }),
        "✏️ Hình vẽ",
    );
});

test("systemNoticeText: thẻ đã kết bạn là ghi chú, không phải tin khách", () => {
    const card = (description) => ({
        data: { msgType: "chat.ecard", dName: "An", uidFrom: "123", content: { title: "", description } },
    });
    assert.equal(
        systemNoticeText(card("Huỳnh Tính Thành just became your friend")),
        "🤝 Huỳnh Tính Thành đã trở thành bạn bè",
    );
    assert.equal(systemNoticeText(card("Nguyen Van B đã đồng ý kết bạn")), "🤝 Nguyen Van B đã đồng ý kết bạn");
    assert.equal(systemNoticeText(card("Thông báo khác")), "Thông báo khác");
});

test("systemNoticeText nhận ra thông báo hệ thống webchat dạng object", () => {
    const notice = { data: { msgType: "webchat", content: { title: "Bạn vừa kết bạn với An" } } };
    assert.equal(systemNoticeText(notice), "Bạn vừa kết bạn với An");
    assert.equal(systemNoticeText({ data: { msgType: "webchat", content: "chào" } }), null);
    assert.equal(systemNoticeText({ data: { msgType: "chat.photo", content: { title: "x" } } }), null);
});

test("link khách gõ kèm thẻ xem trước: câu của khách, rồi thẻ tiêu đề trang + URL (payload thật 01/12)", () => {
    const link = {
        data: {
            msgType: "chat.recommended",
            content: {
                title: "[omi trace T5] xem https://vetgo.vn nhé",
                description: "VetGo - Phần mềm quản lý phòng khám thú y",
                href: "https://vetgo.vn",
                action: "recommened.link",
                params: JSON.stringify({ mediaTitle: "VetGo - Phần mềm quản lý phòng khám thú y", src: "vetgo.vn" }),
            },
        },
    };
    assert.equal(
        describeContent(link),
        "[omi trace T5] xem https://vetgo.vn nhé\n🔗 VetGo - Phần mềm quản lý phòng khám thú y\nhttps://vetgo.vn",
    );
    // Thẻ link không kèm câu của khách (title là tiêu đề trang) giữ như cũ.
    const card = {
        data: {
            msgType: "chat.recommended",
            content: { title: "Bảng giá", href: "https://a.b", action: "recommened.link" },
        },
    };
    assert.equal(describeContent(card), "🔗 Bảng giá\nhttps://a.b");
});

test("urgencyLabel: tin quan trọng / khẩn cấp theo specialMsgType", () => {
    assert.equal(urgencyLabel({ data: { specialMsgType: 1 } }), "❗ Quan trọng");
    assert.equal(urgencyLabel({ data: { specialMsgType: 2 } }), "🚨 Khẩn cấp");
    assert.equal(urgencyLabel({ data: {} }), "");
});

test("tin chữ có định dạng (rtf) là tin khách, không phải thông báo hệ thống", () => {
    const styled = {
        data: {
            msgType: "webchat",
            content: {
                title: "Chữ đậm và gạch chân",
                description: "",
                href: "",
                action: "rtf",
                params: JSON.stringify({ styles: [{ start: 0, len: 7, st: "b" }], ver: 0 }),
            },
        },
    };
    assert.equal(systemNoticeText(styled), null);
    assert.equal(describeContent(styled), "Chữ đậm và gạch chân");
    assert.equal(styledText(styled), "Chữ đậm và gạch chân");
    // Chỉ có params.styles (không có action) vẫn nhận ra.
    const noAction = { data: { msgType: "webchat", content: { title: "x", params: '{"styles":[]}' } } };
    assert.equal(systemNoticeText(noAction), null);
    // Thông báo hệ thống vẫn là thông báo.
    assert.equal(styledText({ data: { msgType: "webchat", content: { title: "Bạn vừa kết bạn với An" } } }), null);
});

test("CatchUp chỉ nhận tin cũ mới hơn mốc đã lưu và không lặp tin sống", () => {
    const dir = tempDir();
    const file = path.join(dir, "catchup.json");
    const msg = (msgId, ts, type = 0) => ({ type, data: { msgId, ts: String(ts) } });

    // Lần chạy đầu: chưa có mốc, không xin và không nhận tin cũ.
    const first = new CatchUp(file, { saveDelayMs: 0 });
    assert.equal(first.lastId(0), null);
    assert.equal(first.acceptOld(msg("1", 100)), false);
    assert.equal(first.acceptLive(msg("2", 200)), true);
    assert.equal(first.acceptLive(msg("2", 200)), false);
    assert.equal(first.acceptLive(msg("g1", 150, 1)), true);
    first.flush();

    // Khởi động lại: xin từ mốc, chỉ nhận tin mới hơn, mỗi tin một lần.
    const next = new CatchUp(file, { saveDelayMs: 0 });
    assert.equal(next.lastId(0), "2");
    assert.equal(next.lastId(1), "g1");
    assert.equal(next.acceptOld(msg("2", 200)), false);
    assert.equal(next.acceptOld(msg("3", 300)), true);
    assert.equal(next.acceptOld(msg("3", 300)), false);
    assert.equal(next.acceptLive(msg("3", 300)), false);
    assert.equal(next.acceptOld(msg("g0", 120, 1)), false);
    assert.equal(next.acceptOld(msg("g2", 160, 1)), true);
    next.flush();
    assert.deepEqual(JSON.parse(fs.readFileSync(file, "utf8")), {
        user: { msgId: "3", ts: 300 },
        group: { msgId: "g2", ts: 160 },
    });
});

test("sự kiện nhóm mới: cài đặt, ảnh, xin vào nhóm, nhắc hẹn", () => {
    const before = { lockCreatePoll: 0, joinAppr: 0, signAdminMsg: 1 };
    const after = { lockCreatePoll: 1, joinAppr: 0, signAdminMsg: 1 };
    assert.deepEqual(groupSettingChanges(before, after), ["Khoá tạo bình chọn: bật"]);
    assert.deepEqual(groupSettingChanges(null, after), []);
    assert.equal(
        groupEventText({ type: "update_setting", data: { groupSetting: after } }, before),
        "Cài đặt nhóm thay đổi:\nKhoá tạo bình chọn: bật",
    );
    assert.equal(groupEventText({ type: "update_setting", data: { groupSetting: after } }), "Cài đặt nhóm thay đổi");
    assert.equal(groupEventText({ type: "update_avatar", data: {} }), "Nhóm đổi ảnh đại diện");
    assert.equal(
        groupEventText({ type: "join_request", data: { uids: ["1", "2"], totalPending: 3 } }),
        "2 người xin vào nhóm (đang chờ duyệt: 3)",
    );
    assert.equal(
        groupEventText({ type: "accept_remind", data: { updateMembers: ["1"] } }),
        "1 người tham gia nhắc hẹn",
    );
    // Đã có tin hệ thống webchat / thẻ nhắc hẹn của Zalo: không ghi chú trùng.
    for (const type of ["new_pin_topic", "update_pin_topic", "update_topic", "remove_board", "remind_topic"]) {
        assert.equal(groupEventText({ type, data: {} }), null, type);
    }
});

test("friendEventInfo: lời mời của khách thành tin, còn lại thành ghi chú", () => {
    const me = "100";
    assert.deepEqual(
        friendEventInfo(
            {
                type: FriendEventType.REQUEST,
                threadId: me,
                data: { fromUid: "7", toUid: me, message: " Xin chào shop " },
            },
            me,
        ),
        {
            threadId: "7",
            kind: "request",
            text: "🤝 Lời mời kết bạn\n«Xin chào shop»",
        },
    );
    assert.deepEqual(
        friendEventInfo(
            { type: FriendEventType.REQUEST, threadId: "7", data: { fromUid: me, toUid: "7", message: "" } },
            me,
        ),
        {
            threadId: "7",
            kind: "note",
            text: "Chủ tài khoản đã gửi lời mời kết bạn",
        },
    );
    assert.equal(
        friendEventInfo({ type: FriendEventType.UNDO_REQUEST, threadId: me, data: { fromUid: "7", toUid: me } }, me)
            .threadId,
        "7",
    );
    assert.equal(friendEventInfo({ type: FriendEventType.ADD, threadId: "7", data: "7" }, me), null);
    assert.equal(friendEventInfo({ type: FriendEventType.SEEN_FRIEND_REQUEST, threadId: me, data: [] }, me), null);
});

test("tin cũ bị thu hồi chuyển thành sự kiện undo", () => {
    const old = {
        type: ThreadType.Group,
        threadId: "g1",
        isSelf: false,
        data: { msgType: "chat.undo", msgId: "9", content: { deleteMsg: 0, cliMsgId: "c1", globalMsgId: "g9" } },
    };
    assert.equal(isRecall(old), true);
    assert.equal(isRecall({ data: { content: "hi" } }), false);
    assert.deepEqual(recallOf(old), { data: old.data, threadId: "g1", isSelf: false, isGroup: true });
});

test("actionFailureLine: log thao tác lỗi kèm mã Zalo và câu lỗi (một dòng, ngắn)", () => {
    assert.equal(
        actionFailureLine("Báo đã xem", 502, { code: null, error: "fetch failed" }),
        "❌ Báo đã xem thất bại (502): fetch failed.",
    );
    assert.equal(
        actionFailureLine("Xem nhắc hẹn", 502, { code: -1, error: "null" }),
        "❌ Xem nhắc hẹn thất bại (502, mã -1): null.",
    );
    assert.equal(actionFailureLine("Gửi danh thiếp", 400, {}), "❌ Gửi danh thiếp thất bại (400).");
    assert.equal(
        actionFailureLine("Báo đang soạn", 400, { error: "thread_id không hợp lệ." }),
        "❌ Báo đang soạn thất bại (400): thread_id không hợp lệ.",
    );
    const long = actionFailureLine("X", 502, { error: "a\n  b " + "c".repeat(500) });
    assert.ok(!long.includes("\n") && long.length < 240);
});

test("LoginSession theo dõi các bước đăng nhập QR", () => {
    const session = new LoginSession("shop");
    let retried = 0;
    const actions = { retry: () => retried++, abort: () => {} };
    session.onEvent({ type: LoginQRCallbackEventType.QRCodeGenerated, data: { image: "AAA" }, actions });
    assert.equal(session.toJSON().status, "qr");
    assert.equal(session.toJSON().qr, "data:image/png;base64,AAA");
    session.onEvent({ type: LoginQRCallbackEventType.QRCodeExpired, actions });
    assert.equal(retried, 1);
    session.onEvent({ type: LoginQRCallbackEventType.QRCodeScanned, actions });
    assert.equal(session.status, "scanned");
    session.set("success", "ok");
    assert.equal(session.toJSON().qr, null);
});

test("LoginSession: mã lỗi, số lần và giờ hết hạn mã QR cho màn đăng nhập từng bước", () => {
    const session = new LoginSession("shop");
    const actions = { retry: () => {}, abort: () => {} };
    const before = Date.now();
    session.onEvent({ type: LoginQRCallbackEventType.QRCodeGenerated, data: { image: "AAA" }, actions });
    const qr = session.toJSON();
    assert.equal(qr.code, null);
    assert.equal(qr.qr_count, 1);
    assert.ok(qr.max_qr >= 1);
    assert.ok(qr.qr_expires_at >= before + QR_LIFETIME_MS && qr.qr_expires_at <= Date.now() + QR_LIFETIME_MS);
    session.onEvent({ type: LoginQRCallbackEventType.QRCodeScanned, actions });
    assert.equal(session.toJSON().qr_expires_at, null, "đã quét: thôi đếm ngược");
    // Hết lượt tạo mã: lời báo không còn ngôn ngữ kỹ thuật, kèm mã để giao diện hiện nút Thử lại.
    session.qrCount = qr.max_qr;
    session.onEvent({ type: LoginQRCallbackEventType.QRCodeExpired, actions });
    assert.equal(session.toJSON().status, "error");
    assert.equal(session.toJSON().code, "qr_exhausted");
    assert.match(session.toJSON().message, /hết hạn/);
    session.set("error", "x");
    assert.equal(session.toJSON().code, "failed");
    session.set("success", "ok");
    assert.equal(session.toJSON().code, null);
});

test("owner.json: lưu tên, ảnh chủ tài khoản đúng uid; lời báo quét sai dùng tên đã lưu", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "zalo-owner-"));
    assert.equal(readOwnerInfo(dir), null);
    rememberOwnerProfile(dir, "111", { displayName: "A" });
    assert.equal(readOwnerInfo(dir), null, "chưa gắn: không ghi");
    rememberOwner(dir, "111");
    assert.deepEqual(readOwnerInfo(dir), { uid: "111", name: "", avatar: "" });
    rememberOwnerProfile(dir, "222", { displayName: "Người khác" });
    assert.equal(readOwnerInfo(dir).name, "", "khác uid: không ghi");
    rememberOwnerProfile(dir, "111", { displayName: "Huỳnh Tính Thành", avatar: "https://av/1" });
    assert.deepEqual(readOwnerInfo(dir), { uid: "111", name: "Huỳnh Tính Thành", avatar: "https://av/1" });
    rememberOwnerProfile(dir, "111", { displayName: "", avatar: "" });
    assert.equal(readOwnerInfo(dir).name, "Huỳnh Tính Thành", "hồ sơ trống: giữ tên cũ");
    assert.equal(readOwner(dir), "111");
    assert.match(wrongOwnerMessage(dir, "999"), /«Huỳnh Tính Thành» \(uid 111\)/);
});

test("accountRoutes: danh sách, đăng nhập QR lưu credentials rồi chạy tài khoản", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "zalo-acc-"));
    process.env.ZALO_ACCOUNTS_DIR = dir;
    const calls = [];
    const manager = {
        list: () => [{ name: "shop", state: "running", profile: null }],
        stop: async (name) => calls.push(["stop", name]),
        restart: async (name) => calls.push(["restart", name]),
    };
    const fakeZalo = () => ({
        loginQR: async (_opts, cb) => {
            cb({ type: LoginQRCallbackEventType.QRCodeGenerated, data: { image: "QR" }, actions: {} });
            return {
                getContext: () => ({
                    cookie: { toJSON: () => ({ cookies: [{ key: "a" }] }) },
                    imei: "i",
                    userAgent: "u",
                }),
            };
        },
    });
    const handle = accountRoutes(manager, { createZalo: fakeZalo, accountsDir: dir });
    const call = async (method, url) => {
        const res = {
            status: 0,
            body: "",
            writeHead(status) {
                this.status = status;
            },
            end(body = "") {
                this.body = body;
            },
        };
        const handled = await handle({ method, url }, res, (r, status, body) => r.writeHead(status) || r.end(body));
        return { handled, ...res };
    };
    assert.equal((await call("GET", "/send")).handled, false);
    assert.equal(JSON.parse((await call("GET", "/accounts")).body)[0].name, "shop");
    assert.equal((await call("POST", "/accounts/..%2Fetc/login")).status, 400);
    assert.equal((await call("POST", "/accounts/new1/login")).status, 202);
    await new Promise((r) => setTimeout(r, 20));
    const status = JSON.parse((await call("GET", "/accounts/new1/login")).body);
    assert.equal(status.status, "success");
    assert.ok(readCredentials(path.join(dir, "new1", "credentials.json")));
    assert.deepEqual(calls, [["restart", "new1"]]);
    assert.equal((await call("DELETE", "/accounts/new1")).status, 204);
    assert.equal(fs.existsSync(path.join(dir, "new1")), false);
    fs.rmSync(dir, { recursive: true, force: true });
});

test("accountRoutes: quét QR bằng tài khoản Zalo khác tài khoản đã gắn thì không lưu", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "zalo-acc-"));
    const calls = [];
    const manager = {
        list: () => [{ name: "shop", state: "dropped", profile: { uid: "111", displayName: "Chi nhánh 1" } }],
        restart: async (name) => calls.push(["restart", name]),
    };
    const scanned = { uid: "222" };
    const fakeZalo = () => ({
        loginQR: async () => ({
            getOwnId: () => scanned.uid,
            getContext: () => ({
                cookie: { toJSON: () => ({ cookies: [{ key: "new" }] }) },
                imei: "i",
                userAgent: "u",
            }),
        }),
    });
    const credentials = path.join(dir, "shop", "credentials.json");
    writePrivateJson(credentials, { cookie: [{ key: "old" }], imei: "i", userAgent: "u" });
    rememberOwner(path.join(dir, "shop"), "111");
    const handle = accountRoutes(manager, { createZalo: fakeZalo, accountsDir: dir });
    const login = async () => {
        const res = { status: 0, body: "", writeHead() {}, end() {} };
        await handle({ method: "POST", url: "/accounts/shop/login" }, res, () => {});
        await new Promise((r) => setTimeout(r, 20));
        const out = {
            body: "",
            writeHead() {},
            end(body) {
                this.body = body;
            },
        };
        await handle({ method: "GET", url: "/accounts/shop/login" }, out, () => {});
        return JSON.parse(out.body);
    };

    const refused = await login();
    assert.equal(refused.status, "error");
    assert.match(refused.message, /«Chi nhánh 1» \(uid 111\).*uid 222/);
    assert.equal(readCredentials(credentials).cookie[0].key, "old");
    assert.deepEqual(calls, []);

    scanned.uid = "111";
    const ok = await login();
    assert.equal(ok.status, "success");
    assert.equal(readCredentials(credentials).cookie[0].key, "new");
    assert.deepEqual(calls, [["restart", "shop"]]);
    fs.rmSync(dir, { recursive: true, force: true });
});

test("rememberOwner: chỉ gắn lần đầu; chưa gắn thì nhận mọi tài khoản", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "zalo-owner-"));
    assert.equal(readOwner(dir), "");
    assert.equal(wrongOwnerMessage(dir, "5"), "");
    rememberOwner(dir, 5);
    rememberOwner(dir, "6");
    assert.equal(readOwner(dir), "5");
    assert.equal(wrongOwnerMessage(dir, "5"), "");
    assert.match(wrongOwnerMessage(dir, "6"), /uid 5.*uid 6/);
    fs.rmSync(dir, { recursive: true, force: true });
});

test("describeAccountError: hết phiên cần quét QR lại, còn lại là lỗi kết nối", () => {
    const expired = describeAccountError(sessionExpired(new Error("bị từ chối")));
    assert.equal(expired.kind, "session_expired");
    assert.ok(expired.message.startsWith(`${SESSION_EXPIRED_MESSAGE} Nguyên nhân: `));
    const rejected = Object.assign(sessionExpired(new Error("x")), { sessionCause: "Zalo từ chối đăng nhập (mã 2)" });
    assert.match(describeAccountError(rejected).message, /Nguyên nhân: Zalo từ chối đăng nhập \(mã 2\)$/);
    assert.deepEqual(describeAccountError(new Error("fetch failed")), {
        kind: "connection",
        message: "Lỗi kết nối: fetch failed",
    });
    assert.equal(describeAccountError(new Error("x".repeat(500))).message.length, 200);
});

test("sendContent: trích dẫn tin gốc khi nhân viên trả lời trích dẫn", () => {
    const quote = { msgId: "9", cliMsgId: "c9", content: "giá?" };
    assert.deepEqual(sendContent("Dạ 5 triệu", [], quote), { msg: "Dạ 5 triệu", quote });
    assert.equal(sendContent("Dạ", [], undefined), "Dạ");
    const files = [{ filename: "a.jpg" }];
    assert.deepEqual(sendContent("Ảnh", files, quote), { msg: "Ảnh", attachments: files });
});

test("forwardTyping/forwardSeen: bỏ qua tin của mình, chặn gửi dồn", async () => {
    const posted = [];
    const realFetch = globalThis.fetch;
    globalThis.fetch = async (url, init) => {
        posted.push(JSON.parse(init.body));
        return { ok: true };
    };
    try {
        await forwardTyping("shop", { threadId: "u1", isSelf: false }, 10_000);
        await forwardTyping("shop", { threadId: "u1", isSelf: false }, 11_000); // trong 3 giây: bỏ
        await forwardTyping("shop", { threadId: "u1", isSelf: true }, 20_000);
        await forwardSeen("shop", [
            { threadId: "u1", isSelf: false, data: { msgId: "77", realMsgId: "0" } },
            { threadId: "g1", isSelf: true, data: { msgId: "88" } },
        ]);
    } finally {
        globalThis.fetch = realFetch;
    }
    assert.deepEqual(
        posted.map((p) => [p.kind, p.thread_id, p.message_ids]),
        [
            ["typing", "u1", []],
            ["read", "u1", ["77", "0"]],
        ],
    );
});

test("normalizePhone: số Việt Nam về dạng 84...", () => {
    assert.equal(normalizePhone("0901 234.567"), "84901234567");
    assert.equal(normalizePhone("+84901234567"), "84901234567");
    assert.equal(normalizePhone("84901234567"), "84901234567");
    assert.equal(normalizePhone("abc"), null);
    assert.equal(normalizePhone("123"), null);
});

test("retryDelay: mất mạng thử mãi (tối đa 2 phút), hết phiên dừng sau 2 lần", () => {
    const offline = new Error("fetch failed");
    assert.equal(retryDelay(offline, 1), 30_000);
    assert.equal(retryDelay(offline, 3), 120_000);
    assert.equal(retryDelay(offline, 50), 120_000); // không bao giờ null
    const expired = sessionExpired(new Error("bị từ chối"));
    assert.equal(retryDelay(expired, 1), 30_000);
    assert.equal(retryDelay(expired, 2), null);
});

test("watchSocket: cắt kết nối khi im lặng quá lâu, giữ nguyên khi còn nhận frame", async () => {
    const { EventEmitter } = await import("node:events");
    const fakeSocket = () => {
        const ws = new EventEmitter();
        ws.readyState = 1;
        ws.terminated = false;
        ws.terminate = () => {
            ws.terminated = true;
            ws.readyState = 3;
        };
        return ws;
    };
    let clock = 0;
    const now = () => clock;
    const alive = fakeSocket();
    const dead = fakeSocket();
    let deadReported = 0;
    const gaps = [];
    const stopAlive = watchSocket(alive, { staleMs: 100, checkMs: 5, now, onGap: (ms) => gaps.push(ms) });
    watchSocket(dead, { staleMs: 100, checkMs: 5, now, onDead: () => deadReported++ });
    for (let i = 0; i < 6; i++) {
        clock += 60;
        alive.emit("message", "frame");
        await new Promise((r) => setTimeout(r, 15));
    }
    stopAlive();
    assert.equal(alive.terminated, false);
    assert.equal(dead.terminated, true);
    assert.equal(deadReported, 1);
    assert.ok(gaps.length > 0 && Math.max(...gaps) === 60);
    assert.doesNotThrow(() => watchSocket(null, { staleMs: 1 })()); // socket chưa có: bỏ qua
    assert.doesNotThrow(() => watchSocket(alive, { staleMs: 0 })()); // tắt: không theo dõi
});

test("splitVoices: audio thành tin thoại, tệp khác gửi kèm", () => {
    const b64 = Buffer.from("x").toString("base64");
    const { voices, files } = splitVoices([
        { name: "ghi-am.m4a", content_type: "audio/mp4", data: b64 },
        { name: "anh.jpg", content_type: "image/jpeg", data: b64 },
        { name: "rong.pdf", content_type: "application/pdf", data: "" },
    ]);
    assert.deepEqual(
        voices.map((v) => v.filename),
        ["ghi-am.m4a"],
    );
    assert.deepEqual(
        files.map((f) => f.filename),
        ["anh.jpg"],
    );
});

test("reactionText và summarize: tên người gửi tin, nhãn tệp gọn, tin cũ", () => {
    const photo = { data: { msgType: "chat.photo", content: { title: "", href: "https://photo-stal.zdn.vn/x.jpg" } } };
    const file = {
        data: { msgType: "share.file", content: { title: "kq-sinh-hoa.pdf", href: "https://file-stal.dlfl.vn/x" } },
    };
    const video = { data: { msgType: "chat.video.msg", content: { title: "", href: "https://video-stal.dlmd.me/x" } } };
    assert.equal(summarize(photo), "🖼️ Ảnh");
    assert.equal(summarize(file), "📎 kq-sinh-hoa.pdf");
    assert.equal(summarize(video), "🎬 Video");
    assert.equal(summarize({ data: { content: "chào" } }), "chào");
    const target = { summary: "📎 kq-sinh-hoa.pdf", sender: "Đỗ Hường" };
    assert.equal(reactionText("/-heart", target, true), "❤️ vào tin của Đỗ Hường «📎 kq-sinh-hoa.pdf»");
    assert.equal(reactionText("/-heart", target, false), "❤️ vào tin «📎 kq-sinh-hoa.pdf»");
    assert.equal(reactionText("", target, false), "Bỏ cảm xúc vào tin «📎 kq-sinh-hoa.pdf»");
    assert.match(reactionText(":>", undefined, true), /^😆 vào một tin cũ/);
});

test("RecentMessages: entries/restore giữ thứ tự và bỏ dữ liệu hỏng", () => {
    const a = new RecentMessages(3);
    a.remember(["k1", "k2"], { summary: "x" });
    a.remember(["k3"], { summary: "y" });
    const b = new RecentMessages(3);
    b.restore(JSON.parse(JSON.stringify(a.entries())));
    b.restore("hỏng");
    b.restore([null, [1, 2]]);
    assert.deepEqual(b.entries(), a.entries());
});

test("ConnectionHistory: gộp mốc trùng, lưu file 0600, đọc lại sau khởi động", () => {
    const file = path.join(tempDir(), "acc", "history.json");
    let t = Date.parse("2026-10-20T10:00:00Z");
    const now = () => new Date(t);
    const h = new ConnectionHistory(file, now);
    h.record("connected", "Đã kết nối");
    t += 60_000;
    h.record("network", "mất mạng");
    t += 60_000;
    h.record("network", "mất mạng");
    const again = new ConnectionHistory(file).list();
    assert.deepEqual(
        again.map((i) => i.kind),
        ["network", "connected"],
    );
    assert.equal(again[0].count, 2);
    assert.equal(again[0].last_at, "2026-10-20T10:02:00Z");
    assert.equal(fs.statSync(file).mode & 0o777, 0o600);
    fs.writeFileSync(file, "{hỏng");
    assert.deepEqual(new ConnectionHistory(file).list(), []);
});

test("closeCause: phân loại mã đóng WebSocket của Zalo", () => {
    assert.equal(closeCause(1006).kind, "network");
    assert.match(closeCause(3000).message, /kết nối trùng/);
    assert.equal(closeCause(3003).kind, "platform");
    assert.match(closeCause(4001).message, /mã 4001/);
});

test("reactionIcon: emoji nhân viên chọn thành mã Zalo, bỏ qua biến thể FE0F", () => {
    assert.equal(reactionIcon("❤️"), "/-heart");
    assert.equal(reactionIcon("❤"), "/-heart");
    assert.equal(reactionIcon("👍"), "/-strong");
    assert.equal(reactionIcon("😆"), ":>");
    assert.equal(reactionIcon("😡"), ":-h");
    assert.equal(reactionIcon(""), "");
    assert.equal(reactionIcon("🦄"), null);
    assert.equal(reactionIcon(null), null);
});

test("voipSummary prints ids and key names but never relay addresses or sessions", () => {
    const line = voipSummary({
        act: "request",
        act_type: "voip",
        data: {
            callId: 464564007,
            callerId: "123",
            callType: 1,
            rtpAddress: "171.244.128.51:4200",
            session: "sess_secret",
            extendData: { serverAddr: "10.0.0.1" },
        },
    });
    assert.match(line, /^act=request /);
    assert.match(line, /callId=464564007/);
    assert.match(line, /callerId=123/);
    assert.match(line, /data\(object\)=\[callId,callType,callerId,extendData,rtpAddress,session\]/);
    assert.doesNotMatch(line, /171\.244|sess_secret|10\.0\.0\.1/);
});

test("voipSummary tolerates unparsed and missing data", () => {
    assert.equal(
        voipSummary({ act: "x", act_type: "voip", data: "not json" }),
        "act=x keys=[act,act_type,data] data(string)=[]",
    );
    assert.equal(voipSummary(null), "act=? keys=[] data(undefined)=[]");
});

test("call accounts come from the gateway, are cached and survive a gateway outage", async () => {
    let clock = 0;
    let calls = 0;
    let answer = { ok: true, json: async () => ({ zalo_accounts: ["acc2", "shop1"] }) };
    const fetchImpl = async (url, options) => {
        calls++;
        assert.equal(url, "http://gateway:8080/v1/calls/accounts");
        assert.equal(options.headers.authorization, "Bearer t");
        if (answer instanceof Error) throw answer;
        return answer;
    };
    const allowed = createCallAccounts({ url: "http://gateway:8080/", token: "t", fetchImpl, now: () => clock });
    assert.deepEqual([...(await allowed())], ["acc2", "shop1"]);
    clock += 10_000;
    await allowed();
    assert.equal(calls, 1, "cached for 30 s");
    clock += 30_000;
    answer = new Error("down");
    assert.deepEqual([...(await allowed())], ["acc2", "shop1"], "keeps the last list");
    answer = { ok: true, json: async () => ({ zalo_accounts: [] }) };
    assert.equal((await allowed()).size, 0, "turned off in the UI");
    const never = createCallAccounts({ url: "", fetchImpl });
    assert.equal((await never()).size, 0, "off without a gateway");
});

test("validateSignal only lets allowlisted accounts reach known voicecall paths", () => {
    const allowed = new Set(["acc2"]);
    assert.equal(validateSignal({ account: "default", path: "cancel", params: {} }, allowed).status, 403);
    assert.equal(validateSignal({ account: "acc2", path: "../message/send", params: {} }, allowed).status, 400);
    assert.equal(
        validateSignal({ account: "acc2", path: "requestcall", params: {} }, allowed).error,
        "missing calleeId",
    );
    assert.equal(validateSignal({ account: "acc2", path: "cancel", params: [] }, allowed).status, 400);
    assert.deepEqual(
        validateSignal(
            { account: "acc2", path: "requestcall", params: { calleeId: "1", callId: 7 }, with_imei: true },
            allowed,
        ),
        { path: "requestcall", params: { calleeId: "1", callId: 7 }, withImei: true },
    );
    assert.ok(CALL_PATHS.has("endcall"));
});

test("ensureVoicecallApi signs params with the session and calls the voice_call host", async () => {
    const calls = [];
    const api = {
        zpwServiceMap: { voice_call: ["https://voicecall-wpa.chat.zalo.me/"] },
        custom(name, callback) {
            const ctx = { imei: "imei-1" };
            const utils = {
                encodeAES: (text) => `enc(${text})`,
                makeURL: (base, params) => `${base}?params=${params.params}`,
                request: async (url, options) => {
                    calls.push({ url, options });
                    return "response";
                },
                resolve: async (res) => ({ resolved: res }),
            };
            Object.defineProperty(this, name, { value: (props) => callback({ ctx, utils, props }) });
        },
    };
    const signal = ensureVoicecallApi(api);
    assert.equal(ensureVoicecallApi(api), signal, "registers once");
    const data = await signal({ path: "requestcall", params: { calleeId: "9" }, withImei: true });
    assert.deepEqual(data, { resolved: "response" });
    assert.equal(
        calls[0].url,
        'https://voicecall-wpa.chat.zalo.me/api/voicecall/requestcall?params=enc({"calleeId":"9","imei":"imei-1"})',
    );
    assert.equal(calls[0].options.method, "GET");
});

test("forwardVoip only sends allowlisted accounts to zalo-call", async () => {
    const sent = [];
    const fetchImpl = async (url, options) => {
        sent.push({ url, options });
        return { ok: true };
    };
    const opts = {
        url: "http://zalo-call:7009/call/event",
        token: "t",
        allowed: async () => new Set(["acc2"]),
        fetchImpl,
    };
    const control = { act: "answer", act_type: "voip", data: { callId: 1 } };
    assert.equal(await forwardVoip("default", control, opts), false);
    assert.equal(await forwardVoip("acc2", control, { ...opts, url: "" }), false);
    assert.equal(sent.length, 0);
    assert.equal(await forwardVoip("acc2", control, opts), true);
    assert.equal(sent[0].options.headers.authorization, "Bearer t");
    assert.deepEqual(JSON.parse(sent[0].options.body), { account: "acc2", control });
    const failing = async () => {
        throw new Error("down");
    };
    assert.equal(await forwardVoip("acc2", control, { ...opts, fetchImpl: failing }), false);
});

test("ZALO_TRACE chỉ ghi tài khoản được chọn, file 0600, dừng ở giới hạn", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ztrace-"));
    assert.deepEqual([...traceAccounts(" shop1, ,acc2 ")], ["shop1", "acc2"]);
    assert.equal(openTrace("default", traceAccounts("shop1"), dir), null);
    const trace = openTrace("shop1", traceAccounts("shop1"), dir);
    assert.equal(openTrace("shop1", traceAccounts("shop1"), dir), trace);
    trace.write("message", { data: { msgType: "chat.gif" } });
    const file = path.join(dir, "shop1.jsonl");
    assert.equal(fs.statSync(file).mode & 0o777, 0o600);
    const row = JSON.parse(fs.readFileSync(file, "utf8").trim());
    assert.equal(row.kind, "message");
    assert.equal(row.payload.data.msgType, "chat.gif");
    const small = new EventTrace(path.join(dir, "cap.jsonl"), 10);
    small.write("message", { big: "x".repeat(50) });
    small.write("message", { more: 1 });
    assert.equal(fs.readFileSync(path.join(dir, "cap.jsonl"), "utf8").split("\n").filter(Boolean).length, 1);
});

test("RecentMessages.forget bỏ đúng khoá của một tài khoản", () => {
    const r = new RecentMessages(10);
    r.remember(["acc2:1", "acc2:2"], { summary: "của acc2" });
    r.remember(["shop1:1"], { summary: "của shop1" });
    assert.equal(r.forget("acc2:"), 2);
    assert.equal(r.get("acc2:1"), undefined);
    assert.equal(r.get("shop1:1").summary, "của shop1");
});

test("forgetAccount xoá tin của tài khoản đã gỡ khỏi recent-messages.json, giữ tài khoản khác", () => {
    const dir = tempDir();
    const file = path.join(dir, "recent-messages.json");
    const quotableFile = path.join(dir, "quotable-messages.json");
    writePrivateJson(file, [
        ["acc2:11", { summary: "tin của acc2", sender: "Khách" }],
        ["shop1:22", { summary: "tin của shop1", sender: "Khách" }],
    ]);
    writePrivateJson(quotableFile, [
        ["acc2:11", { msgId: "11", content: "trích acc2" }],
        ["shop1:22", { msgId: "22", content: "trích shop1" }],
    ]);
    restoreRecent(file, quotableFile);
    forgetAccount("acc2", file, quotableFile);
    const saved = fs.readFileSync(file, "utf8");
    assert.ok(!saved.includes("tin của acc2"));
    assert.ok(saved.includes("tin của shop1"));
    // Tin để trích dẫn được lưu cùng (bot khởi động lại vẫn trích dẫn được) và cũng bị quên.
    const quotes = fs.readFileSync(quotableFile, "utf8");
    assert.ok(!quotes.includes("trích acc2"));
    assert.ok(quotes.includes("trích shop1"));
    fs.rmSync(dir, { recursive: true, force: true });
});

test("quoteFields giữ đúng trường zca-js cần để trích dẫn; quoteFallbackText khi không còn dữ liệu", () => {
    const data = {
        msgId: "8553603243260",
        cliMsgId: "1764669",
        uidFrom: "0",
        msgType: "webchat",
        content: "[omi own Z3]",
        propertyExt: { color: 0 },
        ts: "1764669",
        ttl: 0,
        dName: "Nguyen Van B",
        quote: { msg: "x" },
    };
    assert.deepEqual(quoteFields(data), {
        msgId: "8553603243260",
        cliMsgId: "1764669",
        uidFrom: "0",
        msgType: "webchat",
        content: "[omi own Z3]",
        propertyExt: { color: 0 },
        ts: "1764669",
        ttl: 0,
    });
    assert.deepEqual(quoteFields(undefined), {});
    assert.equal(quoteFallbackText("Dạ 8h", { summary: "Mai mở mấy giờ?" }), "↪ «Mai mở mấy giờ?»\nDạ 8h");
    assert.equal(quoteFallbackText("Dạ 8h", undefined), "Dạ 8h");
});

test("removeTrace đóng và xoá file trace của tài khoản", () => {
    const dir = tempDir();
    const trace = openTrace("acc2", new Set(["acc2"]), dir);
    trace.write("message", { text: "x" });
    removeTrace("acc2", dir);
    assert.equal(fs.existsSync(path.join(dir, "acc2.jsonl")), false);
    trace.write("message", { text: "sau khi gỡ" }); // không lỗi, không ghi
    assert.equal(fs.existsSync(path.join(dir, "acc2.jsonl")), false);
    removeTrace("chua-co", dir); // không có file: không lỗi
    fs.rmSync(dir, { recursive: true, force: true });
});

test("accountRoutes: gỡ tài khoản quên luôn dữ liệu ngoài thư mục của nó", async () => {
    const dir = tempDir();
    const calls = [];
    const manager = {
        list: () => [],
        stop: async (name) => calls.push(["stop", name]),
        restart: async (name) => calls.push(["restart", name]),
        forget: async (name) => calls.push(["forget", name]),
    };
    const handle = accountRoutes(manager, { accountsDir: dir });
    fs.mkdirSync(path.join(dir, "acc2"));
    const res = {
        status: 0,
        writeHead(s) {
            this.status = s;
        },
        end() {},
    };
    await handle({ method: "DELETE", url: "/accounts/acc2" }, res, () => {});
    assert.equal(res.status, 204);
    assert.deepEqual(calls, [
        ["stop", "acc2"],
        ["forget", "acc2"],
    ]);
    assert.equal(fs.existsSync(path.join(dir, "acc2")), false);
    fs.rmSync(dir, { recursive: true, force: true });
});

test("accountRoutes: QR quét xong sau khi tài khoản đã gỡ thì không lưu, không chạy lại", async () => {
    const dir = tempDir();
    const calls = [];
    const manager = {
        list: () => [],
        stop: async (name) => calls.push(["stop", name]),
        restart: async (name) => calls.push(["restart", name]),
    };
    let scanned;
    const fakeZalo = () => ({
        // Chưa phát "QR generated" nên phiên chưa có abort: gỡ không huỷ được phía zca-js.
        loginQR: () =>
            new Promise((resolve) => {
                scanned = () =>
                    resolve({
                        getContext: () => ({
                            cookie: { toJSON: () => ({ cookies: [{ key: "a" }] }) },
                            imei: "i",
                            userAgent: "u",
                        }),
                    });
            }),
    });
    const handle = accountRoutes(manager, { createZalo: fakeZalo, accountsDir: dir });
    const res = () => ({
        status: 0,
        writeHead(s) {
            this.status = s;
        },
        end() {},
    });
    await handle({ method: "POST", url: "/accounts/acc2/login" }, res(), () => {});
    await handle({ method: "DELETE", url: "/accounts/acc2" }, res(), () => {});
    scanned();
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(fs.existsSync(path.join(dir, "acc2", "credentials.json")), false);
    assert.deepEqual(calls, [["stop", "acc2"]]);
    fs.rmSync(dir, { recursive: true, force: true });
});

test("BOT_ACCOUNT: chỉ tìm thấy đúng tài khoản của container, tên sai thì không chạy", () => {
    const dir = tempDir();
    for (const name of ["vetgo-uat.acc2", "vetgo-uat.shop1"]) {
        writePrivateJson(path.join(dir, name, "credentials.json"), credentials);
    }
    assert.deepEqual(
        discoverAccounts(dir, "vetgo-uat.acc2").map((a) => a.name),
        ["vetgo-uat.acc2"],
    );
    assert.equal(discoverAccounts(dir, "").length, 2);
    assert.equal(onlyAccount(" vetgo-uat.acc2 "), "vetgo-uat.acc2");
    assert.equal(onlyAccount(""), "");
    assert.throws(() => onlyAccount("../etc"));
    fs.rmSync(dir, { recursive: true, force: true });
});

test("accountRoutes một tài khoản: tài khoản khác không đăng nhập, không gỡ được, không hiện", async () => {
    const dir = tempDir();
    const calls = [];
    const manager = {
        list: () => [
            { name: "a.acc2", state: "running" },
            { name: "a.shop1", state: "running" },
        ],
        stop: async (name) => calls.push(["stop", name]),
        restart: async (name) => calls.push(["restart", name]),
    };
    const handle = accountRoutes(manager, { accountsDir: dir, only: "a.acc2" });
    const call = async (method, url) => {
        const res = {
            status: 0,
            body: "",
            writeHead(s) {
                this.status = s;
            },
            end(b = "") {
                this.body = b;
            },
        };
        await handle({ method, url }, res, (r, status, body) => r.writeHead(status) || r.end(body));
        return res;
    };
    assert.deepEqual(
        JSON.parse((await call("GET", "/accounts")).body).map((a) => a.name),
        ["a.acc2"],
    );
    assert.equal((await call("POST", "/accounts/a.shop1/login")).status, 404);
    assert.equal((await call("DELETE", "/accounts/a.shop1")).status, 404);
    assert.equal((await call("POST", "/accounts/a.shop1/restart")).status, 404);
    assert.deepEqual(calls, []);
    fs.rmSync(dir, { recursive: true, force: true });
});

test("watchdogStaleMs: mặc định 6 phút, 0 thì tắt, OBSERVE chỉ đo", () => {
    assert.equal(DEFAULT_WATCHDOG_STALE_MS, 360_000);
    assert.equal(watchdogStaleMs({}), 360_000);
    assert.equal(watchdogStaleMs({ ZALO_WATCHDOG_STALE_MS: "" }), 360_000);
    assert.equal(watchdogStaleMs({ ZALO_WATCHDOG_STALE_MS: "0" }), 0);
    assert.equal(watchdogStaleMs({ ZALO_WATCHDOG_STALE_MS: "90000" }), 90_000);
    assert.equal(watchdogStaleMs({ ZALO_WATCHDOG_STALE_MS: "abc" }), 360_000);
    assert.equal(watchdogStaleMs({ ZALO_WATCHDOG_STALE_MS: "0", ZALO_WATCHDOG_OBSERVE: "1" }), Infinity);
});

test("acceptFriend chấp nhận lời mời bằng phiên của bot, kiểm tra uid", async () => {
    const calls = [];
    const api = { acceptFriendRequest: async (id) => calls.push(id) };
    assert.deepEqual(await acceptFriend(api, " 6189264738021234567 "), { status: 200, message: "accepted" });
    assert.deepEqual(calls, ["6189264738021234567"]);
    assert.equal((await acceptFriend(api, "abc")).status, 400);
    assert.equal((await acceptFriend(api, "")).status, 400);
    const failing = {
        acceptFriendRequest: async () => {
            throw new Error("network down");
        },
    };
    assert.equal((await acceptFriend(failing, "123456")).status, 502);
});

function mp4Box(kind, body) {
    const head = Buffer.alloc(8);
    head.writeUInt32BE(8 + body.length, 0);
    head.write(kind, 4, "latin1");
    return Buffer.concat([head, body]);
}

test("mp4Info đọc thời lượng (mvhd) và kích thước video (tkhd), bỏ track âm thanh", () => {
    const mvhd = Buffer.alloc(100);
    mvhd.writeUInt32BE(1000, 12); // timescale
    mvhd.writeUInt32BE(8500, 16); // 8,5 giây
    const tkhd = (w, h) => {
        const body = Buffer.alloc(84);
        body.writeUInt32BE(w << 16, 76);
        body.writeUInt32BE(h << 16, 80);
        return mp4Box("tkhd", body);
    };
    const moov = mp4Box(
        "moov",
        Buffer.concat([mp4Box("mvhd", mvhd), mp4Box("trak", tkhd(0, 0)), mp4Box("trak", tkhd(720, 1280))]),
    );
    const file = Buffer.concat([mp4Box("ftyp", Buffer.from("isom0000")), moov]);
    assert.deepEqual(mp4Info(file), { duration: 8500, width: 720, height: 1280 });
    assert.deepEqual(mp4Info(Buffer.from("not an mp4 at all")), {});
});

test("solidPng tạo PNG hợp lệ đúng kích thước; splitVoices tách video mp4", () => {
    const png = solidPng(320, 180, [32, 32, 32]);
    assert.deepEqual(imageSize(png), { width: 320, height: 180 });
    const b64 = (s) => Buffer.from(s).toString("base64");
    const { voices, videos, files } = splitVoices([
        { name: "a.m4a", content_type: "audio/mp4", data: b64("A") },
        { name: "v.mp4", content_type: "video/mp4", data: b64("V") },
        { name: "x.pdf", content_type: "application/pdf", data: b64("P") },
        { name: "rong.mp4", content_type: "video/mp4", data: "" },
    ]);
    assert.deepEqual([voices.length, videos.length, files.length], [1, 1, 1]);
    assert.equal(videos[0].filename, "v.mp4");
});

/** api giả cho /friend/request: mỗi hàm là kết quả hoặc lỗi cần ném. */
function fakeFriendApi({ user, state, find, send, accept } = {}) {
    const calls = [];
    const run = (value) => {
        if (value instanceof Error) throw value;
        return value;
    };
    return {
        calls,
        findUser: async (phone) => {
            calls.push(["findUser", phone]);
            return find ? run(find) : user;
        },
        getFriendRequestStatus: async (uid) => {
            calls.push(["status", uid]);
            return run(state ?? { is_friend: 0, is_requested: 0, is_requesting: 0 });
        },
        acceptFriendRequest: async (uid) => {
            calls.push(["accept", uid]);
            return run(accept ?? "");
        },
        sendFriendRequest: async (msg, uid) => {
            calls.push(["send", msg, uid]);
            return run(send ?? "");
        },
    };
}

const zaloUser = {
    uid: "111222333",
    globalId: "G123",
    display_name: "Khách A",
    zalo_name: "A",
    avatar: "https://a/x.jpg",
};
const zaloInfo = { uid: "111222333", global_id: "G123", name: "Khách A", avatar: "https://a/x.jpg" };

test("requestFriend: số sai dạng hoặc mã 219 là invalid_phone (422)", async () => {
    const api = fakeFriendApi({ user: zaloUser });
    assert.deepEqual((await requestFriend(api, { phone: "abc" }, freshDir())).status, 422);
    assert.equal(api.calls.length, 0); // không gọi Zalo khi số sai dạng
    const bad = fakeFriendApi({ find: new ZaloApiError("Số điện thoại không hợp lệ", 219) });
    assert.deepEqual(await requestFriend(bad, { phone: "0901234567" }, freshDir()), {
        status: 422,
        body: { status: "invalid_phone", code: 219, error: "Số điện thoại không hợp lệ." },
    });
});

test("requestFriend: tự đổi số về 84... trước findUser, không phụ thuộc ngôn ngữ phiên", async () => {
    const api = fakeFriendApi({ user: zaloUser, state: { is_friend: 1 } });
    await requestFriend(api, { phone: "0901 234.567" }, freshDir());
    assert.deepEqual(api.calls[0], ["findUser", "84901234567"]);
});

test("requestFriend: không có uid (zca-js nuốt mã 216) là not_found (404)", async () => {
    for (const user of [undefined, null, {}, { uid: "" }]) {
        const res = await requestFriend(fakeFriendApi({ user }), { phone: "0901234567" }, freshDir());
        assert.equal(res.status, 404);
        assert.equal(res.body.status, "not_found");
    }
});

test("requestFriend: lỗi khác của findUser là 502 giữ mã thô; lỗi mạng mã null", async () => {
    const res = await requestFriend(
        fakeFriendApi({ find: new ZaloApiError("lạ", 223) }),
        { phone: "0901234567" },
        freshDir(),
    );
    assert.deepEqual(res, { status: 502, body: { status: "error", code: 223, error: "lạ" } });
    const net = await requestFriend(
        fakeFriendApi({ find: new Error("fetch failed") }),
        { phone: "0901234567" },
        freshDir(),
    );
    assert.deepEqual(net, { status: 502, body: { status: "error", code: null, error: "fetch failed" } });
});

test("requestFriend: Zalo báo giới hạn tìm số thì 429 limited, tạm dừng tìm số của tài khoản", async () => {
    const dir = freshDir();
    const api = fakeFriendApi({ find: new ZaloApiError("quá giới hạn", 221) });
    const res = await requestFriend(api, { account: "a", phone: "0901234567" }, dir);
    assert.equal(res.status, 429);
    assert.equal(res.body.status, "limited");
    assert.equal(res.body.code, "search_limited");
    assert.equal(res.body.reason, "paused");
    assert.ok(res.body.retry_after > Date.now());
    // Đang tạm dừng: số khác cũng không gọi findUser.
    const again = await requestFriend(api, { account: "a", phone: "0907654321" }, dir);
    assert.equal(again.status, 429);
    assert.equal(api.calls.filter(([n]) => n === "findUser").length, 1);
});

test("requestFriend: theo getFriendRequestStatus (bạn, đã mời, khách mời mình)", async () => {
    const friend = fakeFriendApi({ user: zaloUser, state: { is_friend: 1, is_requested: 0, is_requesting: 0 } });
    assert.deepEqual(await requestFriend(friend, { phone: "0901234567" }, freshDir()), {
        status: 200,
        body: { status: "friend", action: "none", ...zaloInfo },
    });
    assert.ok(!friend.calls.some(([name]) => name === "send"));

    const requested = fakeFriendApi({ user: zaloUser, state: { is_friend: 0, is_requested: 1, is_requesting: 0 } });
    assert.deepEqual((await requestFriend(requested, { phone: "0901234567" }, freshDir())).body.status, "sent");
    assert.ok(!requested.calls.some(([name]) => name === "send"));

    const requesting = fakeFriendApi({ user: zaloUser, state: { is_friend: 0, is_requested: 0, is_requesting: 1 } });
    const res = await requestFriend(requesting, { phone: "0901234567" }, freshDir());
    assert.equal(res.status, 200);
    assert.equal(res.body.status, "friend");
    assert.deepEqual(requesting.calls.at(-1), ["accept", "111222333"]);

    const acceptFails = fakeFriendApi({
        user: zaloUser,
        state: { is_requesting: 1 },
        accept: new ZaloApiError("lỗi", 500),
    });
    assert.deepEqual((await requestFriend(acceptFails, { phone: "0901234567" }, freshDir())).body.code, 500);
});

test("requestFriend: gửi lời mời và ánh xạ mã 225, 222, 215, mã khác", async () => {
    const api = fakeFriendApi({ user: zaloUser });
    assert.deepEqual(await requestFriend(api, { phone: "+84901234567", message: "Chào bạn" }, freshDir()), {
        status: 200,
        body: { status: "sent", action: "sent", ...zaloInfo },
    });
    assert.deepEqual(api.calls.at(-1), ["send", "Chào bạn", "111222333"]);

    for (const [code, action] of [
        [225, "none"],
        [222, "accepted"],
    ]) {
        const res = await requestFriend(
            fakeFriendApi({ user: zaloUser, send: new ZaloApiError("x", code) }),
            {
                phone: "0901234567",
            },
            freshDir(),
        );
        assert.deepEqual(res, { status: 200, body: { status: "friend", action, ...zaloInfo } });
    }
    const blocked = await requestFriend(
        fakeFriendApi({ user: zaloUser, send: new ZaloApiError("chặn", 215) }),
        {
            phone: "0901234567",
        },
        freshDir(),
    );
    assert.equal(blocked.status, 403);
    assert.equal(blocked.body.status, "blocked");
    assert.equal(blocked.body.code, 215);

    const other = await requestFriend(
        fakeFriendApi({ user: zaloUser, send: new ZaloApiError("lạ", 223) }),
        {
            phone: "0901234567",
        },
        freshDir(),
    );
    assert.deepEqual(other, { status: 502, body: { status: "error", code: 223, error: "lạ" } });
    const net = await requestFriend(
        fakeFriendApi({ user: zaloUser, state: new Error("timeout") }),
        {
            phone: "0901234567",
        },
        freshDir(),
    );
    assert.deepEqual(net, { status: 502, body: { status: "error", code: null, error: "timeout" } });
});

test("friendStatus: chỉ đọc getFriendRequestStatus, không gửi lời mời, không tra số", async () => {
    const cases = [
        [{ is_friend: 1, is_requested: 0, is_requesting: 0 }, "friend"],
        [{ is_friend: 0, is_requested: 1, is_requesting: 0 }, "requested"],
        [{ is_friend: 0, is_requested: 0, is_requesting: 1 }, "requesting"],
        [{ is_friend: 0, is_requested: 0, is_requesting: 0 }, "none"],
        [null, "none"],
    ];
    for (const [state, expected] of cases) {
        const api = fakeFriendApi({ state: state ?? undefined });
        if (state === null) api.getFriendRequestStatus = async () => null;
        assert.deepEqual(await friendStatus(api, { uid: " 111222333 " }), {
            status: 200,
            body: { status: expected, uid: "111222333" },
        });
        assert.ok(!api.calls.some(([name]) => ["send", "accept", "findUser"].includes(name)));
    }
});

test("friendStatus: uid sai dạng là 400 và không gọi Zalo", async () => {
    for (const uid of [undefined, "", "abc", "1234", "1".repeat(26), "0901 234"]) {
        const api = fakeFriendApi();
        const res = await friendStatus(api, { uid });
        assert.equal(res.status, 400);
        assert.equal(typeof res.body.error, "string");
        assert.equal(api.calls.length, 0);
    }
});

test("friendStatus: lỗi Zalo là 502 giữ mã thô; lỗi mạng mã null", async () => {
    assert.deepEqual(
        await friendStatus(fakeFriendApi({ state: new ZaloApiError("quá giới hạn", 221) }), { uid: 111222333 }),
        {
            status: 502,
            body: { status: "error", code: 221, error: "quá giới hạn" },
        },
    );
    assert.deepEqual(await friendStatus(fakeFriendApi({ state: new Error("timeout") }), { uid: "111222333" }), {
        status: 502,
        body: { status: "error", code: null, error: "timeout" },
    });
});

test("createUserReminder: nhắc hẹn 1-1, kiểm tra đầu vào, giữ mã lỗi Zalo", async () => {
    const calls = [];
    const api = {
        createReminder: async (options, threadId, type) => {
            calls.push([options, threadId, type]);
            return { reminderId: "R1", toUid: threadId };
        },
    };
    const payload = { thread_id: "111222333", title: "Lịch tái khám", start_time: 1_764_000_000_000 };
    assert.deepEqual(await createUserReminder(api, payload), { status: 200, body: { reminder_id: "R1" } });
    assert.deepEqual(calls[0], [
        { title: "Lịch tái khám", startTime: 1_764_000_000_000, repeat: 0 },
        "111222333",
        ThreadType.User,
    ]);
    await createUserReminder(api, { ...payload, emoji: "🐶", repeat: 2 });
    assert.equal(calls[1][0].emoji, "🐶");
    assert.equal(calls[1][0].repeat, 2);
    assert.equal((await createUserReminder(api, { ...payload, repeat: 4 })).status, 400);
    assert.equal((await createUserReminder(api, { ...payload, repeat: "1" })).status, 400);

    assert.equal((await createUserReminder(api, { ...payload, thread_id: "abc" })).status, 400);
    assert.equal((await createUserReminder(api, { ...payload, title: " " })).status, 400);
    assert.equal((await createUserReminder(api, { ...payload, start_time: "1764000000000" })).status, 400);
    assert.equal((await createUserReminder(api, { ...payload, start_time: 0 })).status, 400);
    assert.equal(calls.length, 2);

    const failing = { createReminder: async () => Promise.reject(new ZaloApiError("không được", 114)) };
    assert.deepEqual(await createUserReminder(failing, payload), {
        status: 502,
        body: { code: 114, error: "không được" },
    });
    const net = { createReminder: async () => Promise.reject(new Error("fetch failed")) };
    assert.deepEqual(await createUserReminder(net, payload), {
        status: 502,
        body: { code: null, error: "fetch failed" },
    });
    const empty = { createReminder: async () => ({}) };
    assert.equal((await createUserReminder(empty, payload)).status, 502);
});

test("sendFailure: Zalo refusal keeps Zalo's Vietnamese reason and code (422); other errors are temporary (502)", () => {
    const refused = sendFailure(
        new ZaloApiError(
            "Bạn chưa thể gửi tin nhắn đến người này vì người này chặn không nhận tin nhắn từ người lạ.",
            114,
        ),
    );
    assert.equal(refused.status, 422);
    assert.equal(refused.body.code, 114);
    assert.match(refused.body.error, /^Zalo từ chối: Bạn chưa thể gửi tin nhắn.*\(mã 114\)\.$/);
    const temp = sendFailure(new Error("socket hang up"));
    assert.equal(temp.status, 502);
    assert.equal(temp.body.error, "Không gửi được qua Zalo: socket hang up.");
    assert.equal(sendFailure(new ZaloApiError("", 7)).body.error, "Zalo từ chối: không rõ lý do (mã 7).");
});

/** api giả ghi lại mọi lời gọi: `impl[name]` (hàm, giá trị hay Error) quyết định kết quả. */
function fakeApi(impl = {}) {
    const calls = [];
    return new Proxy(
        { calls },
        {
            get(target, name) {
                if (name in target) return target[name];
                return async (...args) => {
                    calls.push([name, ...args]);
                    const v = impl[name];
                    if (v instanceof Error) throw v;
                    return typeof v === "function" ? v(...args) : v;
                };
            },
        },
    );
}

test("befriend / requestFriendByUid: theo trạng thái, không tra số; uid sai là 400", async () => {
    const state = (s) => fakeApi({ getFriendRequestStatus: s });
    let api = state({ is_friend: 1 });
    assert.deepEqual(await requestFriendByUid(api, { uid: "111222333" }), {
        status: 200,
        body: { status: "friend", action: "none", uid: "111222333" },
    });
    assert.ok(!api.calls.some(([n]) => n === "sendFriendRequest" || n === "findUser"));
    api = state({ is_requested: 1 });
    assert.equal((await requestFriendByUid(api, { uid: "111222333" })).body.status, "sent");
    api = state({ is_requesting: 1 });
    assert.equal((await requestFriendByUid(api, { uid: "111222333" })).body.status, "friend");
    assert.ok(api.calls.some(([n, uid]) => n === "acceptFriendRequest" && uid === "111222333"));
    api = state({});
    assert.equal((await requestFriendByUid(api, { uid: "111222333", message: "Chào bạn" })).body.status, "sent");
    assert.deepEqual(
        api.calls.find(([n]) => n === "sendFriendRequest"),
        ["sendFriendRequest", "Chào bạn", "111222333"],
    );
    const blocked = await befriend(
        fakeApi({ getFriendRequestStatus: {}, sendFriendRequest: new ZaloApiError("x", 215) }),
        "1234567",
    );
    assert.equal(blocked.status, 403);
    for (const uid of [undefined, "abc", "12"]) {
        api = fakeApi();
        assert.equal((await requestFriendByUid(api, { uid })).status, 400);
        assert.equal(api.calls.length, 0);
    }
});

test("listFriendRequests: chỉ lời mời nhận được (recommType 2) và đã gửi, mới nhất trước; mã 112 là danh sách trống", async () => {
    const recomm = {
        recommItems: [
            {
                dataInfo: {
                    userId: "1001",
                    displayName: "An",
                    avatar: "a",
                    recommType: 2,
                    recommTime: 10,
                    recommInfo: { message: "Hi" },
                },
            },
            { dataInfo: { userId: "1002", zaloName: "Gợi ý", recommType: 1, recommTime: 99 } },
            { dataInfo: { userId: "1003", displayName: "Bình", recommType: 2, recommTime: 20 } },
        ],
    };
    const sent = {
        2001: { userId: "2001", displayName: "Chi", avatar: "c", fReqInfo: { message: "Kết bạn nhé", time: 5 } },
    };
    let res = await listFriendRequests(fakeApi({ getFriendRecommendations: recomm, getSentFriendRequest: sent }));
    assert.equal(res.status, 200);
    assert.deepEqual(
        res.body.received.map((r) => [r.uid, r.name]),
        [
            ["1003", "Bình"],
            ["1001", "An"],
        ],
    );
    assert.equal(res.body.received[1].message, "Hi");
    assert.deepEqual(res.body.sent, [{ uid: "2001", name: "Chi", avatar: "c", message: "Kết bạn nhé", time: 5 }]);
    res = await listFriendRequests(
        fakeApi({ getFriendRecommendations: recomm, getSentFriendRequest: new ZaloApiError("", 112) }),
    );
    assert.deepEqual(res.body.sent, []);
    res = await listFriendRequests(fakeApi({ getFriendRecommendations: new ZaloApiError("hỏng", 500) }));
    assert.deepEqual(res, { status: 502, body: { code: 500, error: "hỏng" } });
});

test("answerFriendRequest: reject / undo theo uid", async () => {
    let api = fakeApi();
    assert.equal((await answerFriendRequest(api, { uid: "1234567" }, "reject")).status, 200);
    assert.deepEqual(api.calls, [["rejectFriendRequest", "1234567"]]);
    api = fakeApi();
    assert.equal((await answerFriendRequest(api, { uid: "1234567" }, "undo")).status, 200);
    assert.deepEqual(api.calls, [["undoFriendRequest", "1234567"]]);
    assert.equal((await answerFriendRequest(fakeApi(), { uid: "x" }, "reject")).status, 400);
    assert.equal((await answerFriendRequest(fakeApi(), { uid: "1234567" }, "delete")).status, 400);
});

test("nhắc hẹn 1-1: kiểm đầu vào, xem (sớm trước), sửa gửi đủ trường, xoá", async () => {
    assert.deepEqual(reminderOptions({ title: " Tái khám ", start_time: 5, repeat: 3, emoji: "🐾" }), {
        options: { title: "Tái khám", startTime: 5, repeat: 3, emoji: "🐾" },
    });
    assert.ok(reminderOptions({ title: "x".repeat(1001), start_time: 5 }).error);
    const raw = (id, start, title) => ({
        reminderId: id,
        startTime: start,
        params: { title },
        emoji: "⏰",
        repeat: 0,
        creatorUid: 9,
    });
    let api = fakeApi({ getListReminder: [raw("R2", 200, "Sau"), raw("R1", 100, "Trước"), { startTime: 1 }] });
    const list = await listUserReminders(api, { thread_id: "111222333" });
    assert.deepEqual(
        list.body.reminders.map((r) => [r.reminder_id, r.title]),
        [
            ["R1", "Trước"],
            ["R2", "Sau"],
        ],
    );
    assert.deepEqual(api.calls[0], ["getListReminder", { page: 1, count: 50 }, "111222333", ThreadType.User]);

    api = fakeApi({ editReminder: (o) => ({ ...o, params: { title: o.title }, reminderId: o.topicId }) });
    const edited = await editUserReminder(api, {
        thread_id: "111222333",
        reminder_id: "R1",
        title: "Tiêm",
        start_time: 7,
    });
    assert.equal(edited.status, 200);
    // Zalo ghi đè mọi trường: luôn gửi repeat và emoji (mặc định ⏰).
    assert.deepEqual(api.calls[0], [
        "editReminder",
        { title: "Tiêm", startTime: 7, repeat: 0, emoji: "⏰", topicId: "R1" },
        "111222333",
        ThreadType.User,
    ]);
    assert.equal(edited.body.reminder.reminder_id, "R1");
    assert.equal(
        (await editUserReminder(fakeApi(), { thread_id: "111222333", title: "x", start_time: 7 })).status,
        400,
    );

    api = fakeApi();
    assert.equal((await removeUserReminder(api, { thread_id: "111222333", reminder_id: "R1" })).status, 200);
    assert.deepEqual(api.calls[0], ["removeReminder", "R1", "111222333", ThreadType.User]);
});

test("markSeen: gửi đúng dữ liệu tin cuối của khách; chưa có tin thì bỏ qua", async () => {
    const d = {
        msgId: 11,
        cliMsgId: 22,
        uidFrom: "333",
        idTo: "444",
        msgType: "webchat",
        st: 3,
        at: 5,
        cmd: 501,
        ts: "9",
        content: "hi",
    };
    assert.deepEqual(seenParams(d), {
        msgId: "11",
        cliMsgId: "22",
        uidFrom: "333",
        idTo: "444",
        msgType: "webchat",
        st: 3,
        at: 5,
        cmd: 501,
        ts: "9",
    });
    let api = fakeApi();
    assert.deepEqual(await markSeen(api, d, false), { status: 200, body: { seen: true } });
    assert.equal(api.calls[0][0], "sendSeenEvent");
    assert.equal(api.calls[0][2], ThreadType.User);
    api = fakeApi();
    assert.deepEqual(await markSeen(api, undefined, false), { status: 200, body: { seen: false } });
    assert.equal(api.calls.length, 0);
});

test("sendTyping, sendContactCard, sendLinkPreview", async () => {
    let api = fakeApi();
    assert.equal((await sendTyping(api, { thread_id: "111222333", is_group: true })).status, 200);
    assert.deepEqual(api.calls[0], ["sendTypingEvent", "111222333", ThreadType.Group]);
    assert.equal((await sendTyping(fakeApi(), { thread_id: "" })).status, 400);

    const normalize = (p) => (p === "0901234567" ? "84901234567" : null);
    // Theo uid: tra tên bằng getUserInfo (để gateway ghi tên, không ghi uid); tra lỗi thì tên trống.
    api = fakeApi({
        sendCard: { msgId: 77 },
        getUserInfo: { changed_profiles: { "5556667_0": { displayName: "BS Minh" } } },
    });
    assert.deepEqual(await sendContactCard(api, { thread_id: "111222333", user_id: "5556667" }, normalize), {
        status: 200,
        body: { message_id: "77", uid: "5556667", name: "BS Minh" },
    });
    assert.deepEqual(
        api.calls.find(([n]) => n === "sendCard"),
        ["sendCard", { userId: "5556667" }, "111222333", ThreadType.User],
    );
    api = fakeApi({ sendCard: { msgId: 79 }, getUserInfo: new Error("timeout") });
    assert.equal((await sendContactCard(api, { thread_id: "111222333", user_id: "5556667" }, normalize)).body.name, "");
    api = fakeApi({ findUser: { uid: 888999, display_name: "BS Lan" }, sendCard: { msgId: 78 } });
    const byPhone = await sendContactCard(api, { thread_id: "111222333", phone: "0901234567" }, normalize);
    assert.equal(byPhone.body.uid, "888999");
    assert.equal(byPhone.body.name, "BS Lan");
    assert.deepEqual(api.calls[1][1], { userId: "888999", phoneNumber: "84901234567" });
    assert.equal((await sendContactCard(fakeApi(), { thread_id: "111222333", phone: "abc" }, normalize)).status, 400);
    assert.equal(
        (await sendContactCard(fakeApi({ findUser: {} }), { thread_id: "111222333", phone: "0901234567" }, normalize))
            .status,
        404,
    );

    api = fakeApi({ sendLink: { msgId: "L1" } });
    assert.deepEqual(
        await sendLinkPreview(api, { thread_id: "111222333", url: "https://vetgo.vn/dat-lich", text: "Đặt lịch" }),
        {
            status: 200,
            body: { message_id: "L1" },
        },
    );
    assert.deepEqual(api.calls[0][1], { link: "https://vetgo.vn/dat-lich", msg: "Đặt lịch" });
    for (const url of ["javascript:alert(1)", "ftp://x", "vetgo.vn", ""]) {
        assert.equal((await sendLinkPreview(fakeApi(), { thread_id: "111222333", url })).status, 400, url);
    }
});

test("Dockerfile chép mọi module bot.mjs import (thiếu thì bot chết lúc chạy: ERR_MODULE_NOT_FOUND)", () => {
    const dir = path.resolve(import.meta.dirname, "..");
    const seen = new Set();
    const walk = (file) => {
        if (seen.has(file)) return;
        seen.add(file);
        const src = fs.readFileSync(path.join(dir, file), "utf8");
        for (const m of src.matchAll(/from\s+["']\.\/([\w-]+\.mjs)["']/g)) walk(m[1]);
    };
    walk("bot.mjs");
    const dockerfile = fs.readFileSync(path.join(dir, "Dockerfile"), "utf8");
    const ignore = fs.readFileSync(path.join(dir, "Dockerfile.dockerignore"), "utf8").split("\n");
    for (const file of seen) {
        assert.ok(dockerfile.includes(`deploy/${file}`), `Dockerfile không COPY deploy/${file}`);
        assert.ok(ignore.includes(`!deploy/${file}`), `Dockerfile.dockerignore không cho deploy/${file}`);
    }
    assert.ok(seen.has("actions.mjs"));
});

test("befriend: action cho biết lần gọi đã làm gì (sent / accepted / none)", async () => {
    const cases = [
        [{ is_friend: 1 }, "friend", "none"],
        [{ is_requested: 1 }, "sent", "none"],
        [{ is_requesting: 1 }, "friend", "accepted"],
        [{}, "sent", "sent"],
    ];
    for (const [state, status, action] of cases) {
        const res = await befriend(fakeApi({ getFriendRequestStatus: state }), "1234567");
        assert.deepEqual([res.body.status, res.body.action], [status, action], JSON.stringify(state));
    }
});

test("isOwnReminderEcho: bỏ thông báo nhắc hẹn của chính tài khoản ngay sau khi bot vừa thao tác", () => {
    const own = (msgType, content, threadId = "555666777") => ({ isSelf: true, threadId, data: { msgType, content } });
    const now = Date.now();
    // Chưa thao tác gì trong thread: giữ.
    assert.equal(isOwnReminderEcho("acc", own("chat.ecard", {}), "🎴 🐾 Tiêm", now), false);
    rememberReminderAct({ account: "acc", thread_id: "555666777" });
    assert.equal(isOwnReminderEcho("acc", own("chat.ecard", {}), "🎴 🐾 Tiêm", now), true);
    assert.equal(
        isOwnReminderEcho("acc", own("webchat", {}), "Nguyễn Văn A đổi thời gian nhắc hẹn Tiêm thành 09:30.", now),
        true,
    );
    // Thông báo khác, thread khác, tài khoản khác, của khách, hay đã quá hạn: giữ.
    assert.equal(isOwnReminderEcho("acc", own("webchat", {}), "Bạn vừa kết bạn với Lan", now), false);
    assert.equal(isOwnReminderEcho("acc", own("chat.ecard", {}, "999888777"), "🎴", now), false);
    assert.equal(isOwnReminderEcho("other", own("chat.ecard", {}), "🎴", now), false);
    assert.equal(isOwnReminderEcho("acc", { ...own("chat.ecard", {}), isSelf: false }, "🎴", now), false);
    // Tin hệ thống webchat sửa / xoá nhắc hẹn: Zalo không đánh isSelf, vẫn bỏ (trong khung, đúng thread).
    const sys = () => ({ isSelf: false, threadId: "555666777", data: { msgType: "webchat", content: {} } });
    assert.equal(isOwnReminderEcho("acc", sys(), "Nguyễn Văn A xóa nhắc hẹn Tiêm.", now), true);
    assert.equal(isOwnReminderEcho("acc", sys(), "Bạn vừa kết bạn với Lan", now), false);
    assert.equal(isOwnReminderEcho("acc", { ...sys(), data: { msgType: "chat.photo" } }, "nhắc hẹn", now), false);
    assert.equal(isOwnReminderEcho("acc", own("chat.ecard", {}), "🎴", now + 3 * 60 * 1000), false);
});

test("listFriends: bỏ tài khoản không còn dùng và người đã chặn, theo tên; friendView gọn", async () => {
    const raw = [
        { userId: "3", displayName: "Bình", avatar: "b", phoneNumber: "84901", isValid: 1, isBlocked: 0 },
        { userId: "1", zaloName: "An", isValid: 1 },
        { userId: "2", displayName: "Đã khoá", isValid: 0 },
        { userId: "4", displayName: "Chặn", isValid: 1, isBlocked: 1 },
        { displayName: "Không uid" },
    ];
    const res = await listFriends(fakeApi({ getAllFriends: raw }));
    assert.deepEqual(res, {
        status: 200,
        body: {
            friends: [
                { uid: "1", name: "An", avatar: "", phone: "" },
                { uid: "3", name: "Bình", avatar: "b", phone: "84901" },
            ],
        },
    });
    assert.deepEqual(friendView({ userId: 9 }), { uid: "9", name: "", avatar: "", phone: "" });
    assert.deepEqual(await listFriends(fakeApi({ getAllFriends: new ZaloApiError("x", 500) })), {
        status: 502,
        body: { code: 500, error: "x" },
    });
});

test("cachedFriends: dùng lại trong 5 phút; refresh chỉ tải lại khi lần trước đã qua 1 phút; hết hạn thì gọi lại", async () => {
    const api = fakeApi({ getAllFriends: [{ userId: "1", displayName: "An", isValid: 1 }] });
    const t0 = 1_000_000;
    const first = await cachedFriends(api, { account: "acc-cache" }, t0);
    assert.equal(first.body.friends.length, 1);
    assert.equal(first.body.cached_at, t0);
    await cachedFriends(api, { account: "acc-cache" }, t0 + 1000);
    assert.equal(api.calls.length, 1);
    // Bấm tải lại ngay: vẫn dùng danh sách vừa tải (không gọi Zalo liên tục).
    const soon = await cachedFriends(api, { account: "acc-cache", refresh: true }, t0 + 2000);
    assert.equal(api.calls.length, 1);
    assert.equal(soon.body.cached_at, t0);
    await cachedFriends(api, { account: "acc-cache", refresh: true }, t0 + 61_000);
    assert.equal(api.calls.length, 2);
    await cachedFriends(api, { account: "acc-cache" }, t0 + 61_000 + FRIENDS_CACHE_MS + 1);
    assert.equal(api.calls.length, 3);
});

// --- Danh bạ Zalo (directory.mjs) ---

const findApi = (impl = {}) =>
    fakeApi({ findUser: { uid: 900111, display_name: "Khách B", avatar: "b.jpg" }, ...impl });
const findCount = (api) => api.calls.filter(([n]) => n === "findUser").length;

test("danh bạ: tra lần đầu gọi findUser, lần sau dùng bảng (không tốn lượt); 0... và 84... là một số", async () => {
    const dir = freshDir();
    const api = findApi();
    const first = await dir.resolve(api, "a", "0901 234 567");
    assert.deepEqual(first, {
        kind: "found",
        uid: "900111",
        name: "Khách B",
        avatar: "b.jpg",
        globalId: "",
        source: "zalo",
    });
    const again = await dir.resolve(api, "a", "+84901234567");
    assert.equal(again.source, "table");
    assert.equal(findCount(api), 1);
    assert.equal(dir.budget("a").used, 1);
    // Bảng theo tài khoản: tài khoản khác tra lại.
    await dir.resolve(api, "b", "0901234567");
    assert.equal(findCount(api), 2);
});

test("danh bạ: số không có Zalo và số sai (219) được nhớ; lỗi khác không nhớ", async () => {
    const dir = freshDir({ ZALO_SEARCH_INTERACTIVE_GAP_MS: "0" });
    const none = findApi({ findUser: {} });
    assert.equal((await dir.resolve(none, "a", "0901000001")).kind, "not_found");
    assert.equal((await dir.resolve(none, "a", "0901000001")).source, "table");
    const bad = findApi({ findUser: new ZaloApiError("Số không hợp lệ", 219) });
    assert.equal((await dir.resolve(bad, "a", "0901000002")).kind, "invalid");
    assert.equal((await dir.resolve(bad, "a", "0901000002")).source, "table");
    const odd = findApi({ findUser: new ZaloApiError("lạ", 223) });
    assert.deepEqual(await dir.resolve(odd, "a", "0901000003"), {
        kind: "error",
        code: 223,
        error: "lạ",
        source: "zalo",
    });
    await dir.resolve(odd, "a", "0901000003");
    assert.equal(findCount(odd), 2);
    assert.equal((await dir.resolve(odd, "a", "abc")).kind, "invalid");
    assert.equal(findCount(odd), 2);
});

test("danh bạ: số của bạn bè (danh sách đã tải) ra uid không tốn lượt tìm số", async () => {
    const dir = freshDir();
    const api = fakeApi({
        getAllFriends: [{ userId: "777", displayName: "Bạn C", isValid: 1, phoneNumber: "84909000111" }],
        findUser: new Error("không được gọi"),
    });
    await dir.friends.get(api, "a");
    const res = await dir.resolve(api, "a", "0909000111");
    assert.equal(res.kind, "found");
    assert.equal(res.uid, "777");
    assert.ok(["friends", "table"].includes(res.source));
    assert.equal(findCount(api), 0);
    assert.equal(dir.budget("a").used, 0);
});

test("danh bạ: nguồn tra thêm bằng use() chạy trước findUser", async () => {
    const dir = freshDir();
    dir.use({
        name: "crm",
        lookup: ({ phone }) =>
            phone === "84901234567" ? { kind: "found", uid: "55555", name: "CRM", avatar: "" } : null,
    });
    assert.deepEqual(
        dir.sources.map((s) => s.name),
        ["table", "friends", "crm", "zalo"],
    );
    const api = findApi();
    assert.equal((await dir.resolve(api, "a", "0901234567")).source, "crm");
    assert.equal(findCount(api), 0);
});

test("danh bạ: hai lần tra cùng số cùng lúc chỉ gọi findUser một lần", async () => {
    const dir = freshDir();
    let release;
    const gate = new Promise((r) => (release = r));
    const api = findApi({ findUser: async () => (await gate, { uid: 1234567 }) });
    const both = Promise.all([dir.resolve(api, "a", "0901234567"), dir.resolve(api, "a", "84901234567")]);
    release();
    const [x, y] = await both;
    assert.equal(x.uid, "1234567");
    assert.equal(y.uid, "1234567");
    assert.equal(findCount(api), 1);
});

test("lượt tìm số: chia theo mục đích, tổng không quá mỗi ngày, sang 0h giờ Việt Nam thì tính lại", () => {
    const config = directoryConfig({
        ZALO_SEARCH_PER_DAY: "4",
        ZALO_SEARCH_INTERACTIVE_PER_DAY: "2",
        ZALO_SEARCH_INTERACTIVE_GAP_MS: "0",
        ZALO_SEARCH_OUTREACH_PER_DAY: "3",
    });
    const b = new SearchBudget(config);
    const t0 = Date.UTC(2026, 11, 1, 3, 0); // 10h sáng giờ Việt Nam
    assert.ok(b.reserve("interactive", t0).ok);
    assert.ok(b.reserve("interactive", t0).ok);
    const out = b.reserve("interactive", t0);
    assert.equal(out.reason, "exhausted");
    assert.equal(out.retryAt, Date.UTC(2026, 11, 1, 17, 0)); // 0h ngày 2/12 giờ Việt Nam
    assert.ok(b.reserve("outreach", t0).ok);
    assert.ok(b.reserve("outreach", t0).ok);
    assert.equal(b.reserve("outreach", t0).reason, "exhausted"); // tổng 4
    assert.equal(b.snapshot(t0).remaining, 0);
    assert.ok(b.reserve("interactive", Date.UTC(2026, 11, 1, 17, 0)).ok);
    // Mục đích lạ tính như interactive.
    assert.equal(b.purposeOf("abc"), "interactive");
});

test("lượt tìm số: giãn cách ngắn thì chờ, xa hơn waitMs thì trả gap; tạm dừng khi Zalo giới hạn", () => {
    const b = new SearchBudget(directoryConfig({}));
    const t0 = 1_000_000_000;
    assert.deepEqual(b.reserve("interactive", t0), { ok: true, at: t0 });
    assert.deepEqual(b.reserve("interactive", t0), { ok: true, at: t0 + 3000 }); // chờ 3 giây
    assert.deepEqual(b.reserve("interactive", t0), { ok: false, reason: "gap", retryAt: t0 + 6000 }); // 6 > 5 giây
    const until = b.pause(t0, 221);
    assert.equal(until, t0 + 3600_000);
    assert.equal(b.reserve("outreach", t0 + 1000).reason, "paused");
    assert.equal(b.snapshot(t0 + 1000).paused_until, until);
    assert.ok(b.reserve("outreach", until).ok);
});

test("danh bạ: chờ giãn cách bằng sleep rồi mới gọi findUser", async () => {
    const waits = [];
    let now = 5_000_000;
    const dir = freshDir({}, { now: () => now, sleep: async (ms) => waits.push(ms) });
    const api = findApi();
    await dir.resolve(api, "a", "0901000001");
    await dir.resolve(api, "a", "0901000002");
    assert.deepEqual(waits, [3000]);
    const third = await dir.resolve(api, "a", "0901000003");
    assert.equal(third.kind, "limited");
    assert.equal(third.reason, "gap");
    assert.equal(findCount(api), 2);
});

test("danh bạ: lưu xuống file rồi đọc lại giữ bảng và lượt; mục hết hạn bị bỏ", async () => {
    let now = 10_000_000;
    const dir = freshDir({ ZALO_DIRECTORY_NOT_FOUND_TTL_MS: "1000" }, { now: () => now });
    await dir.resolve(findApi(), "a", "0901000001");
    await dir.resolve(findApi({ findUser: {} }), "a", "0901000002");
    const data = JSON.parse(JSON.stringify(dir.toJSON()));
    now += 2000;
    const back = freshDir({ ZALO_DIRECTORY_NOT_FOUND_TTL_MS: "1000" }, { now: () => now });
    back.restore(data);
    assert.equal((await back.resolve(findApi({ findUser: new Error("x") }), "a", "0901000001")).source, "table");
    assert.equal(back.budget("a").used, 2);
    const api = findApi({ findUser: {} });
    await back.resolve(api, "a", "0901000002"); // "không có Zalo" đã quá hạn: tra lại
    assert.equal(findCount(api), 1);
    back.forget("a");
    assert.equal(back.budget("a").used, 0);
});

test("danh sách bạn bè: nhiều yêu cầu cùng lúc một lần getAllFriends; sự kiện kết bạn cập nhật", async () => {
    const dir = freshDir();
    let release;
    const gate = new Promise((r) => (release = r));
    const api = fakeApi({
        getAllFriends: async () => (
            await gate,
            [
                { userId: "1", displayName: "An", isValid: 1 },
                { userId: "2", displayName: "Bình", isValid: 1 },
            ]
        ),
    });
    const t0 = 2_000_000;
    const all = Promise.all([dir.friends.get(api, "a", {}, t0), dir.friends.get(api, "a", {}, t0)]);
    release();
    const [x, y] = await all;
    assert.equal(x.body.friends.length, 2);
    assert.equal(y.body.friends.length, 2);
    assert.equal(api.calls.length, 1);
    // Huỷ kết bạn: bỏ khỏi danh sách đang giữ, không gọi lại Zalo.
    dir.status.put("a", "2", { status: "friend", uid: "2" });
    dir.onFriendEvent("a", { type: FriendEventType.REMOVE, threadId: "2" }, "me");
    assert.equal(dir.status.get("a", "2"), null);
    assert.deepEqual(
        (await dir.friends.get(api, "a", {}, t0 + 1000)).body.friends.map((f) => f.uid),
        ["1"],
    );
    assert.equal(api.calls.length, 1);
    // Bạn mới: lần mở sau (quá 1 phút) tải lại.
    dir.onFriendEvent("a", { type: FriendEventType.ADD, threadId: "3", data: "3" }, "me");
    await dir.friends.get(api, "a", {}, t0 + 61_000);
    assert.equal(api.calls.length, 2);
});

test("friendEventUid: lấy phía còn lại của lời mời; ADD/REMOVE theo threadId", () => {
    const me = "100";
    assert.equal(friendEventUid({ type: FriendEventType.REQUEST, data: { fromUid: "100", toUid: "7" } }, me), "7");
    assert.equal(friendEventUid({ type: FriendEventType.REQUEST, data: { fromUid: "7", toUid: "100" } }, me), "7");
    assert.equal(friendEventUid({ type: FriendEventType.ADD, threadId: "8", data: "8" }, me), "8");
    assert.equal(friendEventUid({ type: FriendEventType.SEEN_FRIEND_REQUEST, data: [] }, me), null);
});

test("isLimitError và resolveReply: mã cấu hình, chữ trong thông báo; mã HTTP và thân trả cho gateway", () => {
    assert.ok(isLimitError(new ZaloApiError("Thao tác quá nhiều", 1), new Set()));
    assert.ok(isLimitError(new ZaloApiError("x", 1000), new Set(["1000"])));
    assert.ok(!isLimitError(new ZaloApiError("x", 1000), new Set()));
    assert.ok(!isLimitError(new Error("too many"), new Set()));
    assert.deepEqual(resolveReply({ kind: "found", uid: "1", name: "A", avatar: "", source: "table" }), {
        status: 200,
        body: { thread_id: "1", name: "A", avatar: "", source: "table" },
    });
    const nf = resolveReply({ kind: "not_found" });
    assert.equal(nf.status, 404);
    assert.ok(nf.body.error.startsWith("Không tìm thấy")); // omi-api so tiền tố này
    assert.equal(nf.body.code, "no_zalo");
    assert.deepEqual(resolveReply({ kind: "limited", reason: "exhausted", retryAt: 5 }).body, {
        code: "budget_exhausted",
        reason: "exhausted",
        retry_after: 5,
        error: "Hết lượt tìm số Zalo hôm nay của tài khoản này.",
    });
    assert.equal(resolveReply({ kind: "limited", reason: "paused", retryAt: 5 }).status, 429);
    assert.deepEqual(resolveReply({ kind: "error", code: null, error: "x" }), {
        status: 502,
        body: { code: null, error: "x" },
    });
});

test("danh thiếp theo số đi qua danh bạ: giới hạn thì 429, không gọi findUser", async () => {
    const api = fakeApi({ sendCard: { msgId: 9 }, findUser: new Error("không được gọi") });
    const limited = await sendContactCard(
        api,
        { thread_id: "111222333", phone: "0901234567" },
        normalizePhone,
        async () => ({ kind: "limited", reason: "paused", retryAt: 1 }),
    );
    assert.equal(limited.status, 429);
    assert.equal(limited.body.code, "search_limited");
    const ok = await sendContactCard(
        api,
        { thread_id: "111222333", phone: "0901234567" },
        normalizePhone,
        async () => ({ kind: "found", uid: "888999", name: "BS Lan" }),
    );
    assert.equal(ok.status, 200);
    assert.equal(ok.body.uid, "888999");
    assert.equal(findCount(api), 0);
});

test("forwardedLabel: tin chuyển tiếp (reference.type 3, trace shop1 02/12) có dòng nhãn", () => {
    const forwarded = {
        data: {
            content: "[omi long L1] ...",
            reference: { type: 3, data: '{"logSrcType":1,"fwLvl":1,"id":"c2d8a94471c8a32c4c1129048ce0084d"}' },
        },
    };
    assert.equal(forwardedLabel(forwarded), "🔁 Tin được chuyển tiếp");
    assert.equal(forwardedLabel({ data: { content: "x" } }), "");
    assert.equal(forwardedLabel({ data: { reference: { type: 1 } } }), "");
});

test("summarizeSync: chỉ số liệu, không nội dung hay id", () => {
    const result = {
        conversations: [
            {
                threadId: "111",
                type: 0,
                messages: [
                    { msgType: 1, ts: 1000, uidFrom: "111", content: "bí mật", meta: { attachs: [], mentions: [] } },
                    {
                        msgType: 2,
                        ts: 3000,
                        uidFrom: null,
                        content: '{"title":"bí mật 2","href":"https://cdn/x.jpg"}',
                        meta: {
                            // Phần tử rỗng (giao thức trả cả cho tin chữ) không phải tệp.
                            attachs: [
                                { type: "photo", href: "https://cdn/secret.jpg", title: "Ảnh riêng" },
                                { params: "{}" },
                                {},
                            ],
                            mentions: [],
                            quote: {},
                        },
                    },
                ],
            },
            { threadId: "222", type: 1, messages: [] },
            { threadId: null, type: 0, messages: [{ msgType: 1, ts: 2000, uidFrom: "9", content: "x" }] },
        ],
        errors: [{ partition: "oneone/abc", code: 7 }],
    };
    const s = summarizeSync(result, { from: 0, startedAt: 10, finishedAt: 60 });
    assert.deepEqual(s.conversations, { total: 3, user: 1, group: 1, unresolved: 1, empty: 1 });
    assert.equal(s.messages.total, 3);
    assert.deepEqual(s.messages.by_msg_type, { 1: 2, 2: 1 });
    assert.equal(s.messages.with_attachments, 1);
    assert.equal(s.messages.attachments, 2);
    assert.equal(s.messages.quotes, 1);
    assert.equal(s.messages.unknown_sender, 1);
    assert.equal(s.messages.max_per_conversation, 2);
    assert.equal(s.messages.oldest, new Date(1000).toISOString());
    assert.equal(s.messages.newest, new Date(3000).toISOString());
    assert.deepEqual(s.errors, [7]);
    assert.equal(s.ms, 50);
    assert.deepEqual(s.by_type[2], {
        count: 1,
        real_attachments: 2,
        attach_types: ["photo"],
        attach_actions: [],
        attach_fields: ["href", "params", "title", "type"],
        content: { json: 1 },
        json_keys: ["href", "title"],
        quotes: 1,
    });
    assert.deepEqual(s.by_type[1].content, { text: 2 });
    assert.equal(s.by_type[1].real_attachments, 0);
    const text = JSON.stringify(s);
    assert.ok(!text.includes("bí mật") && !text.includes("111") && !text.includes("abc"));
    assert.ok(!text.includes("secret.jpg") && !text.includes("Ảnh riêng") && !text.includes("cdn/x.jpg"));
});

test("accountRoutes history-probe: chạy trên phiên của bot, một lần mỗi lúc, chỉ khi đang chạy", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "zalo-probe-"));
    let finish;
    const fakeApi = {
        syncMessages: (opts) => {
            opts.onProgress?.({ type: "device_status", status: 1 });
            return new Promise(
                (resolve) =>
                    (finish = () =>
                        resolve({
                            conversations: [{ threadId: "1", type: 0, messages: [{ msgType: 1, ts: 5 }] }],
                            errors: [],
                        })),
            );
        },
    };
    let running = false;
    const manager = { list: () => [], api: () => (running ? fakeApi : null) };
    const handle = accountRoutes(manager, { accountsDir: dir });
    const call = async (method, url) => {
        const res = {
            status: 0,
            body: "",
            writeHead(s) {
                this.status = s;
            },
            end(b = "") {
                this.body = b;
            },
        };
        await handle({ method, url }, res, (r, s, b) => r.writeHead(s) || r.end(b));
        return res;
    };
    assert.equal((await call("POST", "/accounts/shop/history-probe?days=7")).status, 409);
    running = true;
    const started = await call("POST", "/accounts/shop/history-probe?days=7");
    assert.equal(started.status, 202);
    assert.equal(JSON.parse(started.body).status, "waiting_phone");
    assert.equal((await call("POST", "/accounts/shop/history-probe")).status, 409); // đang chạy
    finish();
    await new Promise((r) => setTimeout(r, 10));
    const done = JSON.parse((await call("GET", "/accounts/shop/history-probe")).body);
    assert.equal(done.status, "done");
    assert.equal(done.result.messages.total, 1);
    fs.rmSync(dir, { recursive: true, force: true });
});

// --- Nhập lịch sử (historyimport.mjs) ---

const attach = (a) => ({ attachs: [a], mentions: [] });
const synced = (msgType, extra = {}) => ({
    msgId: "9001",
    cliMsgId: "77",
    uidFrom: "222",
    ts: 1000,
    msgType,
    content: "",
    ...extra,
});

test("convertContent: mỗi msgType đo được thành kind + chữ + tệp theo hợp đồng /v1/history", () => {
    const cdn = "https://f21-zpc.zdn.vn/jpg/123/abc.jpg";
    const cases = [
        ["0 chữ", synced(0, { content: "Chào shop" }), { kind: "text", text: "Chào shop", files: [] }],
        [
            "0 chữ định dạng (rtf, chữ ở title)",
            synced(0, { meta: attach({ action: "rtf", title: "Đậm", params: '{"styles":[]}' }) }),
            { kind: "text", text: "Đậm", files: [] },
        ],
        [
            "0 content JSON",
            synced(0, { content: '{"title":"Tiêu đề","x":1}' }),
            { kind: "text", text: "Tiêu đề", files: [] },
        ],
        [
            "4 ảnh",
            synced(4, { meta: attach({ href: cdn, thumb: cdn }) }),
            { kind: "photo", text: "", files: [{ url: cdn, name: "abc.jpg", mime: "" }] },
        ],
        [
            "4 ảnh có chú thích",
            synced(4, { meta: attach({ href: cdn, title: "Bé mèo" }) }),
            { kind: "photo", text: "Bé mèo", files: [{ url: cdn, name: "abc.jpg", mime: "" }] },
        ],
        ["4 ảnh không link", synced(4, { meta: attach({ thumb: "x" }) }), { kind: "photo", text: "🖼️ Ảnh", files: [] }],
        [
            "12 cuộc gọi",
            synced(12, { meta: attach({ action: "recommened.calltime", params: '{"duration":65,"calltype":0}' }) }),
            { kind: "call", text: "📞 Cuộc gọi thoại · 1:05", files: [] },
        ],
        [
            "12 gọi nhỡ",
            synced(12, { meta: attach({ action: "recommened.misscall", params: '{"calltype":1}' }) }),
            { kind: "call", text: "📞 Cuộc gọi video nhỡ", files: [] },
        ],
        [
            "12 link",
            synced(12, { meta: attach({ action: "recommened.link", title: "Trang A", href: "https://a.vn" }) }),
            { kind: "link", text: "🔗 Trang A\nhttps://a.vn", files: [] },
        ],
        [
            "12 danh thiếp",
            synced(12, { meta: attach({ action: "recommened.user", title: "Bác sĩ B" }) }),
            { kind: "contact", text: "👤 Danh thiếp: Bác sĩ B", files: [] },
        ],
        [
            "22 xem trước link",
            synced(22, {
                meta: attach({
                    action: "recommened.link",
                    title: "Xem https://b.vn",
                    href: "https://b.vn",
                    description: "Trang B",
                }),
            }),
            { kind: "link", text: "Xem https://b.vn\n🔗 Trang B\nhttps://b.vn", files: [] },
        ],
        [
            "10 sticker",
            synced(10, { meta: attach({ catId: 1, id: 2 }) }),
            { kind: "sticker", text: "🧩 Sticker", files: [] },
        ],
        [
            "24 thẻ ngân hàng",
            synced(24, { meta: attach({ action: "zinstant.bankcard" }) }),
            { kind: "other", text: "💳 Thẻ ngân hàng", files: [] },
        ],
        ["36 chữ", synced(36, { content: "abc" }), { kind: "other", text: "abc", files: [] }],
        ["36 rỗng", synced(36), { kind: "other", text: "[Tin chưa hỗ trợ]", files: [] }],
        ["36 JSON lạ", synced(36, { content: '{"a":1}' }), { kind: "other", text: "[Tin chưa hỗ trợ]", files: [] }],
        [
            "19 file",
            synced(19, { meta: attach({ title: "Hoá đơn.pdf", href: "https://f.zdn.vn/x/abc" }) }),
            {
                kind: "file",
                text: "",
                files: [{ url: "https://f.zdn.vn/x/abc", name: "Hoá đơn.pdf", mime: "application/pdf" }],
            },
        ],
        [
            "3 video",
            synced(3, {
                meta: attach({ href: "https://v.zdn.vn/v.mp4", thumb: "https://t", params: '{"duration":5000}' }),
            }),
            {
                kind: "file",
                text: "🎬 Video · 0:05",
                files: [{ url: "https://v.zdn.vn/v.mp4", name: "v.mp4", mime: "video/mp4" }],
            },
        ],
        [
            "3 tin thoại",
            synced(3, { meta: attach({ href: "https://a.zdn.vn/voice.aac" }) }),
            {
                kind: "file",
                text: "",
                files: [{ url: "https://a.zdn.vn/voice.aac", name: "voice.aac", mime: "audio/aac" }],
            },
        ],
        [
            "20 bình chọn / nhắc hẹn",
            synced(20, { content: '{"title":"Đi khám?","x":[1]}' }),
            { kind: "other", text: "Đi khám?", files: [] },
        ],
        ["20 rỗng", synced(20), { kind: "other", text: "📊 Bình chọn / nhắc hẹn", files: [] }],
        [
            "23 GIF",
            synced(23, { meta: attach({ action: "recommend.gif", href: "https://g.zdn.vn/a.gif" }) }),
            { kind: "photo", text: "", files: [{ url: "https://g.zdn.vn/a.gif", name: "a.gif", mime: "" }] },
        ],
    ];
    for (const [label, message, expected] of cases) assert.deepEqual(convertContent(message), expected, label);
    assert.deepEqual(convertContent(synced(15, { content: '{"title":"l.a.header"}' })), { skip: "system" });
    // Không bao giờ trả nguyên JSON.
    assert.equal(jsonText('{"msg":"Xin chào","k":{"a":1}}'), "Xin chào");
    assert.equal(jsonText("không phải json"), "");
});

test("historyMessageId: msgId, hoặc cli:<cliMsgId> khi msgId là 0/rỗng", () => {
    assert.equal(historyMessageId({ msgId: "123", cliMsgId: "9" }), "123");
    assert.equal(historyMessageId({ msgId: "0", cliMsgId: "9" }), "cli:9");
    assert.equal(historyMessageId({ msgId: "", cliMsgId: "9" }), "cli:9");
    assert.equal(historyMessageId({ msgId: "0", cliMsgId: "0" }), "");
});

test("convertThread: cũ trước, from_me theo uid của tài khoản, tên người gửi, trích dẫn, tin bỏ qua", () => {
    const conversation = {
        threadId: "222",
        type: 0,
        messages: [
            synced(0, {
                msgId: "3",
                cliMsgId: "c3",
                uidFrom: "111",
                ts: 300,
                content: "Dạ có ạ",
                meta: {
                    attachs: [],
                    mentions: [],
                    quote: { msg: "", globalMsgId: "2", cliMsgId: "c2", ownerId: "222", fromD: "", attach: "x" },
                },
            }),
            synced(4, {
                msgId: "2",
                cliMsgId: "c2",
                uidFrom: "222",
                ts: 200,
                meta: attach({ href: "https://p.zdn.vn/a.jpg" }),
            }),
            synced(0, {
                msgId: "0",
                cliMsgId: "c1",
                uidFrom: "222",
                ts: 100,
                content: "Shop ơi",
                meta: { attachs: [], mentions: [], reference: { type: 3, data: "" } },
            }),
            synced(15, { msgId: "4", ts: 400 }),
            synced(0, { msgId: "0", cliMsgId: "0", ts: 500, content: "không id" }),
            synced(0, { msgId: "6", ts: 600, content: "" }),
        ],
    };
    const { messages, skipped } = convertThread(conversation, {
        ownId: "111",
        nameOf: (uid) => ({ 222: "Khách A" })[uid],
    });
    assert.deepEqual(skipped, { system: 1, no_id: 1, empty: 1 });
    assert.deepEqual(
        messages.map((m) => [m.id, m.ts, m.from_me, m.sender_id, m.sender_name, m.kind]),
        [
            ["cli:c1", 100, false, "222", "Khách A", "text"],
            ["2", 200, false, "222", "Khách A", "photo"],
            ["3", 300, true, "111", "Chủ tài khoản", "text"],
        ],
    );
    assert.equal(messages[0].text, "🔁 Tin được chuyển tiếp\nShop ơi");
    assert.equal(messages[0].quote, undefined);
    // Zalo không gửi chữ của tin ảnh được trích: lấy tóm tắt của tin gốc trong cùng hội thoại.
    assert.deepEqual(messages[2].quote, { text: "🖼️ Ảnh", sender_name: "Khách A" });
});

test("selectThreads: scope user chỉ 1-1; all thêm nhóm; bỏ hội thoại không rõ id và rỗng", () => {
    const m = [synced(0, { content: "x" })];
    const conversations = [
        { threadId: "1", type: 0, messages: m },
        { threadId: "2", type: 1, messages: m },
        { threadId: null, type: 0, messages: m },
        { threadId: "3", type: 0, messages: [] },
    ];
    const user = selectThreads(conversations, "user");
    assert.deepEqual(
        user.threads.map((t) => t.threadId),
        ["1"],
    );
    assert.deepEqual(user.skipped, { unresolved: 1, group: 1, empty: 1 });
    const all = selectThreads(conversations, "all");
    assert.deepEqual(
        all.threads.map((t) => t.threadId),
        ["1", "2"],
    );
    assert.deepEqual(all.skipped, { unresolved: 1, group: 0, empty: 1 });
    assert.deepEqual(chunk([1, 2, 3, 4, 5], 2), [[1, 2], [3, 4], [5]]);
});

test("resolveProfiles: getUserInfo / getGroupInfo theo lô 50, lỗi thì bỏ qua", async () => {
    const calls = [];
    const api = {
        getUserInfo: async (ids) => {
            calls.push(ids.length);
            if (calls.length === 2) throw new Error("zalo");
            return {
                changed_profiles: Object.fromEntries(
                    ids.map((id) => [`${id}_0`, { displayName: `N${id}`, avatar: `https://a/${id}` }]),
                ),
            };
        },
        getGroupInfo: async (ids) => ({ gridInfoMap: { [ids[0]]: { name: "Nhóm", fullAvt: "https://g" } } }),
    };
    const ids = Array.from({ length: 60 }, (_, i) => String(1000 + i));
    const profiles = await resolveProfiles(api, ids, ["g1"]);
    assert.deepEqual(calls, [50, 10]);
    assert.deepEqual(profiles.get("u:1000"), { name: "N1000", avatar: "https://a/1000" });
    assert.equal(profiles.get("u:1055"), undefined);
    assert.deepEqual(profiles.get("g:g1"), { name: "Nhóm", avatar: "https://g" });
});

test("groupAvatarParts: nhóm chưa có ảnh lấy tối đa 4 ảnh thành viên, bỏ chính mình, ưu tiên còn hoạt động", () => {
    const mem = (id, avatar, accountStatus = 0) => ({ id, avatar, avatar_25: `${avatar}/25`, accountStatus });
    const currentMems = [
        mem("111", "https://own"),
        mem("1", "https://a1"),
        mem("2", ""),
        mem("3", "http://insecure"),
        mem("4", "https://a4", 1),
        mem("5", "https://a5"),
        mem("6", "https://a1"),
        mem("7", "https://a7"),
        mem("8", "https://a8"),
    ];
    assert.deepEqual(groupAvatarParts({ currentMems }, "111"), [
        "https://a1",
        "https://a5",
        "https://a7",
        "https://a8",
    ]);
    assert.deepEqual(groupAvatarParts({ currentMems: currentMems.slice(0, 5) }, "111"), ["https://a1", "https://a4"]);
    assert.deepEqual(groupAvatarParts({ currentMems: currentMems.slice(0, 2) }), ["https://own", "https://a1"]);
    assert.deepEqual(groupAvatarParts({ avt: "https://g", currentMems }), []);
    assert.deepEqual(groupAvatarParts({ fullAvt: "https://g", currentMems }), []);
    assert.deepEqual(groupAvatarParts({}), []);
    assert.deepEqual(groupAvatarParts(undefined), []);
});

test("forwardMessage: nhóm chưa có ảnh gửi thread_avatar_parts, nhóm có ảnh thì không, cache như cũ", async () => {
    const posted = [];
    const realFetch = globalThis.fetch;
    globalThis.fetch = async (url, init) => {
        if (String(url).endsWith("/v1/inbound")) posted.push(JSON.parse(init.body));
        return { ok: true };
    };
    let groupCalls = 0;
    const api = {
        getOwnId: () => "111",
        getGroupInfo: async (id) => {
            groupCalls++;
            const currentMems = [
                { id: "111", avatar: "https://own" },
                { id: "5", avatar: "https://m5" },
                { id: "6", avatar: "https://m6" },
            ];
            return {
                gridInfoMap: { [id]: { name: `Nhóm ${id}`, avt: id === "gPic" ? "https://pic" : "", currentMems } },
            };
        },
        getUserInfo: async () => ({ changed_profiles: { 5: { displayName: "An", avatar: "https://m5" } } }),
    };
    const message = (threadId, msgId) => ({
        type: ThreadType.Group,
        threadId,
        isSelf: false,
        data: { msgId, uidFrom: "5", dName: "An", msgType: "webchat", content: "xin chào" },
    });
    try {
        await forwardMessage("avatar-parts-test", api, message("gNoPic", "901"));
        await forwardMessage("avatar-parts-test", api, message("gNoPic", "902"));
        await forwardMessage("avatar-parts-test", api, message("gPic", "903"));
    } finally {
        globalThis.fetch = realFetch;
    }
    assert.equal(posted.length, 3);
    assert.equal(posted[0].thread_avatar, "");
    assert.deepEqual(posted[0].thread_avatar_parts, ["https://m5", "https://m6"]);
    assert.equal(posted[0].sender_avatar, "https://m5");
    assert.deepEqual(posted[1].thread_avatar_parts, ["https://m5", "https://m6"]);
    assert.equal(groupCalls, 2, "tin thứ hai dùng cache hồ sơ nhóm");
    assert.equal(posted[2].thread_avatar, "https://pic");
    assert.equal("thread_avatar_parts" in posted[2], false);
    forgetAccount(
        "avatar-parts-test",
        path.join(os.tmpdir(), "parts-recent.json"),
        path.join(os.tmpdir(), "parts-q.json"),
    );
});

test("forwardMessage: tin chủ tài khoản tự gửi kèm tên, ảnh người nhận (1-1) hay của nhóm, không lấy tên chủ tài khoản", async () => {
    const posted = [];
    const realFetch = globalThis.fetch;
    globalThis.fetch = async (url, init) => {
        if (String(url).endsWith("/v1/event")) posted.push(JSON.parse(init.body));
        return { ok: true };
    };
    const api = {
        getOwnId: () => "111",
        getUserInfo: async (id) => ({
            changed_profiles: { [id]: { displayName: `Khách ${id}`, avatar: `https://av/${id}` } },
        }),
        getGroupInfo: async (id) => ({
            gridInfoMap: { [id]: { name: `Nhóm ${id}`, avt: "https://g", currentMems: [] } },
        }),
    };
    const own = (type, threadId, msgId) => ({
        type,
        threadId,
        isSelf: true,
        data: { msgId, uidFrom: "0", dName: "Chủ tài khoản thật", msgType: "webchat", content: "chào bạn" },
    });
    try {
        await forwardMessage("owner-thread-test", api, own(ThreadType.User, "777", "991"));
        await forwardMessage("owner-thread-test", api, own(ThreadType.Group, "g7", "992"));
    } finally {
        globalThis.fetch = realFetch;
    }
    assert.equal(posted.length, 2);
    assert.equal(posted[0].kind, "owner_message");
    assert.equal(posted[0].thread_name, "Khách 777");
    assert.equal(posted[0].thread_avatar, "https://av/777");
    assert.equal(posted[0].is_group, false);
    assert.equal(posted[1].thread_name, "Nhóm g7");
    assert.equal(posted[1].thread_avatar, "https://g");
    assert.equal(posted[1].is_group, true);
    forgetAccount("owner-thread-test", path.join(os.tmpdir(), "own-recent.json"), path.join(os.tmpdir(), "own-q.json"));
});

test("postHistory: Bearer token, thử lại mạng lỗi / 5xx, không thử lại 4xx, 404 là gateway cũ", async () => {
    const replies = (list) => {
        const seen = [];
        const fetchImpl = async (url, init) => {
            seen.push({ url, init });
            const next = list.shift();
            if (next instanceof Error) throw next;
            return new Response(JSON.stringify(next.body), { status: next.status });
        };
        return { seen, fetchImpl };
    };
    const opts = { url: "http://gw", token: "t0k", delays: [1, 1], sleep: async () => {} };
    let r = replies([
        new Error("ECONNRESET"),
        { status: 503, body: {} },
        { status: 200, body: { imported: 2, skipped: 1 } },
    ]);
    assert.deepEqual(await postHistory({ a: 1 }, { ...opts, fetchImpl: r.fetchImpl }), { imported: 2, skipped: 1 });
    assert.equal(r.seen.length, 3);
    assert.equal(r.seen[0].url, "http://gw/v1/history");
    assert.equal(r.seen[0].init.headers.authorization, "Bearer t0k");
    assert.deepEqual(JSON.parse(r.seen[0].init.body), { a: 1 });
    r = replies([{ status: 400, body: { error: "thread_id thiếu" } }]);
    await assert.rejects(
        postHistory({}, { ...opts, fetchImpl: r.fetchImpl }),
        (e) => e.status === 400 && !e.fatal && /thread_id thiếu/.test(e.message),
    );
    assert.equal(r.seen.length, 1);
    r = replies([{ status: 404, body: {} }]);
    await assert.rejects(
        postHistory({}, { ...opts, fetchImpl: r.fetchImpl }),
        (e) => e.fatal && e.message === GATEWAY_TOO_OLD,
    );
    r = replies([
        { status: 500, body: {} },
        { status: 500, body: {} },
        { status: 500, body: {} },
    ]);
    await assert.rejects(postHistory({}, { ...opts, fetchImpl: r.fetchImpl }), (e) => e.status === 500);
    assert.equal(r.seen.length, 3);
});

const fakeSyncApi = (conversations, extra = {}) => ({
    getOwnId: () => "111",
    syncMessages: async (opts) => {
        opts.onProgress?.({ type: "device_status", status: 1 });
        opts.onProgress?.({ type: "messages", conversations: 1, totalConversations: 1, messages: 1 });
        return { conversations, errors: [{ partition: "p", code: 5 }] };
    },
    getUserInfo: async (ids) => ({
        changed_profiles: Object.fromEntries(
            ids.map((id) => [id, { displayName: `Khách ${id}`, avatar: `https://av/${id}` }]),
        ),
    }),
    getGroupInfo: async () => ({ gridInfoMap: {} }),
    ...extra,
});

test("resolveProfiles / HistoryImport: nhóm chưa có ảnh gửi thread.avatar_parts", async () => {
    const currentMems = [
        { id: "111", avatar: "https://own" },
        { id: "444", avatar: "https://m444" },
    ];
    const api = fakeSyncApi(
        [{ threadId: "g7", type: 1, messages: [synced(0, { msgId: "8", uidFrom: "444", content: "b" })] }],
        {
            getGroupInfo: async () => ({
                gridInfoMap: {
                    g7: { name: "Nhóm 7", avt: "", currentMems },
                    g8: { name: "Nhóm 8", fullAvt: "https://g8", currentMems },
                },
            }),
        },
    );
    const profiles = await resolveProfiles(api, [], ["g7", "g8"], "111");
    assert.deepEqual(profiles.get("g:g7"), { name: "Nhóm 7", avatar: "", parts: ["https://m444"] });
    assert.deepEqual(profiles.get("g:g8"), { name: "Nhóm 8", avatar: "https://g8" });
    const posts = [];
    const run = new HistoryImport();
    await run.start(
        api,
        { account: "shop", scope: "all" },
        { post: async (body) => (posts.push(body), { imported: 1, skipped: 0 }) },
    );
    assert.equal(run.status, "done");
    assert.deepEqual(posts[0].thread, {
        thread_id: "g7",
        is_group: true,
        name: "Nhóm 7",
        avatar: "",
        avatar_parts: ["https://m444"],
    });
});

test("HistoryImport: chia hội thoại dài thành lô 300 tin cũ trước, payload đúng hợp đồng, tổng kết không có nội dung", async () => {
    const long = Array.from({ length: 650 }, (_, i) =>
        synced(0, {
            msgId: String(10_000 + i),
            uidFrom: i % 2 ? "111" : "222",
            ts: 2_000_000 - i,
            content: `bí mật ${i}`,
        }),
    );
    const conversations = [
        { threadId: "222", type: 0, messages: long },
        {
            threadId: "333",
            type: 0,
            messages: [synced(15), synced(0, { msgId: "5", uidFrom: "333", content: "bí mật" })],
        },
        { threadId: "g9", type: 1, messages: [synced(0, { content: "nhóm" })] },
    ];
    const posts = [];
    const run = new HistoryImport();
    await run.start(
        fakeSyncApi(conversations),
        { account: "vetgo-test.thanh", days: 3, scope: "user" },
        {
            post: async (body) => {
                posts.push(body);
                return { imported: body.messages.length - 1, skipped: 1 };
            },
        },
    );
    assert.equal(run.status, "done");
    assert.deepEqual(
        posts.map((p) => [p.thread.thread_id, p.messages.length]),
        [
            ["222", 300],
            ["222", 300],
            ["222", 50],
            ["333", 1],
        ],
    );
    const first = posts[0];
    assert.equal(first.channel, "zalo");
    assert.equal(first.account, "vetgo-test.thanh");
    assert.deepEqual(first.thread, { thread_id: "222", is_group: false, name: "Khách 222", avatar: "https://av/222" });
    const all = posts.filter((p) => p.thread.thread_id === "222").flatMap((p) => p.messages);
    assert.ok(
        all.every((m, i) => i === 0 || all[i - 1].ts <= m.ts),
        "cũ trước, qua các lô",
    );
    assert.equal(all[0].id, "10649");
    assert.deepEqual(all[0], {
        id: "10649",
        ts: 2_000_000 - 649,
        from_me: true,
        sender_id: "111",
        sender_name: "Chủ tài khoản",
        kind: "text",
        text: "bí mật 649",
        files: [],
    });
    assert.equal(all[1].from_me, false);
    const s = run.summary;
    assert.equal(s.days, 3);
    assert.equal(s.threads_total, 2);
    assert.equal(s.threads_sent, 2);
    assert.equal(s.messages_sent, 651);
    assert.equal(s.imported, 647);
    assert.equal(s.skipped, 4);
    assert.deepEqual(s.threads_skipped, { unresolved: 0, group: 1, empty: 0 });
    assert.deepEqual(s.skipped_by_kind, { system: 1 });
    assert.deepEqual(s.sync_errors, [5]);
    assert.deepEqual(run.progress, { type: "sending", threads_done: 2, threads_total: 2, messages_sent: 651 });
    assert.ok(!JSON.stringify(run.toJSON()).includes("bí mật"));
});

test("HistoryImport: lưu kết quả lần cuối vào file, nạp lại sau khi khởi động lại", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "zalo-hist-"));
    const file = path.join(dir, "history-import.json");
    let confirmTimeout = 0;
    const api = fakeSyncApi([{ threadId: "222", type: 0, messages: [synced(0, { content: "bí mật" })] }]);
    const sync = api.syncMessages;
    api.syncMessages = (opts) => {
        confirmTimeout = opts.confirmTimeout;
        return sync(opts);
    };
    const run = new HistoryImport({ file });
    assert.equal(run.toJSON().status, "idle");
    await run.start(
        api,
        { account: "a", days: 7 },
        { post: async (b) => ({ imported: b.messages.length, skipped: 0 }) },
    );
    assert.equal(confirmTimeout, HISTORY_CONFIRM_TIMEOUT_MS);
    const done = run.toJSON();
    assert.equal(done.status, "done");
    assert.ok(done.started_at && done.finished_at >= done.started_at);
    assert.equal(done.confirm_timeout_ms, HISTORY_CONFIRM_TIMEOUT_MS);
    assert.ok(!fs.readFileSync(file, "utf-8").includes("bí mật"), "file không có nội dung tin");

    const again = new HistoryImport({ file }).toJSON();
    assert.equal(again.status, "done");
    assert.equal(again.summary.imported, 1);
    assert.equal(again.finished_at, done.finished_at);
    assert.equal(again.progress, null);

    const failing = new HistoryImport({ file });
    await failing.start(
        { syncMessages: async () => Promise.reject(new Error("The phone did not come back online in time")) },
        { account: "a" },
    );
    const err = new HistoryImport({ file }).toJSON();
    assert.equal(err.status, "error");
    assert.equal(err.error, "The phone did not come back online in time");
    assert.equal(new HistoryImport().toJSON().status, "idle", "không có file: như cũ");
});

test("HistoryImport: scope all gửi cả nhóm kèm tên nhóm; lỗi một hội thoại không dừng, 404 thì dừng hẳn", async () => {
    const conversations = [
        { threadId: "222", type: 0, messages: [synced(0, { content: "a" })] },
        { threadId: "g9", type: 1, messages: [synced(0, { msgId: "8", uidFrom: "444", content: "b" })] },
    ];
    const api = fakeSyncApi(conversations, {
        getGroupInfo: async () => ({ gridInfoMap: { g9: { name: "Nhóm 9", avt: "https://g9" } } }),
    });
    const posts = [];
    const run = new HistoryImport();
    const failing = Object.assign(new Error("gateway HTTP 400"), { status: 400, fatal: false });
    await run.start(
        api,
        { account: "shop", scope: "all" },
        {
            post: async (body) => {
                posts.push(body);
                if (body.thread.thread_id === "222") throw failing;
                return { imported: 1, skipped: 0 };
            },
        },
    );
    assert.equal(run.status, "done");
    assert.equal(run.summary.days, 14);
    assert.deepEqual(posts[1].thread, { thread_id: "g9", is_group: true, name: "Nhóm 9", avatar: "https://g9" });
    assert.equal(posts[1].messages[0].sender_name, "Khách 444");
    assert.equal(run.summary.threads_sent, 1);
    assert.deepEqual(run.summary.errors, [{ thread_id: "222", error: "gateway HTTP 400" }]);

    const stop = new HistoryImport();
    let count = 0;
    await stop.start(
        api,
        { account: "shop", scope: "all" },
        {
            post: async () => {
                count++;
                throw Object.assign(new Error(GATEWAY_TOO_OLD), { status: 404, fatal: true });
            },
        },
    );
    assert.equal(stop.status, "error");
    assert.equal(stop.error, GATEWAY_TOO_OLD);
    assert.equal(count, 1);
});

test("accountRoutes history-import: kiểm tra days/scope, chỉ khi đang chạy, một lần mỗi lúc, không cùng history-probe", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "zalo-import-"));
    let finish;
    let syncOpts;
    const fakeApi = {
        getOwnId: () => "111",
        getUserInfo: async () => ({ changed_profiles: {} }),
        syncMessages: (opts) => {
            syncOpts = opts;
            opts.onProgress?.({ type: "device_status", status: 1 });
            return new Promise((resolve) => (finish = () => resolve({ conversations: [], errors: [] })));
        },
    };
    let running = false;
    const manager = { list: () => [], api: () => (running ? fakeApi : null) };
    const handle = accountRoutes(manager, { accountsDir: dir });
    const call = async (method, url) => {
        const res = {
            status: 0,
            body: "",
            writeHead(s) {
                this.status = s;
            },
            end(b = "") {
                this.body = b;
            },
        };
        await handle({ method, url }, res, (r, s, b) => r.writeHead(s) || r.end(b));
        return res;
    };
    assert.equal(JSON.parse((await call("GET", "/accounts/shop/history-import")).body).status, "idle");
    assert.equal((await call("POST", "/accounts/shop/history-import")).status, 409); // chưa chạy
    running = true;
    for (const q of ["days=0", "days=91", "days=abc", "days=2.5", "scope=group"]) {
        assert.equal((await call("POST", `/accounts/shop/history-import?${q}`)).status, 400, q);
    }
    const before = Date.now();
    const started = await call("POST", "/accounts/shop/history-import?days=30&scope=user");
    assert.equal(started.status, 202);
    assert.equal(JSON.parse(started.body).status, "waiting_phone");
    assert.ok(Math.abs(syncOpts.from - (before - 30 * 86_400_000)) < 5_000);
    assert.equal((await call("POST", "/accounts/shop/history-import")).status, 409); // đang chạy
    assert.equal((await call("POST", "/accounts/shop/history-probe")).status, 409); // cùng phiên syncMessages
    finish();
    await new Promise((r) => setTimeout(r, 10));
    const done = JSON.parse((await call("GET", "/accounts/shop/history-import")).body);
    assert.equal(done.status, "done");
    assert.equal(done.summary.scope, "user");
    assert.equal(done.summary.threads_total, 0);
    // Probe đang chạy thì không nhập.
    const probing = await call("POST", "/accounts/shop/history-probe");
    assert.equal(probing.status, 202);
    assert.equal((await call("POST", "/accounts/shop/history-import")).status, 409);
    finish();
    await new Promise((r) => setTimeout(r, 10));
    fs.rmSync(dir, { recursive: true, force: true });
});

test("convertThread: tin nhóm gửi kèm ảnh thành viên, tin 1-1 và tin của mình thì không", () => {
    const messages = [
        { msgId: "1", cliMsgId: "c1", uidFrom: "222", ts: 1, msgType: 0, content: "chào" },
        { msgId: "2", cliMsgId: "c2", uidFrom: "111", ts: 2, msgType: 0, content: "dạ" },
    ];
    const opts = { ownId: "111", nameOf: () => "Lan", avatarOf: (uid) => (uid === "222" ? "https://ava/222" : "") };
    const group = convertThread({ threadId: "g1", type: 1, messages }, { ...opts, isGroup: true }).messages;
    assert.equal(group[0].sender_avatar, "https://ava/222");
    assert.equal(group[1].sender_avatar, undefined);
    const user = convertThread({ threadId: "222", type: 0, messages }, opts).messages;
    assert.equal(user[0].sender_avatar, undefined);
});

test("ảnh nhóm khi currentMems rỗng: uid lấy từ memVerList, ảnh tra bằng getUserInfo", async () => {
    // Đo trên tài khoản thật 10/12/2026: getGroupInfo trả currentMems/memberIds rỗng, chỉ memVerList "<uid>_<ver>".
    const info = {
        avt: "",
        fullAvt: "",
        currentMems: [],
        memberIds: [],
        memVerList: ["111_3", "222_1", "333_0", "444_2", "555_1"],
    };
    assert.deepEqual(groupMemberIds(info, "111"), ["222", "333", "444", "555"]);
    assert.deepEqual(groupMemberIds({ ...info, avt: "https://g" }, "111"), []);
    const asked = [];
    const api = {
        getUserInfo: async (ids) => {
            asked.push(...ids);
            return {
                changed_profiles: {
                    "333_0": { avatar: "https://a/333" },
                    444: { avatar: "https://a/444" },
                    555: { avatar: "http://insecure" },
                },
            };
        },
    };
    const parts = await resolveGroupAvatarParts(api, info, "111", (uid) => (uid === "222" ? "https://a/222" : ""));
    assert.deepEqual(parts, ["https://a/222", "https://a/333", "https://a/444"]);
    assert.deepEqual(asked, ["333", "444", "555"]); // 222 đã biết: không hỏi lại
    // currentMems có ảnh thì dùng luôn, không gọi getUserInfo.
    const direct = await resolveGroupAvatarParts(
        { getUserInfo: async () => assert.fail("không cần tra") },
        { ...info, currentMems: [{ id: "222", avatar: "https://m/222" }] },
        "111",
    );
    assert.deepEqual(direct, ["https://m/222"]);
    // Lỗi tra cứu: [] (nhóm giữ chữ cái).
    assert.deepEqual(
        await resolveGroupAvatarParts(
            {
                getUserInfo: async () => {
                    throw new Error("x");
                },
            },
            info,
            "111",
        ),
        [],
    );
});

test('listUserReminders: Zalo trả -1 "null" khi khách chưa có nhắc hẹn: danh sách rỗng, không phải lỗi', async () => {
    const empty = {
        getListReminder: async () => {
            throw new ZaloApiError("null", -1);
        },
    };
    assert.deepEqual(await listUserReminders(empty, { thread_id: "111222333" }), {
        status: 200,
        body: { reminders: [] },
    });
    // Lỗi -1 có nội dung khác, hay mã khác: vẫn là lỗi.
    const other = {
        getListReminder: async () => {
            throw new ZaloApiError("Tham số không hợp lệ", -1);
        },
    };
    assert.equal((await listUserReminders(other, { thread_id: "111222333" })).status, 502);
    const denied = {
        getListReminder: async () => {
            throw new ZaloApiError("null", 114);
        },
    };
    assert.equal((await listUserReminders(denied, { thread_id: "111222333" })).status, 502);
});
