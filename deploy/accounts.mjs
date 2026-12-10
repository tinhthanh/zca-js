// Quản lý tài khoản Zalo qua HTTP (gateway gọi, giao diện Libredesk hiển thị):
// danh sách + trạng thái, đăng nhập bằng QR ngay trong bot, kết nối lại, gỡ.
// Tài khoản mới chạy luôn, không cần restart. Không bao giờ trả cookie ra ngoài.
import fs from "node:fs";
import path from "node:path";

import { LoginQRCallbackEventType } from "../dist/apis/loginQR.js";
import { Zalo } from "../dist/index.js";
import { HISTORY_DEFAULT_DAYS, HISTORY_IMPORT_FILE, HISTORY_MAX_DAYS, HistoryImport } from "./historyimport.mjs";
import { SyncProbe } from "./syncprobe.mjs";
import {
    ACCOUNTS_DIR,
    ACCOUNT_NAME_PATTERN,
    CREDENTIALS_FILE,
    log,
    onlyAccount,
    rememberOwner,
    writePrivateJson,
    wrongOwnerMessage,
} from "./common.mjs";

const MAX_QR = Number(process.env.MAX_QR || 5); // mỗi mã QR sống ~100 giây
/** Mã QR của zca-js hết hạn sau 100 giây (loginQR: qrTimeout) rồi bot tự tạo mã mới. */
export const QR_LIFETIME_MS = 100_000;
const SESSION_KEEP_MS = 10 * 60 * 1000; // giữ kết quả để giao diện kịp đọc

export const SESSION_EXPIRED_MESSAGE = "Phiên Zalo đã hết hạn hoặc bị đăng xuất: cần đăng nhập lại.";

/** Đánh dấu lỗi là "hết phiên" (cần quét QR lại), không phải lỗi kết nối. */
export function sessionExpired(error) {
    error.sessionExpired = true;
    return error;
}

const SESSION_EXPIRED_ATTEMPTS = 2;
const RETRY_BASE_MS = 30_000;
const RETRY_MAX_MS = 600_000;
// Mất mạng / lỗi kết nối: không bao giờ bỏ tài khoản, thử lại tối đa mỗi 2 phút
// để có mạng lại là tự kết nối. Chỉ phiên hết hạn thật mới dừng.
const OFFLINE_RETRY_MS = 120_000;

/** Lần thử thứ `attempt` thất bại: số ms chờ trước lần sau, hoặc null = bỏ tài khoản. */
export function retryDelay(error, attempt) {
    if (error?.sessionExpired && attempt >= SESSION_EXPIRED_ATTEMPTS) return null;
    const delay = Math.min(RETRY_BASE_MS * 2 ** (attempt - 1), RETRY_MAX_MS);
    return error?.sessionExpired ? delay : Math.min(delay, OFFLINE_RETRY_MS);
}

/** Lỗi gần nhất cho trang Channel accounts: {kind, message}. */
export function describeAccountError(error) {
    if (error?.sessionExpired) {
        const cause = error.sessionCause || "credentials đã lưu không đọc được.";
        return { kind: "session_expired", message: `${SESSION_EXPIRED_MESSAGE} Nguyên nhân: ${cause}` };
    }
    return { kind: "connection", message: `Lỗi kết nối: ${error?.message || error}`.slice(0, 200) };
}

/** Phiên đăng nhập QR của một tài khoản (chỉ trong RAM). */
export class LoginSession {
    constructor(account) {
        this.account = account;
        this.status = "pending"; // pending | qr | scanned | confirming | success | error
        this.message = "Đang tạo mã QR...";
        /** Vì sao lỗi, để giao diện chỉ cách xử lý: qr_exhausted | wrong_owner | failed. */
        this.code = null;
        /** Giờ (ms) mã QR đang hiện hết hạn: giao diện đếm ngược. */
        this.qrExpiresAt = null;
        this.image = null; // PNG base64
        this.version = 0;
        this.qrCount = 0;
        this.abort = null;
        this.updatedAt = Date.now();
    }

    get done() {
        return this.status === "success" || this.status === "error";
    }

    set(status, message, code = null) {
        this.status = status;
        this.message = message;
        this.code = status === "error" ? code || "failed" : null;
        this.updatedAt = Date.now();
    }

    /** Xử lý callback của zca-js loginQR. */
    onEvent(event) {
        switch (event.type) {
            case LoginQRCallbackEventType.QRCodeGenerated:
                this.qrCount++;
                this.image = event.data.image;
                this.version++;
                this.abort = () => event.actions.abort();
                this.qrExpiresAt = Date.now() + QR_LIFETIME_MS;
                this.set("qr", `Mở app Zalo, quét mã QR (lần ${this.qrCount}/${MAX_QR}).`);
                break;
            case LoginQRCallbackEventType.QRCodeExpired:
            case LoginQRCallbackEventType.QRCodeDeclined:
                if (this.qrCount >= MAX_QR) {
                    this.set("error", "Mã QR đã hết hạn. Bấm Thử lại để lấy mã mới.", "qr_exhausted");
                    event.actions.abort();
                } else {
                    event.actions.retry();
                }
                break;
            case LoginQRCallbackEventType.QRCodeScanned:
                this.set("scanned", "Đã quét. Xác nhận đăng nhập trên điện thoại.");
                break;
            case LoginQRCallbackEventType.GotLoginInfo:
                this.set("confirming", "Đang hoàn tất đăng nhập...");
                break;
        }
    }

    toJSON() {
        return {
            status: this.status,
            message: this.message,
            version: this.version,
            qr: this.image && !this.done ? `data:image/png;base64,${this.image}` : null,
            code: this.code,
            qr_count: this.qrCount,
            max_qr: MAX_QR,
            qr_expires_at: this.status === "qr" ? this.qrExpiresAt : null,
        };
    }
}

/**
 * Tạo bộ xử lý /accounts. `manager` do bot.mjs cung cấp:
 * list() -> [{name, state, profile}], start(name), stop(name), restart(name).
 */
export function accountRoutes(
    manager,
    {
        createZalo = () => new Zalo({ checkUpdate: false, logging: false }),
        accountsDir = ACCOUNTS_DIR,
        only = onlyAccount(),
    } = {},
) {
    const sessions = new Map();
    /** Thử đồng bộ tin cũ của từng tài khoản (syncprobe.mjs). */
    const probes = new Map();
    const probeFor = (name) => {
        if (!probes.has(name)) probes.set(name, new SyncProbe());
        return probes.get(name);
    };
    /** Nhập lịch sử vào omi của từng tài khoản (historyimport.mjs). */
    const imports = new Map();
    const importFor = (name) => {
        if (!imports.has(name))
            imports.set(name, new HistoryImport({ file: path.join(accountsDir, name, HISTORY_IMPORT_FILE) }));
        return imports.get(name);
    };

    function sessionFor(name) {
        const s = sessions.get(name);
        if (s && s.done && Date.now() - s.updatedAt > SESSION_KEEP_MS) {
            sessions.delete(name);
            return null;
        }
        return s || null;
    }

    function beginLogin(name) {
        const current = sessionFor(name);
        if (current && !current.done) return current;
        const session = new LoginSession(name);
        sessions.set(name, session);
        void (async () => {
            try {
                const api = await createZalo().loginQR({}, (event) => session.onEvent(event));
                if (!api) throw new Error("đăng nhập bị huỷ");
                // Tài khoản đã gỡ (hoặc có phiên QR mới) trong lúc chờ quét: không lưu, không chạy lại.
                if (sessions.get(name) !== session) {
                    log(name, "accounts", "Bỏ kết quả đăng nhập QR: tài khoản đã gỡ trong lúc chờ.");
                    return;
                }
                // Một kênh chỉ một tài khoản Zalo: tài khoản khác sẽ trả lời các hội thoại cũ.
                // Giữ credentials cũ; đổi tài khoản thì gỡ kênh rồi thêm lại.
                const dir = path.join(accountsDir, name);
                const uid = String(api.getOwnId?.() || "");
                const ownerName = manager.list().find((a) => a.name === name)?.profile?.displayName || "";
                const wrong = wrongOwnerMessage(dir, uid, ownerName);
                if (wrong) {
                    session.set("error", wrong, "wrong_owner");
                    log(name, "accounts", `Từ chối đăng nhập QR bằng tài khoản Zalo khác (uid ${uid}).`);
                    return;
                }
                const context = api.getContext();
                writePrivateJson(path.join(dir, CREDENTIALS_FILE), {
                    cookie: context.cookie.toJSON()?.cookies || [],
                    imei: context.imei,
                    userAgent: context.userAgent,
                });
                rememberOwner(dir, uid);
                session.set("success", "Đăng nhập thành công, tài khoản đang kết nối.");
                log(name, "accounts", "Đăng nhập QR thành công, khởi động tài khoản.");
                await manager.restart(name);
            } catch (error) {
                if (!session.done) session.set("error", `Đăng nhập thất bại: ${error?.message || error}`);
                log(name, "accounts", `Đăng nhập QR thất bại: ${error?.message || error}`);
            }
        })();
        return session;
    }

    function list() {
        return manager
            .list()
            .filter((a) => !only || a.name === only)
            .map((a) => ({ ...a, login: sessionFor(a.name)?.toJSON() || null }));
    }

    async function remove(name) {
        const session = sessions.get(name);
        if (session && !session.done) {
            try {
                session.abort?.();
            } catch {
                // Phiên QR đã kết thúc phía zca-js.
            }
        }
        sessions.delete(name);
        imports.delete(name);
        probes.delete(name);
        await manager.stop(name);
        // Phần dọn của tài khoản vừa dừng (ghi catchup.json) chạy ở lượt sau: đợi nó rồi mới xoá.
        await new Promise((resolve) => setImmediate(resolve));
        fs.rmSync(path.join(accountsDir, name), { recursive: true, force: true });
        // Dữ liệu của tài khoản nằm ngoài thư mục của nó: tóm tắt tin, trace.
        await manager.forget?.(name);
        log(name, "accounts", "Đã gỡ tài khoản, xoá dữ liệu đăng nhập và tin đã nhớ.");
    }

    /** true nếu đã trả lời request. */
    return async function handle(req, res, reply) {
        const url = new URL(req.url, "http://bot");
        const parts = url.pathname.split("/").filter(Boolean);
        if (parts[0] !== "accounts") return false;
        const json = (status, body) => {
            res.writeHead(status, { "content-type": "application/json", "cache-control": "no-store" });
            res.end(JSON.stringify(body));
        };
        if (parts.length === 1 && req.method === "GET") {
            json(200, list());
            return true;
        }
        const name = parts[1];
        if (!ACCOUNT_NAME_PATTERN.test(name || "")) {
            reply(res, 400, "invalid account name");
            return true;
        }
        // Chế độ một tài khoản: container này không biết tài khoản nào khác (không đăng nhập, không gỡ).
        if (only && name !== only) {
            reply(res, 404, "unknown account");
            return true;
        }
        const action = parts[2] || "";
        if (action === "login" && req.method === "POST") {
            json(202, beginLogin(name).toJSON());
        } else if (action === "login" && req.method === "GET") {
            const session = sessionFor(name);
            if (session) json(200, session.toJSON());
            else reply(res, 404, "no login session");
        } else if (action === "history-probe" && req.method === "POST") {
            // Chỉ đo (không ghi gì vào omi): chạy syncMessages trên phiên đang chạy của bot.
            const api = manager.api?.(name);
            const probe = probeFor(name);
            if (!api) reply(res, 409, "account not running");
            else if (probe.busy) json(409, probe.toJSON());
            else if (importFor(name).busy) reply(res, 409, "history-import running");
            else {
                probe.start(api, Number(url.searchParams.get("days")) || 14, (message) => log(name, "sync", message));
                json(202, probe.toJSON());
            }
        } else if (action === "history-probe" && req.method === "GET") {
            json(200, probeFor(name).toJSON());
        } else if (action === "history-import" && req.method === "POST") {
            // Đồng bộ tin cũ trên phiên của bot rồi gửi gateway POST /v1/history. Một lần mỗi lúc, không chạy cùng
            // history-probe (cùng dùng syncMessages của phiên).
            const api = manager.api?.(name);
            const run = importFor(name);
            const rawDays = url.searchParams.get("days");
            const days = rawDays === null || rawDays === "" ? HISTORY_DEFAULT_DAYS : Number(rawDays);
            const scope = url.searchParams.get("scope") || "user";
            if (!Number.isInteger(days) || days < 1 || days > HISTORY_MAX_DAYS)
                reply(res, 400, `days must be 1..${HISTORY_MAX_DAYS}`);
            else if (scope !== "user" && scope !== "all") reply(res, 400, "scope must be user or all");
            else if (!api) reply(res, 409, "account not running");
            else if (run.busy) json(409, run.toJSON());
            else if (probeFor(name).busy) reply(res, 409, "history-probe running");
            else {
                void run.start(
                    api,
                    { account: name, days, scope },
                    { log: (message) => log(name, "history", message) },
                );
                json(202, run.toJSON());
            }
        } else if (action === "history-import" && req.method === "GET") {
            json(200, importFor(name).toJSON());
        } else if (action === "restart" && req.method === "POST") {
            if (!manager.list().some((a) => a.name === name)) reply(res, 404, "unknown account");
            else {
                await manager.restart(name);
                json(202, { ok: true });
            }
        } else if (action === "" && req.method === "DELETE") {
            await remove(name);
            res.writeHead(204);
            res.end();
        } else {
            reply(res, 404, "not found");
        }
        return true;
    };
}
