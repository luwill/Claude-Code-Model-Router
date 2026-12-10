"use strict";
/**
 * Per-request usage journal ($CCMR_HOME/usage.jsonl): one JSON line for every
 * upstream attempt, whatever its outcome.
 *
 * GET /usage and `ccmr stats` reset on restart, drop the cache counters, and
 * never see requests that end early. The journal keeps all of it: an
 * accounting tool can match each line against what the client persisted (by
 * `message_id`) and bill the rest. Only counts, ids and timing are written —
 * never prompt or completion text.
 */
var __importDefault = (this && this.__importDefault) || function (mod) {
    return (mod && mod.__esModule) ? mod : { "default": mod };
};
Object.defineProperty(exports, "__esModule", { value: true });
exports.UsageLog = void 0;
exports.sessionIdOf = sessionIdOf;
const node_crypto_1 = __importDefault(require("node:crypto"));
const node_fs_1 = __importDefault(require("node:fs"));
const node_path_1 = __importDefault(require("node:path"));
const MAX_BYTES = 64 * 1024 * 1024;
class UsageLog {
    file;
    port;
    maxBytes;
    constructor(file, port, { maxBytes = MAX_BYTES } = {}) {
        this.file = file;
        this.port = port;
        this.maxBytes = maxBytes;
        try {
            node_fs_1.default.mkdirSync(node_path_1.default.dirname(file), { recursive: true });
        }
        catch {
            // An unusable location must not keep the gateway from starting.
        }
    }
    append(entry) {
        const line = {
            v: 1,
            id: node_crypto_1.default.randomUUID(),
            port: this.port,
            duration_ms: Math.max(0, Date.parse(entry.ts_end) - Date.parse(entry.ts)),
            ...entry,
        };
        try {
            this.rotateIfOversized();
            node_fs_1.default.appendFileSync(this.file, JSON.stringify(line) + '\n', { mode: 0o600 });
        }
        catch {
            // The journal is an accounting aid; it must never fail a request.
        }
    }
    /** Keep one previous generation (usage.1.jsonl) once the live file grows too large. */
    rotateIfOversized() {
        try {
            if (node_fs_1.default.statSync(this.file).size < this.maxBytes)
                return;
            node_fs_1.default.renameSync(this.file, this.file.replace(/(\.jsonl)?$/, '.1.jsonl'));
        }
        catch {
            // Unreadable, already rotated by a sibling gateway, or on a read-only disk: keep appending.
        }
    }
}
exports.UsageLog = UsageLog;
const UUID = /[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}/i;
/**
 * Claude Code tags each request with its session id in `metadata.user_id`:
 * current releases send a JSON object holding `session_id`, older ones a
 * `…_session_<uuid>` string.
 */
function sessionIdOf(request) {
    let userId = request.metadata?.user_id;
    if (typeof userId === 'string') {
        try {
            userId = JSON.parse(userId);
        }
        catch {
            // Not JSON: the plain-string format.
        }
    }
    const tagged = userId && typeof userId === 'object' ? userId.session_id : userId;
    if (typeof tagged !== 'string')
        return undefined;
    return /_session_([0-9a-f-]{36})/i.exec(tagged)?.[1] ?? UUID.exec(tagged)?.[0];
}
//# sourceMappingURL=usage-log.js.map