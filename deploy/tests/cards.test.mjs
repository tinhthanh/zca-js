import assert from "node:assert/strict";
import { test } from "node:test";
import { gzipSync } from "node:zlib";

import { cardText, fetchCard, richCardText } from "../cards.mjs";
import { describeContent } from "../content.mjs";
import { convertThread, fillCards } from "../historyimport.mjs";

// Thẻ ngân hàng như trang ?data=html của Zalo (rút gọn, số giả): mã BIN, tên ngân hàng, số tài khoản, nút.
const BANK_HTML =
    "<!DOCTYPE html><html><head><style>.a{color:red}</style><script>var x = 1 > 0;</script></head><body>" +
    "<div>970422</div><div>Ngân hàng MB Bank</div><div>0123 456 789</div><div>Quét để chuyển khoản nhanh</div>" +
    "<div>Lưu tài khoản</div><div>Chuyển khoản</div></body></html>";
// Thẻ nhắc hẹn: dữ liệu nhị phân (FlatBuffers) nén gzip, chuỗi xen byte 0.
const REMINDER_BIN = gzipSync(
    Buffer.concat(
        [
            "OPEN CALENDAR",
            "MỞ LỊCH",
            '{"jumpDate":1796781600000}',
            "Wednesday, December 9th at 09:00",
            "Thứ Tư, 09 tháng 12 lúc 09:00",
            '{"pattern":"EEEE, d MMMM \'lúc\' HH:mm","format":0}',
            "Reminder: Lịch gia hạn phần mềm Vetgo",
            "Nhắc hẹn: Lịch gia hạn phần mềm Vetgo",
        ].flatMap((s) => [Buffer.from([0, 0, 3, 0]), Buffer.from(s, "utf8")]),
    ),
);
const fakeFetch = (body, seen = []) => async (url) => {
    seen.push(url);
    return { ok: true, arrayBuffer: async () => Uint8Array.from(Buffer.from(body)).buffer };
};

test("thẻ ngân hàng: tải trang thẻ, lấy ngân hàng và số tài khoản (bỏ mã BIN)", async () => {
    const card = { action: "zinstant.bankcard", label: "[Tài khoản ngân hàng]", url: "https://zinst-stc.zadn.vn/static/x?data=html" };
    assert.equal(
        await richCardText(card, { fetchFn: fakeFetch(BANK_HTML) }),
        "💳 Tài khoản ngân hàng\nNgân hàng MB Bank\nSố tài khoản: 0123456789\nXem thẻ: https://zinst-stc.zadn.vn/static/x?data=html",
    );
});

test("thẻ nhắc hẹn: điền tiêu đề và giờ từ thẻ nhị phân; link nhị phân không hiện", async () => {
    const card = { action: "zinstant.bankcard", label: "Nhắc hẹn: %1$s – %2$s", url: "https://zinst-stc.zadn.vn/static/3m/10709/abc" };
    assert.equal(cardText(card), "⏰ Nhắc hẹn");
    assert.equal(
        await richCardText(card, { fetchFn: fakeFetch(REMINDER_BIN) }),
        "⏰ Nhắc hẹn: Lịch gia hạn phần mềm Vetgo\nThứ Tư, 09 tháng 12 lúc 09:00",
    );
});

test("không tải được thẻ (lỗi mạng, host lạ, quá lớn): giữ chữ cũ, không gọi host ngoài Zalo", async () => {
    const card = { action: "zinstant.bankcard", label: "[Tài khoản ngân hàng]", url: "https://zinst-stc.zadn.vn/static/x?data=html" };
    const failing = async () => {
        throw new Error("ECONNRESET");
    };
    assert.equal(await richCardText(card, { fetchFn: failing }), "💳 Tài khoản ngân hàng\nXem thẻ: https://zinst-stc.zadn.vn/static/x?data=html");
    const seen = [];
    assert.equal(await fetchCard("https://evil.example/x", { fetchFn: fakeFetch(BANK_HTML, seen) }), null);
    assert.equal(await fetchCard("http://zinst-stc.zadn.vn/x", { fetchFn: fakeFetch(BANK_HTML, seen) }), null);
    assert.deepEqual(seen, []);
    assert.equal(await fetchCard("https://zinst-stc.zadn.vn/x", { fetchFn: fakeFetch(Buffer.alloc(600 * 1024)) }), null);
});

test("tin trực tiếp chat.webcontent nhắc hẹn: chữ không còn mẫu %1$s", () => {
    const msg = {
        data: {
            msgType: "chat.webcontent",
            content: {
                action: "zinstant.reminder",
                params: JSON.stringify({ item: { data_url: "https://zinst-stc.zadn.vn/static/r" }, customMsg: { msg: { vi: "Nhắc hẹn: %1$s – %2$s" } } }),
            },
        },
    };
    assert.equal(describeContent(msg), "⏰ Nhắc hẹn");
});

test("đồng bộ lịch sử: tin thẻ (msgType 24) được điền chi tiết trước khi gửi gateway", async () => {
    const conversation = {
        messages: [
            {
                msgId: "1",
                ts: 1,
                uidFrom: "u1",
                msgType: 24,
                meta: {
                    attachs: [
                        {
                            action: "",
                            params: JSON.stringify({ pcItem: { data_url: "https://zinst-stc.zadn.vn/static/x?data=html" }, customMsg: { msg: { vi: "[Tài khoản ngân hàng]" } } }),
                        },
                    ],
                },
            },
        ],
    };
    const { messages } = convertThread(conversation, { ownId: "me" });
    assert.equal(messages[0].text, "💳 Tài khoản ngân hàng\nXem thẻ: https://zinst-stc.zadn.vn/static/x?data=html");
    await fillCards(messages, { fetchFn: fakeFetch(BANK_HTML) });
    assert.match(messages[0].text, /^💳 Tài khoản ngân hàng\nNgân hàng MB Bank\nSố tài khoản: 0123456789\n/);
    // "card" không đi theo JSON gửi gateway.
    assert.equal(JSON.stringify(messages[0]).includes('"card"'), false);
});
