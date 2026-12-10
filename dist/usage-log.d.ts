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
export type UsageOutcome = 'ok' | 'client_abort' | 'timeout' | 'upstream_error' | 'connection_error' | 'error';
export interface UsageLogEntry {
    v: 1;
    id: string;
    /** When the attempt started (gateway received the request). */
    ts: string;
    ts_end: string;
    port: number;
    /** Route name the client asked for. */
    model: string;
    provider: string;
    model_id: string;
    stream: boolean;
    outcome: UsageOutcome;
    /** Upstream HTTP status once a response arrived, else null. */
    status: number | null;
    duration_ms: number;
    /** SSE events forwarded to the client (streams only). */
    events?: number;
    /** Id of the upstream message, when one arrived. */
    message_id?: string;
    /** Model name as the upstream reported it, when it did. */
    response_model?: string;
    stop_reason?: string | null;
    /** Session the client tagged the request with (metadata.user_id), if any. */
    session_id?: string;
    /** Usage as it appeared on the wire; absent when none arrived. */
    usage?: Record<string, unknown>;
}
export declare class UsageLog {
    private readonly file;
    private readonly port;
    private readonly maxBytes;
    constructor(file: string, port: number, { maxBytes }?: {
        maxBytes?: number;
    });
    append(entry: Omit<UsageLogEntry, 'v' | 'id' | 'port' | 'duration_ms'>): void;
    /** Keep one previous generation (usage.1.jsonl) once the live file grows too large. */
    private rotateIfOversized;
}
/**
 * Claude Code tags each request with its session id in `metadata.user_id`:
 * current releases send a JSON object holding `session_id`, older ones a
 * `…_session_<uuid>` string.
 */
export declare function sessionIdOf(request: {
    metadata?: unknown;
}): string | undefined;
//# sourceMappingURL=usage-log.d.ts.map