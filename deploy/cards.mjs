// Thẻ "zinstant" của Zalo (msgType chat.webcontent, tin đồng bộ msgType 24): tin chỉ mang nhãn ("[Tài khoản ngân hàng]",
// mẫu Android chưa điền "Nhắc hẹn: %1$s – %2$s") và link tới thẻ Zalo đã render (zinst-stc.zadn.vn). Phần chi tiết nằm
// trong thẻ đó: thẻ ngân hàng là trang HTML (?data=html), thẻ nhắc hẹn là dữ liệu nhị phân (gzip) có sẵn chữ tiếng Việt.
// Bot tải thẻ, lấy ngân hàng + số tài khoản hay tiêu đề + giờ nhắc, để nhân viên đọc được ngay trong hộp thư.
import { gunzipSync } from "node:zlib";

const CARD_HOST = /(^|\.)zadn\.vn$/;
const MAX_BYTES = 512 * 1024;
const TIMEOUT_MS = 5000;

function joinLines(...parts) {
    return parts.filter((p) => typeof p === "string" && p.trim()).join("\n");
}

/** Nhãn của thẻ: "[Tài khoản ngân hàng]" -> "Tài khoản ngân hàng"; mẫu chưa điền (%1$s) bỏ đi. */
export function cardLabel(label) {
    return String(label || "")
        .replace(/^\[(.*)\]$/, "$1")
        .replace(/\s*%\d\$s(?:\s*[–-]\s*%\d\$s)*/g, "")
        .replace(/[:\s]+$/, "")
        .trim();
}

/** Thẻ nhắc hẹn hay không, theo action ("zinstant.reminder"...) hoặc nhãn. */
export function isReminderCard(action, label) {
    return /remind/i.test(action || "") || /^Nhắc hẹn\b/.test(cardLabel(label));
}

/** Chữ của thẻ khi chưa (hay không) tải được chi tiết. Link chỉ giữ khi mở được trong trình duyệt (?data=html). */
export function cardText({ action, label, url }) {
    const name = cardLabel(label);
    if (isReminderCard(action, name)) {
        const title = name.replace(/^Nhắc hẹn:?\s*/, "");
        return joinLines(`⏰ Nhắc hẹn${title ? `: ${title}` : ""}`, viewable(url) && `Xem thẻ: ${url}`);
    }
    const icon = action === "zinstant.bankcard" ? "💳" : "🧩";
    return joinLines(`${icon} ${name || "Thẻ"}`, url && `Xem thẻ: ${url}`);
}

const viewable = (url) => typeof url === "string" && /[?&]data=html\b/.test(url);

/** Các đoạn chữ của trang HTML (bỏ style, script), đã giải mã thực thể. */
export function htmlTexts(html) {
    const body = String(html)
        .replace(/<style[\s\S]*?<\/style>/gi, "")
        .replace(/<script[\s\S]*?<\/script>/gi, "");
    const out = [];
    for (const m of body.matchAll(/>([^<>]+)</g)) {
        const t = m[1]
            .replace(/&nbsp;/g, " ")
            .replace(/&amp;/g, "&")
            .replace(/&lt;/g, "<")
            .replace(/&gt;/g, ">")
            .replace(/&quot;/g, '"')
            .replace(/&#(\d+);/g, (_, n) => String.fromCodePoint(Number(n)))
            .trim();
        if (t) out.push(t);
    }
    return out;
}

/** Các chuỗi UTF-8 đọc được trong dữ liệu nhị phân (FlatBuffers của thẻ Zalo), theo thứ tự. */
export function binaryTexts(buf) {
    const out = [];
    const text = Buffer.from(buf).toString("utf8");
    for (const m of text.matchAll(/[^\u0000-\u001f\ufffd]{4,}/gu)) out.push(m[0].trim());
    return out.filter(Boolean);
}

/** Thẻ ngân hàng: ngân hàng và số tài khoản (số đầu tiên sau tên ngân hàng; số trước đó là mã BIN). */
export function bankDetails(texts) {
    const at = texts.findIndex((t) => /^Ngân hàng\s+\S/.test(t));
    if (at < 0) return null;
    const account = texts.slice(at + 1).find((t) => /^\d[\d .-]{4,30}\d$/.test(t));
    const owner = texts.slice(at + 1).find((t) => /^Chủ tài khoản:?\s*\S/.test(t));
    return {
        lines: [texts[at], account && `Số tài khoản: ${account.replace(/[ .-]/g, "")}`, owner].filter(Boolean),
    };
}

/** Thẻ nhắc hẹn: tiêu đề tiếng Việt và giờ ("Thứ Tư, 09 tháng 12 lúc 09:00"). */
export function reminderDetails(texts) {
    const title = texts.find((t) => /^Nhắc hẹn:\s*\S/.test(t));
    if (!title) return null;
    const when = texts.find((t) => /tháng\s+\d{1,2}.*lúc\s+\d{1,2}:\d{2}/.test(t) && !t.startsWith("{"));
    return { title: title.replace(/^Nhắc hẹn:\s*/, "").trim(), lines: when ? [when] : [] };
}

/** Tải thẻ đã render (chỉ host của Zalo, giới hạn cỡ và thời gian); null nếu không được. */
export async function fetchCard(url, { fetchFn = fetch, timeoutMs = TIMEOUT_MS } = {}) {
    let host;
    try {
        const u = new URL(url);
        if (u.protocol !== "https:") return null;
        host = u.hostname;
    } catch {
        return null;
    }
    if (!CARD_HOST.test(host)) return null;
    const res = await fetchFn(url, { signal: AbortSignal.timeout(timeoutMs), redirect: "error" });
    if (!res.ok) return null;
    const buf = Buffer.from(await res.arrayBuffer());
    if (buf.length > MAX_BYTES) return null;
    return buf[0] === 0x1f && buf[1] === 0x8b ? gunzipSync(buf, { maxOutputLength: 4 * MAX_BYTES }) : buf;
}

/**
 * Chữ đầy đủ của một thẻ: tải thẻ, đọc chi tiết; không được thì như `cardText`. `card`: {action, label, url}.
 */
export async function richCardText(card, opts = {}) {
    const fallback = cardText(card);
    if (!card?.url) return fallback;
    let buf;
    try {
        buf = await fetchCard(card.url, opts);
    } catch {
        return fallback;
    }
    if (!buf) return fallback;
    const raw = buf.toString("utf8");
    const texts = /<html|<!DOCTYPE/i.test(raw.slice(0, 512)) ? htmlTexts(raw) : binaryTexts(buf);
    if (isReminderCard(card.action, card.label) || texts.some((t) => /^Nhắc hẹn:/.test(t))) {
        const r = reminderDetails(texts);
        if (r) return joinLines(`⏰ Nhắc hẹn: ${r.title}`, ...r.lines, viewable(card.url) && `Xem thẻ: ${card.url}`);
        return fallback;
    }
    const b = bankDetails(texts);
    if (b) return joinLines("💳 Tài khoản ngân hàng", ...b.lines, `Xem thẻ: ${card.url}`);
    return fallback;
}
