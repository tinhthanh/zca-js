// Tiện ích dùng chung cho login.mjs và bot.mjs (phần deploy của fork).
import fs from "node:fs";
import path from "node:path";

export const ACCOUNTS_DIR = process.env.ZALO_ACCOUNTS_DIR || "/data/accounts";
export const ACCOUNT_NAME_PATTERN = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,63}$/;

/**
 * Chế độ một tài khoản (omi, D28: một container và một volume mỗi tài khoản): BOT_ACCOUNT là tên tài khoản duy nhất
 * bot chạy và nhận lệnh; tài khoản khác coi như không có. Trống: mọi tài khoản trong thư mục.
 */
export function onlyAccount(value = process.env.BOT_ACCOUNT || "") {
    const name = value.trim();
    if (name && !ACCOUNT_NAME_PATTERN.test(name)) throw new Error(`BOT_ACCOUNT không hợp lệ: ${JSON.stringify(name)}`);
    return name;
}
export const CREDENTIALS_FILE = "credentials.json";
/** uid Zalo của tài khoản đã gắn ({uid}): ghi lần đầu tài khoản chạy được, đăng nhập lại phải đúng uid này. */
export const OWNER_FILE = "owner.json";

/** uid Zalo tài khoản đã gắn, "" nếu chưa gắn. */
export function readOwner(dir) {
    try {
        const uid = JSON.parse(fs.readFileSync(path.join(dir, OWNER_FILE), "utf-8"))?.uid;
        return typeof uid === "string" && /^\d+$/.test(uid) ? uid : "";
    } catch {
        return "";
    }
}

/** Gắn tài khoản với uid nếu chưa gắn. */
export function rememberOwner(dir, uid) {
    const id = String(uid || "");
    if (/^\d+$/.test(id) && !readOwner(dir)) writePrivateJson(path.join(dir, OWNER_FILE), { uid: id });
}

/**
 * Chủ tài khoản đã gắn: {uid, name, avatar} (tên, ảnh lưu lúc chạy gần nhất), null nếu chưa gắn. Màn quét QR lại
 * hiện tên, ảnh này để người dùng quét đúng Zalo, kể cả khi phiên đã hết và bot không còn hồ sơ trong RAM.
 */
export function readOwnerInfo(dir) {
    const uid = readOwner(dir);
    if (!uid) return null;
    let saved = {};
    try {
        saved = JSON.parse(fs.readFileSync(path.join(dir, OWNER_FILE), "utf-8")) || {};
    } catch {
        // readOwner vừa đọc được: file đổi giữa chừng thì chỉ còn uid.
    }
    const text = (v) => (typeof v === "string" ? v.slice(0, 300) : "");
    return { uid, name: text(saved.name), avatar: text(saved.avatar) };
}

/** Lưu tên, ảnh của chủ tài khoản (chỉ khi đúng uid đã gắn, và có đổi). */
export function rememberOwnerProfile(dir, uid, profile = {}) {
    const owner = readOwnerInfo(dir);
    if (!owner || owner.uid !== String(uid || "")) return;
    const name = String(profile.displayName || profile.name || "").slice(0, 300) || owner.name;
    const avatar = String(profile.avatar || "").slice(0, 300) || owner.avatar;
    if (name === owner.name && avatar === owner.avatar) return;
    writePrivateJson(path.join(dir, OWNER_FILE), { uid: owner.uid, name, avatar });
}

/** Lời báo khi quét QR bằng tài khoản Zalo khác tài khoản đã gắn; "" nếu đúng tài khoản hoặc chưa gắn. */
export function wrongOwnerMessage(dir, uid, ownerName = "") {
    const owner = readOwner(dir);
    if (!owner || owner === String(uid)) return "";
    const name = ownerName || readOwnerInfo(dir)?.name || "";
    const who = name ? `«${name}» (uid ${owner})` : `uid ${owner}`;
    return (
        `Kênh này gắn với tài khoản Zalo ${who}, vừa quét bằng tài khoản khác (uid ${uid}). ` +
        "Hãy quét bằng đúng tài khoản đó. Muốn đổi tài khoản thì gỡ kênh rồi thêm lại."
    );
}

export function log(label, tag, message) {
    const time = new Date().toTimeString().slice(0, 8);
    const prefix = label ? `[${label}] ` : "";
    console.log(`[${time}] ${prefix}[${tag}] ${message}`);
}

export function isValidCredentials(credentials) {
    return Boolean(
        credentials &&
            Array.isArray(credentials.cookie) &&
            credentials.cookie.length > 0 &&
            credentials.imei &&
            credentials.userAgent,
    );
}

export function readCredentials(file) {
    try {
        const credentials = JSON.parse(fs.readFileSync(file, "utf-8"));
        return isValidCredentials(credentials) ? credentials : null;
    } catch {
        return null;
    }
}

/** Ghi JSON atomically với quyền 0600; thư mục cha quyền 0700. */
export function writePrivateJson(file, data) {
    const dir = path.dirname(file);
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    const tmp = path.join(dir, `.${path.basename(file)}.${process.pid}.tmp`);
    try {
        const fd = fs.openSync(tmp, "w", 0o600);
        try {
            fs.writeSync(fd, JSON.stringify(data, null, 2) + "\n");
            fs.fsyncSync(fd);
        } finally {
            fs.closeSync(fd);
        }
        fs.renameSync(tmp, file);
    } catch (error) {
        fs.rmSync(tmp, { force: true });
        throw error;
    }
}

export function discoverAccounts(root = ACCOUNTS_DIR, only = onlyAccount()) {
    if (!fs.existsSync(root)) return [];
    return fs
        .readdirSync(root, { withFileTypes: true })
        .filter((entry) => entry.isDirectory())
        .map((entry) => entry.name)
        .sort()
        .filter((name) => {
            if (only && name !== only) return false;
            if (!fs.existsSync(path.join(root, name, CREDENTIALS_FILE))) return false;
            if (ACCOUNT_NAME_PATTERN.test(name)) return true;
            log("", "multi", `Bỏ qua thư mục tài khoản có tên không hợp lệ: ${JSON.stringify(name)}`);
            return false;
        })
        .map((name) => ({ name, dir: path.join(root, name) }));
}
