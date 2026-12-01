// Danh bạ Zalo của từng tài khoản: mọi lần đổi số điện thoại ra uid (`/resolve`, kết bạn theo số, danh thiếp theo số)
// đi qua đây để không tốn lượt tìm số của Zalo (findUser) khi đã biết, và không vượt giới hạn khi phải tìm.
//
// - Nguồn tra theo thứ tự (`ZaloDirectory.sources`, thêm nguồn bằng `use`): bảng đã lưu, danh sách bạn bè (có số),
//   rồi mới tới findUser của Zalo.
// - `SearchBudget`: lượt findUser mỗi ngày theo tài khoản, chia theo mục đích (`interactive`: nhân viên tra trên giao
//   diện; `outreach`: omi tự kết bạn / nhắc hẹn), giãn cách giữa hai lần, tạm dừng khi Zalo báo giới hạn.
// - `FriendsCache`: danh sách bạn bè (getAllFriends nặng): một lần tải mỗi lúc, giới hạn tải lại, cập nhật theo sự
//   kiện kết bạn; số của bạn bè nạp vào bảng.
// - `FriendStatusCache`: trạng thái kết bạn đọc gần đây, xoá khi có sự kiện kết bạn.
// - Bảng và lượt đã dùng lưu xuống file (`DirectoryFile`), còn sau khi bot khởi động lại.
import { FriendEventType, ZaloApiError } from "../dist/index.js";

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;

/**
 * Mục đích tra số và phần lượt của mỗi mục đích. Thêm mục đích mới: thêm một dòng ở đây (biến môi trường
 * `ZALO_SEARCH_<MỤC ĐÍCH>_PER_DAY`, `_GAP_MS`, `_WAIT_MS` chỉnh được).
 * - perDay: lượt tối đa mỗi ngày của mục đích (tổng mọi mục đích không quá `ZALO_SEARCH_PER_DAY`).
 * - gapMs: giãn cách tối thiểu giữa hai lần tìm của mục đích.
 * - waitMs: tới lượt trong khoảng này thì chờ rồi tìm (nhân viên đang đợi); xa hơn thì trả "thử lại sau".
 */
export const DEFAULT_PURPOSES = {
    interactive: { perDay: 15, gapMs: 3_000, waitMs: 5_000 },
    // omi-api đã tự giãn cách 30-120 giây giữa hai lần tìm số của outreach.
    outreach: { perDay: 25, gapMs: 0, waitMs: 0 },
};
export const DEFAULT_PURPOSE = "interactive";

// Lỗi Zalo coi như bị giới hạn tìm số (mã cấu hình được, chữ trong thông báo như omi-api `limitWords`).
const LIMIT_WORDS = ["limit", "quá nhiều", "too many", "giới hạn"];
const INVALID_PHONE_CODE = 219;

function envNumber(env, name, fallback) {
    const raw = env[name];
    if (raw == null || raw === "") return fallback;
    const n = Number(raw);
    return Number.isFinite(n) && n >= 0 ? n : fallback;
}

/** Cấu hình từ biến môi trường (mặc định theo kế hoạch: 40 lượt/ngày, 15 nhân viên + 25 outreach). */
export function directoryConfig(env = process.env) {
    const purposes = {};
    for (const [name, d] of Object.entries(DEFAULT_PURPOSES)) {
        const key = `ZALO_SEARCH_${name.toUpperCase()}`;
        purposes[name] = {
            perDay: envNumber(env, `${key}_PER_DAY`, d.perDay),
            gapMs: envNumber(env, `${key}_GAP_MS`, d.gapMs),
            waitMs: envNumber(env, `${key}_WAIT_MS`, d.waitMs),
        };
    }
    const codes = String(env.ZALO_SEARCH_LIMIT_CODES || "")
        .split(",")
        .map((c) => c.trim())
        .filter(Boolean);
    return {
        perDay: envNumber(env, "ZALO_SEARCH_PER_DAY", 40),
        purposes,
        pauseMs: envNumber(env, "ZALO_SEARCH_PAUSE_MS", HOUR),
        limitCodes: new Set(codes),
        // Giờ Việt Nam (không đổi giờ theo mùa): "ngày" của lượt tìm số bắt đầu lúc 0h.
        utcOffsetMinutes: envNumber(env, "ZALO_SEARCH_UTC_OFFSET_MINUTES", 420),
        ttl: {
            found: envNumber(env, "ZALO_DIRECTORY_FOUND_TTL_MS", 90 * DAY),
            not_found: envNumber(env, "ZALO_DIRECTORY_NOT_FOUND_TTL_MS", 30 * DAY),
            invalid: envNumber(env, "ZALO_DIRECTORY_INVALID_TTL_MS", 30 * DAY),
        },
        maxEntries: envNumber(env, "ZALO_DIRECTORY_MAX_ENTRIES", 50_000),
        friendsTtlMs: envNumber(env, "ZALO_FRIENDS_CACHE_MS", 5 * MINUTE),
        friendsRefreshMs: envNumber(env, "ZALO_FRIENDS_REFRESH_MS", MINUTE),
        statusTtlMs: envNumber(env, "ZALO_FRIEND_STATUS_TTL_MS", 2 * MINUTE),
    };
}

/** Zalo báo giới hạn tìm số (theo mã cấu hình hay chữ trong thông báo)? */
export function isLimitError(error, limitCodes = new Set()) {
    if (!(error instanceof ZaloApiError)) return false;
    if (error.code != null && limitCodes.has(String(error.code))) return true;
    const msg = String(error.message || "").toLowerCase();
    return LIMIT_WORDS.some((w) => msg.includes(w));
}

/**
 * Lượt findUser của một tài khoản. Trạng thái thuần dữ liệu (`state`) để lưu xuống file.
 * `reserve` giữ chỗ trước khi gọi Zalo (tính lượt ngay, kể cả khi Zalo lỗi: Zalo có thể đã tính).
 */
export class SearchBudget {
    constructor(config, state = {}) {
        this.config = config;
        this.state = { day: null, used: {}, total: 0, nextAt: {}, pausedUntil: 0, lastLimit: null, ...state };
    }

    dayOf(now) {
        return Math.floor((now + this.config.utcOffsetMinutes * MINUTE) / DAY);
    }

    nextDayStart(now) {
        return (this.dayOf(now) + 1) * DAY - this.config.utcOffsetMinutes * MINUTE;
    }

    #roll(now) {
        const day = this.dayOf(now);
        if (this.state.day !== day) Object.assign(this.state, { day, used: {}, total: 0 });
    }

    purposeOf(name) {
        return this.config.purposes[name] ? name : DEFAULT_PURPOSE;
    }

    /**
     * Xin một lượt cho `purpose`: {ok: true, at} (tìm lúc `at`, có thể phải chờ tới đó) hay
     * {ok: false, reason: paused | exhausted | gap, retryAt}.
     */
    reserve(purpose, now) {
        const name = this.purposeOf(purpose);
        const p = this.config.purposes[name];
        if (now < this.state.pausedUntil) return { ok: false, reason: "paused", retryAt: this.state.pausedUntil };
        this.#roll(now);
        const used = this.state.used[name] || 0;
        if (this.state.total >= this.config.perDay || used >= p.perDay) {
            return { ok: false, reason: "exhausted", retryAt: this.nextDayStart(now) };
        }
        const at = Math.max(now, this.state.nextAt[name] || 0);
        if (at - now > p.waitMs) return { ok: false, reason: "gap", retryAt: at };
        this.state.used[name] = used + 1;
        this.state.total += 1;
        this.state.nextAt[name] = at + p.gapMs;
        return { ok: true, at };
    }

    /** Zalo báo giới hạn: dừng mọi lần tìm của tài khoản trong `pauseMs`. */
    pause(now, code = null) {
        this.state.pausedUntil = now + this.config.pauseMs;
        this.state.lastLimit = { at: now, code };
        return this.state.pausedUntil;
    }

    /** Lượt còn lại (cho giao diện / omi-api). */
    snapshot(now) {
        this.#roll(now);
        const purposes = {};
        for (const [name, p] of Object.entries(this.config.purposes)) {
            const used = this.state.used[name] || 0;
            purposes[name] = {
                used,
                limit: p.perDay,
                remaining: Math.max(0, Math.min(p.perDay - used, this.config.perDay - this.state.total)),
            };
        }
        return {
            used: this.state.total,
            limit: this.config.perDay,
            remaining: Math.max(0, this.config.perDay - this.state.total),
            purposes,
            paused_until: now < this.state.pausedUntil ? this.state.pausedUntil : null,
            last_limit: this.state.lastLimit,
            resets_at: this.nextDayStart(now),
        };
    }
}

/**
 * Bảng số -> kết quả, theo tài khoản: {state: found | not_found | invalid, uid, name, avatar, source, at}.
 * `onChange` (tuỳ chọn) được gọi sau mỗi lần ghi để lên lịch lưu file.
 */
export class DirectoryTable {
    constructor(config, { onChange = null } = {}) {
        this.config = config;
        this.entries = new Map(); // `${account}:${phone}` -> entry
        this.budgets = new Map(); // account -> SearchBudget
        this.onChange = onChange;
    }

    get(account, phone, now) {
        const e = this.entries.get(`${account}:${phone}`);
        if (!e) return null;
        const ttl = this.config.ttl[e.state] ?? 0;
        return now - e.at <= ttl ? e : null;
    }

    put(account, phone, entry, now) {
        const key = `${account}:${phone}`;
        this.entries.delete(key); // đưa xuống cuối: Map giữ thứ tự chèn, cắt từ đầu là bỏ mục cũ nhất
        this.entries.set(key, { ...entry, at: now });
        while (this.entries.size > this.config.maxEntries) this.entries.delete(this.entries.keys().next().value);
        this.onChange?.();
    }

    budget(account) {
        let b = this.budgets.get(account);
        if (!b) this.budgets.set(account, (b = new SearchBudget(this.config)));
        return b;
    }

    /** Ghi lại thay đổi của lượt (reserve / pause đã sửa `state`). */
    touch() {
        this.onChange?.();
    }

    forget(account) {
        const prefix = `${account}:`;
        for (const key of [...this.entries.keys()]) if (key.startsWith(prefix)) this.entries.delete(key);
        this.budgets.delete(account);
        this.onChange?.();
    }

    toJSON(now) {
        const entries = [];
        for (const [key, e] of this.entries) if (now - e.at <= (this.config.ttl[e.state] ?? 0)) entries.push([key, e]);
        const budgets = {};
        for (const [account, b] of this.budgets) budgets[account] = b.state;
        return { version: 1, entries, budgets };
    }

    restore(data, now) {
        if (!data || data.version !== 1) return;
        for (const [key, e] of Array.isArray(data.entries) ? data.entries : []) {
            if (typeof key === "string" && e && now - e.at <= (this.config.ttl[e.state] ?? 0)) this.entries.set(key, e);
        }
        for (const [account, state] of Object.entries(data.budgets || {})) {
            this.budgets.set(account, new SearchBudget(this.config, state));
        }
    }
}

/**
 * Danh sách bạn bè theo tài khoản. `load(api)` trả {status, body: {friends}} (actions.mjs `listFriends`).
 * `onLoaded(account, friends)` sau mỗi lần tải được (nạp số vào bảng).
 */
export class FriendsCache {
    constructor(config, { load, onLoaded = null }) {
        this.config = config;
        this.load = load;
        this.onLoaded = onLoaded;
        this.items = new Map(); // account -> {at, body, stale}
        this.inflight = new Map(); // account -> Promise
    }

    /**
     * {status, body: {friends, cached_at}}. Còn hạn thì dùng lại; `refresh` chỉ tải thật khi lần tải trước đã qua
     * `friendsRefreshMs` (bấm liên tục không gọi Zalo liên tục). Nhiều yêu cầu cùng lúc dùng chung một lần tải.
     */
    async get(api, account, { refresh = false } = {}, now = Date.now()) {
        const hit = this.items.get(account);
        const fresh = hit && !hit.stale && now - hit.at < this.config.friendsTtlMs;
        const throttled = hit && now - hit.at < this.config.friendsRefreshMs;
        if (hit && (fresh || throttled) && (!refresh || throttled)) {
            return { status: 200, body: { ...hit.body, cached_at: hit.at } };
        }
        let pending = this.inflight.get(account);
        if (!pending) {
            pending = (async () => {
                const res = await this.load(api);
                if (res.status === 200) {
                    this.items.set(account, { at: now, body: res.body, stale: false });
                    this.onLoaded?.(account, res.body.friends || []);
                }
                return res;
            })().finally(() => this.inflight.delete(account));
            this.inflight.set(account, pending);
        }
        const res = await pending;
        const got = this.items.get(account);
        return res.status === 200 && got ? { status: 200, body: { ...got.body, cached_at: got.at } } : res;
    }

    /** Danh sách đã tải (kể cả quá hạn hiển thị): dùng để tra số, uid không đổi. */
    peek(account) {
        return this.items.get(account)?.body?.friends || null;
    }

    /** Có bạn mới: lần mở sau tải lại (không gọi Zalo ngay). */
    markStale(account) {
        const hit = this.items.get(account);
        if (hit) hit.stale = true;
    }

    /** Huỷ kết bạn / chặn: bỏ người đó khỏi danh sách đang giữ. */
    remove(account, uid) {
        const hit = this.items.get(account);
        if (!hit) return;
        const friends = (hit.body.friends || []).filter((f) => String(f.uid) !== String(uid));
        hit.body = { ...hit.body, friends };
    }

    forget(account) {
        this.items.delete(account);
        this.inflight.delete(account);
    }
}

/** Trạng thái kết bạn đọc gần đây: `${account}:${uid}` -> {at, value}. */
export class FriendStatusCache {
    constructor(config) {
        this.config = config;
        this.items = new Map();
    }

    get(account, uid, now = Date.now()) {
        const hit = this.items.get(`${account}:${uid}`);
        return hit && now - hit.at < this.config.statusTtlMs ? hit.value : null;
    }

    put(account, uid, value, now = Date.now()) {
        this.items.set(`${account}:${uid}`, { at: now, value });
        if (this.items.size > 4096) this.items.delete(this.items.keys().next().value);
    }

    invalidate(account, uid) {
        this.items.delete(`${account}:${uid}`);
    }

    forget(account) {
        const prefix = `${account}:`;
        for (const key of [...this.items.keys()]) if (key.startsWith(prefix)) this.items.delete(key);
    }
}

/** uid người còn lại của một sự kiện bạn bè (zca-js đặt threadId của lời mời là toUid, có thể là chính mình). */
export function friendEventUid(event, ownId) {
    const d = event?.data;
    switch (event?.type) {
        case FriendEventType.REQUEST:
        case FriendEventType.UNDO_REQUEST:
        case FriendEventType.REJECT_REQUEST:
            return String(d?.fromUid) === String(ownId) ? d?.toUid : d?.fromUid;
        case FriendEventType.ADD:
        case FriendEventType.REMOVE:
        case FriendEventType.BLOCK:
        case FriendEventType.UNBLOCK:
            return event.threadId;
        default:
            return null;
    }
}

/**
 * Đổi số ra uid cho một tài khoản. Kết quả `resolve`:
 * - {kind: "found", uid, name, avatar, source}
 * - {kind: "not_found" | "invalid", source}
 * - {kind: "limited", reason: paused | exhausted | gap, retryAt}
 * - {kind: "error", code, error}: lỗi khác của Zalo (code) hay mạng (code null); không ghi vào bảng.
 */
export class ZaloDirectory {
    /**
     * @param {object} deps
     * @param {ReturnType<typeof directoryConfig>} deps.config
     * @param {(raw: string) => string | null} deps.normalizePhone số -> "84..." hay null
     * @param {() => number} [deps.now]
     * @param {(ms: number) => Promise<void>} [deps.sleep]
     * @param {(account: string, text: string) => void} [deps.log]
     * @param {() => void} [deps.onChange] sau khi bảng / lượt đổi (lên lịch lưu file)
     */
    constructor({
        config,
        normalizePhone,
        load,
        now = Date.now,
        sleep = defaultSleep,
        log = () => {},
        onChange = null,
    }) {
        this.config = config;
        this.normalizePhone = normalizePhone;
        this.now = now;
        this.sleep = sleep;
        this.log = log;
        this.table = new DirectoryTable(config, { onChange });
        this.friends = new FriendsCache(config, {
            load,
            onLoaded: (account, list) => this.learnFriends(account, list),
        });
        this.status = new FriendStatusCache(config);
        this.inflight = new Map(); // `${account}:${phone}` -> Promise (hai lần tra cùng số cùng lúc: một lần gọi)
        this.sources = [
            { name: "table", lookup: (ctx) => this.#fromTable(ctx) },
            { name: "friends", lookup: (ctx) => this.#fromFriends(ctx) },
            { name: "zalo", lookup: (ctx) => this.#fromZalo(ctx) },
        ];
    }

    /** Thêm một nguồn tra `{name, lookup(ctx)}` (trả kết quả hay null để thử nguồn sau), mặc định trước findUser. */
    use(source, { before = "zalo" } = {}) {
        const i = this.sources.findIndex((s) => s.name === before);
        this.sources.splice(i < 0 ? this.sources.length : i, 0, source);
    }

    async resolve(api, account, raw, { purpose = DEFAULT_PURPOSE } = {}) {
        const phone = this.normalizePhone(raw);
        if (!phone) return { kind: "invalid", source: "input" };
        const key = `${account}:${phone}`;
        let pending = this.inflight.get(key);
        if (!pending) {
            pending = this.#run({ api, account, phone, purpose }).finally(() => this.inflight.delete(key));
            this.inflight.set(key, pending);
        }
        return pending;
    }

    async #run(ctx) {
        for (const source of this.sources) {
            const res = await source.lookup(ctx);
            if (res) return { ...res, source: res.source || source.name };
        }
        return { kind: "not_found", source: "none" };
    }

    #fromTable({ account, phone }) {
        const e = this.table.get(account, phone, this.now());
        if (!e) return null;
        return e.state === "found"
            ? {
                  kind: "found",
                  uid: e.uid,
                  name: e.name || "",
                  avatar: e.avatar || "",
                  globalId: e.globalId || "",
                  source: "table",
              }
            : { kind: e.state, source: "table" };
    }

    #fromFriends({ account, phone }) {
        const friends = this.friends.peek(account);
        const f = friends?.find((x) => x.phone && this.normalizePhone(x.phone) === phone);
        if (!f) return null;
        const hit = { kind: "found", uid: String(f.uid), name: f.name || "", avatar: f.avatar || "" };
        this.#remember(account, phone, hit, "friends");
        return hit;
    }

    async #fromZalo({ api, account, phone, purpose }) {
        const budget = this.table.budget(account);
        const slot = budget.reserve(purpose, this.now());
        this.table.touch();
        if (!slot.ok) return { kind: "limited", reason: slot.reason, retryAt: slot.retryAt };
        const wait = slot.at - this.now();
        if (wait > 0) await this.sleep(wait);
        let user;
        try {
            user = await api.findUser(phone);
        } catch (error) {
            if (isLimitError(error, this.config.limitCodes)) {
                const until = budget.pause(this.now(), error.code ?? null);
                this.table.touch();
                this.log(account, `Zalo giới hạn tìm số (mã ${error.code ?? "?"}): dừng tìm số tới ${iso(until)}.`);
                return { kind: "limited", reason: "paused", retryAt: until };
            }
            if (error instanceof ZaloApiError && error.code === INVALID_PHONE_CODE) {
                const res = { kind: "invalid" };
                this.#remember(account, phone, res, "zalo");
                return res;
            }
            const code = error instanceof ZaloApiError && error.code != null ? error.code : null;
            return { kind: "error", code, error: String(error?.message || error) };
        }
        // zca-js nuốt mã 216 (số không có Zalo) và trả dữ liệu rỗng.
        const res = user?.uid
            ? {
                  kind: "found",
                  uid: String(user.uid),
                  name: user.display_name || user.zalo_name || "",
                  avatar: user.avatar || "",
                  globalId: user.globalId ? String(user.globalId) : "",
              }
            : { kind: "not_found" };
        this.#remember(account, phone, res, "zalo");
        return res;
    }

    #remember(account, phone, res, source) {
        const entry =
            res.kind === "found"
                ? {
                      state: "found",
                      uid: res.uid,
                      name: res.name,
                      avatar: res.avatar,
                      globalId: res.globalId || "",
                      source,
                  }
                : { state: res.kind, source };
        this.table.put(account, phone, entry, this.now());
    }

    /** Số của bạn bè vào bảng (uid đã biết: lần sau gõ số của bạn bè không tốn lượt tìm). */
    learnFriends(account, friends) {
        const now = this.now();
        for (const f of friends) {
            const phone = f?.phone && this.normalizePhone(f.phone);
            if (!phone || !f.uid) continue;
            this.table.put(
                account,
                phone,
                { state: "found", uid: String(f.uid), name: f.name || "", avatar: f.avatar || "", source: "friends" },
                now,
            );
        }
    }

    /** Sự kiện bạn bè: trạng thái kết bạn đọc trước đó không còn đúng; danh sách bạn bè theo đó. */
    onFriendEvent(account, event, ownId) {
        const uid = friendEventUid(event, ownId);
        if (!uid) return;
        this.status.invalidate(account, String(uid));
        if (event.type === FriendEventType.ADD) this.friends.markStale(account);
        if (event.type === FriendEventType.REMOVE || event.type === FriendEventType.BLOCK)
            this.friends.remove(account, uid);
    }

    budget(account) {
        return this.table.budget(account).snapshot(this.now());
    }

    forget(account) {
        this.table.forget(account);
        this.friends.forget(account);
        this.status.forget(account);
    }

    toJSON() {
        return this.table.toJSON(this.now());
    }

    restore(data) {
        this.table.restore(data, this.now());
    }
}

/**
 * Kết quả `resolve` -> {status, body} cho `/resolve` của gateway. 404 giữ câu "Không tìm thấy…" (omi-api so tiền tố),
 * 429 khi đang giới hạn (omi-api coi 429 là bị giới hạn), kèm `code` và `retry_after` (ms epoch) cho giao diện.
 */
export function resolveReply(res) {
    switch (res.kind) {
        case "found":
            return {
                status: 200,
                body: { thread_id: res.uid, name: res.name, avatar: res.avatar, source: res.source },
            };
        case "not_found":
            return { status: 404, body: { code: "no_zalo", error: "Không tìm thấy tài khoản Zalo với số này." } };
        case "invalid":
            return { status: 400, body: { code: "invalid_phone", error: "Số điện thoại không hợp lệ." } };
        case "limited":
            return { status: 429, body: limitedBody(res) };
        default:
            return { status: 502, body: { code: res.code ?? null, error: res.error || "resolve failed" } };
    }
}

/** Thân lỗi khi chưa tìm số được (giới hạn của Zalo, hết lượt trong ngày, chờ giãn cách). */
export function limitedBody(res, extra = {}) {
    const error = {
        paused: "Zalo đang giới hạn tìm số của tài khoản này, thử lại sau.",
        exhausted: "Hết lượt tìm số Zalo hôm nay của tài khoản này.",
        gap: "Vừa tìm số xong, thử lại sau vài giây.",
    }[res.reason];
    const code = res.reason === "exhausted" ? "budget_exhausted" : "search_limited";
    return { ...extra, code, reason: res.reason, retry_after: res.retryAt, error };
}

function defaultSleep(ms) {
    return new Promise((resolve) => setTimeout(resolve, ms));
}

function iso(ms) {
    return new Date(ms).toISOString();
}
