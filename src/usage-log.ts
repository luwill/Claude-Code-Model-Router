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

import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

export type UsageOutcome =
  | 'ok' // upstream response delivered in full
  | 'client_abort' // client disconnected before the response completed
  | 'timeout' // gateway timeout: connect limit or idle watchdog
  | 'upstream_error' // non-2xx from upstream
  | 'connection_error' // upstream unreachable
  | 'error'; // anything else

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

const MAX_BYTES = 64 * 1024 * 1024;

export class UsageLog {
  private readonly maxBytes: number;

  constructor(
    private readonly file: string,
    private readonly port: number,
    { maxBytes = MAX_BYTES }: { maxBytes?: number } = {}
  ) {
    this.maxBytes = maxBytes;
    try {
      fs.mkdirSync(path.dirname(file), { recursive: true });
    } catch {
      // An unusable location must not keep the gateway from starting.
    }
  }

  append(entry: Omit<UsageLogEntry, 'v' | 'id' | 'port' | 'duration_ms'>): void {
    const line: UsageLogEntry = {
      v: 1,
      id: crypto.randomUUID(),
      port: this.port,
      duration_ms: Math.max(0, Date.parse(entry.ts_end) - Date.parse(entry.ts)),
      ...entry,
    };
    try {
      this.rotateIfOversized();
      fs.appendFileSync(this.file, JSON.stringify(line) + '\n', { mode: 0o600 });
    } catch {
      // The journal is an accounting aid; it must never fail a request.
    }
  }

  /** Keep one previous generation (usage.1.jsonl) once the live file grows too large. */
  private rotateIfOversized(): void {
    try {
      if (fs.statSync(this.file).size < this.maxBytes) return;
      fs.renameSync(this.file, this.file.replace(/(\.jsonl)?$/, '.1.jsonl'));
    } catch {
      // Unreadable, already rotated by a sibling gateway, or on a read-only disk: keep appending.
    }
  }
}

const UUID = /[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}/i;

/**
 * Claude Code tags each request with its session id in `metadata.user_id`:
 * current releases send a JSON object holding `session_id`, older ones a
 * `…_session_<uuid>` string.
 */
export function sessionIdOf(request: { metadata?: unknown }): string | undefined {
  let userId = (request.metadata as { user_id?: unknown } | undefined)?.user_id;
  if (typeof userId === 'string') {
    try {
      userId = JSON.parse(userId);
    } catch {
      // Not JSON: the plain-string format.
    }
  }
  const tagged =
    userId && typeof userId === 'object' ? (userId as { session_id?: unknown }).session_id : userId;
  if (typeof tagged !== 'string') return undefined;
  return /_session_([0-9a-f-]{36})/i.exec(tagged)?.[1] ?? UUID.exec(tagged)?.[0];
}
