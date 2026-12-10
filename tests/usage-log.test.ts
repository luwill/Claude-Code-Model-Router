/**
 * Tests for the per-request usage journal: every upstream attempt is one
 * JSON line with the usage seen on the wire, including requests that end
 * early (client abort, timeout) and attempts that fail over.
 */

import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { ConfigManager } from '../src/config.js';
import { createServer } from '../src/server.js';
import { UsageLog, sessionIdOf, type UsageLogEntry } from '../src/usage-log.js';

const cleanups: Array<() => void> = [];
const SESSION = '11111111-2222-3333-4444-555555555555';

afterAll(() => {
  delete process.env.JOURNAL_TEST_KEY;
  for (const cleanup of cleanups.splice(0)) cleanup();
});

const listen = (server: http.Server): Promise<number> =>
  new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => resolve((server.address() as AddressInfo).port));
  });

const START = (id: string) =>
  'event: message_start\n' +
  `data: ${JSON.stringify({
    type: 'message_start',
    message: {
      id,
      type: 'message',
      role: 'assistant',
      model: 'journal-reported',
      content: [],
      stop_reason: null,
      usage: {
        input_tokens: 12,
        cache_creation_input_tokens: 3,
        cache_read_input_tokens: 400,
        output_tokens: 1,
      },
    },
  })}\n\n`;
const DELTA =
  'event: message_delta\n' +
  'data: {"type":"message_delta","delta":{"stop_reason":"tool_use"},"usage":{"output_tokens":77}}\n\n';
const STOP = 'event: message_stop\ndata: {"type":"message_stop"}\n\n';

const PLAIN = {
  id: 'msg_plain_1',
  type: 'message',
  role: 'assistant',
  content: [{ type: 'text', text: 'ok' }],
  model: 'journal-reported',
  stop_reason: 'end_turn',
  stop_sequence: null,
  usage: { input_tokens: 100, output_tokens: 50, cache_read_input_tokens: 900 },
};

describe('UsageLog unit', () => {
  const entry = {
    ts: '2026-12-09T14:00:00.000Z',
    ts_end: '2026-12-09T14:00:02.500Z',
    model: 'm',
    provider: 'custom',
    model_id: 'm-1',
    stream: true,
    outcome: 'ok' as const,
    status: 200,
  };

  it('appends one JSON line per entry; id, port and duration come from the log', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ccmr-journal-unit-'));
    cleanups.push(() => fs.rmSync(dir, { recursive: true, force: true }));
    const file = path.join(dir, 'nested', 'usage.jsonl');
    const log = new UsageLog(file, 8080);

    log.append(entry);
    log.append({ ...entry, ts_end: '2026-12-09T14:00:03.100Z', stream: false, outcome: 'upstream_error', status: 429 });

    const lines = fs.readFileSync(file, 'utf8').split('\n').filter(Boolean);
    expect(lines).toHaveLength(2);
    const [first, second] = lines.map((line) => JSON.parse(line) as UsageLogEntry);
    expect(first).toMatchObject({ v: 1, port: 8080, duration_ms: 2500, outcome: 'ok' });
    expect(first.id).toMatch(/^[0-9a-f-]{36}$/);
    expect(second).toMatchObject({ duration_ms: 3100, outcome: 'upstream_error', status: 429 });
    expect(second.id).not.toBe(first.id);
  });

  it('rotates to usage.1.jsonl once the live file passes the size cap', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ccmr-journal-rotate-'));
    cleanups.push(() => fs.rmSync(dir, { recursive: true, force: true }));
    const file = path.join(dir, 'usage.jsonl');
    const log = new UsageLog(file, 8080, { maxBytes: 400 });

    log.append(entry);
    log.append(entry);
    log.append(entry);

    const count = (name: string) =>
      fs.readFileSync(path.join(dir, name), 'utf8').split('\n').filter(Boolean).length;
    expect(count('usage.jsonl')).toBe(1); // rotated before the third append
    expect(count('usage.1.jsonl')).toBe(2);
  });

  it('swallows write errors: the journal must never fail a request', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ccmr-journal-readonly-'));
    cleanups.push(() => fs.rmSync(dir, { recursive: true, force: true }));
    const blocker = path.join(dir, 'not-a-dir');
    fs.writeFileSync(blocker, 'file');
    const log = new UsageLog(path.join(blocker, 'usage.jsonl'), 8080);

    expect(() => log.append(entry)).not.toThrow();
  });

  it('reads the session uuid out of metadata.user_id', () => {
    // Current releases send a JSON object; older ones a `…_session_<uuid>` string.
    const tagged = JSON.stringify({
      device_id: 'a1b2'.repeat(16),
      account_uuid: '',
      session_id: SESSION,
    });
    expect(sessionIdOf({ metadata: { user_id: tagged } })).toBe(SESSION);
    expect(sessionIdOf({ metadata: { user_id: `user_9f3_account_${SESSION}_session_${SESSION}` } })).toBe(SESSION);
    expect(sessionIdOf({ metadata: { user_id: `user_9f3_account__session_${SESSION}` } })).toBe(SESSION);
    expect(sessionIdOf({ metadata: { user_id: 'user_9f3' } })).toBeUndefined();
    expect(
      sessionIdOf({ metadata: { user_id: JSON.stringify({ device_id: 'd', session_id: '' }) } })
    ).toBeUndefined();
    expect(sessionIdOf({ metadata: { user_id: 42 } })).toBeUndefined();
    expect(sessionIdOf({})).toBeUndefined();
  });
});

describe('usage journal (HTTP)', () => {
  let upstreamPort: number;

  beforeAll(async () => {
    process.env.JOURNAL_TEST_KEY = 'sk-journal';
    // One upstream; behaviour follows the model id the gateway forwards.
    const upstream = http.createServer((req, res) => {
      let raw = '';
      req.on('data', (c) => (raw += c));
      req.on('end', () => {
        const body = JSON.parse(raw) as { model: string; stream?: boolean };
        if (body.model === 'fail-001') {
          res.writeHead(429, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: { type: 'rate_limit', message: 'quota' } }));
          return;
        }
        if (body.model === 'hang-001') {
          if (body.stream) {
            res.writeHead(200, { 'Content-Type': 'text/event-stream' });
            res.write(START('msg_stream_1')); // then silence
          }
          return;
        }
        if (body.stream) {
          res.writeHead(200, { 'Content-Type': 'text/event-stream' });
          res.write(START('msg_stream_1'));
          res.write(DELTA);
          res.end(STOP);
        } else {
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify(PLAIN));
        }
      });
    });
    upstreamPort = await listen(upstream);
    cleanups.push(() => upstream.close());
  });

  /**
   * Fresh gateway + journal per test. `journal: false` starts the way tests
   * and the VSCode extension do, without a usage log.
   */
  async function startGateway(
    { port = upstreamPort, journal = true }: { port?: number; journal?: boolean } = {}
  ): Promise<{ base: string; entries: () => UsageLogEntry[]; file: string }> {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ccmr-journal-'));
    cleanups.push(() => fs.rmSync(dir, { recursive: true, force: true }));
    const file = path.join(dir, 'usage.jsonl');
    const config = path.join(dir, 'models.yaml');
    fs.writeFileSync(
      config,
      `
default_model: journal-v1
gateway:
  timeout: 0.2
providers:
  journal:
    display_name: Journal Model
    provider: custom
    base_url: http://127.0.0.1:${port}
    api_key_env: JOURNAL_TEST_KEY
    default_variant: v1
    variants:
      v1:
        display_name: "Journal V1"
        model_id: ok-001
      fail:
        display_name: "Journal Failing"
        model_id: fail-001
        fallback: [journal-ok]
      hang:
        display_name: "Journal Hanging"
        model_id: hang-001
      ok:
        display_name: "Journal Backup"
        model_id: ok-001
`
    );
    const app = createServer(new ConfigManager(config), {
      usageLog: journal ? new UsageLog(file, 8080) : undefined,
    });
    const server = http.createServer(app);
    const gwPort = await listen(server);
    cleanups.push(() => server.close());
    return {
      base: `http://127.0.0.1:${gwPort}`,
      file,
      entries: () =>
        fs.existsSync(file)
          ? fs.readFileSync(file, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l) as UsageLogEntry)
          : [],
    };
  }

  const post = (base: string, body: Record<string, unknown>, signal?: AbortSignal) =>
    fetch(`${base}/v1/messages`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        model: 'journal-v1',
        max_tokens: 16,
        // The shape Claude Code sends today.
        metadata: { user_id: JSON.stringify({ device_id: 'a1b2'.repeat(16), account_uuid: '', session_id: SESSION }) },
        messages: [{ role: 'user', content: 'hi' }],
        ...body,
      }),
      signal,
    });

  async function until(condition: () => boolean): Promise<void> {
    for (let i = 0; i < 100; i++) {
      if (condition()) return;
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
  }

  it('records a non-streaming response with its whole usage object and session id', async () => {
    const gw = await startGateway();
    const res = await post(gw.base, {});
    expect(res.status).toBe(200);

    expect(gw.entries()).toHaveLength(1);
    const [entry] = gw.entries();
    expect(entry).toMatchObject({
      v: 1,
      port: 8080,
      model: 'journal-v1',
      provider: 'journal',
      model_id: 'ok-001',
      stream: false,
      outcome: 'ok',
      status: 200,
      message_id: 'msg_plain_1',
      response_model: 'journal-reported',
      stop_reason: 'end_turn',
      session_id: SESSION,
      usage: { input_tokens: 100, output_tokens: 50, cache_read_input_tokens: 900 },
    });
    expect(entry.id).toMatch(/^[0-9a-f-]{36}$/);
    expect(entry.duration_ms).toBeGreaterThanOrEqual(0);
  });

  it('records a streamed response with message_start usage overlaid by message_delta', async () => {
    const gw = await startGateway();
    const res = await post(gw.base, { stream: true });
    await res.text();

    expect(gw.entries()).toHaveLength(1);
    expect(gw.entries()[0]).toMatchObject({
      stream: true,
      outcome: 'ok',
      status: 200,
      events: 3,
      message_id: 'msg_stream_1',
      response_model: 'journal-reported',
      stop_reason: 'tool_use',
      usage: {
        input_tokens: 12,
        cache_creation_input_tokens: 3,
        cache_read_input_tokens: 400,
        output_tokens: 77,
      },
    });
  });

  it('records a client abort with the usage received before it', async () => {
    const gw = await startGateway();
    const controller = new AbortController();
    const res = await post(gw.base, { stream: true, model: 'journal-hang' }, controller.signal);
    const reader = res.body!.getReader();
    await reader.read(); // message_start
    controller.abort();
    await until(() => gw.entries().length === 1);

    expect(gw.entries()[0]).toMatchObject({
      stream: true,
      outcome: 'client_abort',
      status: 200,
      message_id: 'msg_stream_1',
      usage: { input_tokens: 12, cache_creation_input_tokens: 3, cache_read_input_tokens: 400, output_tokens: 1 },
    });
  });

  it('records idle and connect timeouts, keeping whatever usage had arrived', async () => {
    const gw = await startGateway();
    const streamed = await post(gw.base, { stream: true, model: 'journal-hang' });
    expect(await streamed.text()).toContain('timeout_error'); // idle watchdog
    const plain = await post(gw.base, { model: 'journal-hang' });
    expect(plain.status).toBe(504); // connect limit

    expect(gw.entries()).toHaveLength(2);
    const [first, second] = gw.entries();
    expect(first).toMatchObject({
      stream: true,
      outcome: 'timeout',
      status: 200,
      message_id: 'msg_stream_1',
      usage: { input_tokens: 12, cache_read_input_tokens: 400, output_tokens: 1 },
    });
    expect(second).toMatchObject({ stream: false, outcome: 'timeout', status: null });
    expect(second.usage).toBeUndefined();
  });

  it('records upstream errors without usage, once per failover attempt', async () => {
    const gw = await startGateway();
    for (const stream of [false, true]) {
      const res = await post(gw.base, { model: 'journal-fail', stream });
      expect(res.status).toBe(200); // served by the fallback
      if (stream) await res.text();
    }

    const shape = gw.entries().map((e) => [e.model, e.model_id, e.stream, e.outcome, e.status]);
    expect(shape).toEqual([
      ['journal-fail', 'fail-001', false, 'upstream_error', 429],
      ['journal-ok', 'ok-001', false, 'ok', 200],
      ['journal-fail', 'fail-001', true, 'upstream_error', 429],
      ['journal-ok', 'ok-001', true, 'ok', 200],
    ]);
    expect(gw.entries()[0].usage).toBeUndefined();
    expect(gw.entries()[1].usage).toEqual(PLAIN.usage);
  });

  it('records an unreachable upstream as connection_error', async () => {
    const probe = http.createServer();
    const closedPort = await new Promise<number>((resolve) =>
      probe.listen(0, '127.0.0.1', () => {
        const { port } = probe.address() as AddressInfo;
        probe.close(() => resolve(port));
      })
    );
    const gw = await startGateway({ port: closedPort });

    const plain = await post(gw.base, {});
    expect(plain.status).toBe(502);
    const streamed = await post(gw.base, { stream: true });
    expect(await streamed.text()).toContain('connection_error');

    expect(gw.entries().map((e) => [e.stream, e.outcome, e.status, e.usage])).toEqual([
      [false, 'connection_error', null, undefined],
      [true, 'connection_error', null, undefined],
    ]);
  });

  it('journals nothing for requests refused before an upstream is contacted', async () => {
    const gw = await startGateway();
    const res = await post(gw.base, { model: 'no-such-model' });
    expect(res.status).toBe(400);

    expect(gw.entries()).toHaveLength(0);
  });

  it('stays off for servers started without a journal', async () => {
    const gw = await startGateway({ journal: false });
    const res = await post(gw.base, { stream: true });
    await res.text();

    expect(fs.existsSync(gw.file)).toBe(false);
  });
});
