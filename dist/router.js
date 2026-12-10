"use strict";
/**
 * Request routing and forwarding logic
 */
Object.defineProperty(exports, "__esModule", { value: true });
exports.ModelRouter = exports.RouterError = void 0;
const usage_log_js_1 = require("./usage-log.js");
const logging_js_1 = require("./logging.js");
const openai_chat_js_1 = require("./openai-chat.js");
const openai_chat_stream_js_1 = require("./openai-chat-stream.js");
class RouterError extends Error {
    statusCode;
    errorType;
    constructor(message, statusCode = 500, errorType = 'router_error') {
        super(message);
        this.name = 'RouterError';
        this.statusCode = statusCode;
        this.errorType = errorType;
    }
    toErrorResponse() {
        return {
            type: 'error',
            error: {
                type: this.errorType,
                message: this.message,
            },
        };
    }
}
exports.RouterError = RouterError;
/** Upstream failures worth retrying on a fallback model. */
function isRetryable(error) {
    return (error.errorType === 'connection_error' ||
        error.errorType === 'timeout_error' ||
        error.statusCode === 429 ||
        error.statusCode >= 500);
}
function parseUpstreamErrorMessage(errorText) {
    try {
        const errorJson = JSON.parse(errorText);
        return errorJson.error?.message || errorText;
    }
    catch {
        return errorText;
    }
}
/** "(get a key: <console>)" when the provider documents a console, else "". */
function consoleUrlClause(config) {
    return config.console_url ? ` (get a key: ${config.console_url})` : '';
}
/**
 * C2: what a user does about a rejected or missing key, in one line —
 * check the env var, where to get a key, and the command that verifies it.
 * Key rot is the top real-world failure (see the UX audit), so the 401 the
 * user hits mid-session must route them to `ccmr doctor` immediately.
 */
function keyFixHint(name, config) {
    return (`Check ${config.api_key_env} in .env${consoleUrlClause(config)}, ` +
        `then verify with: ccmr doctor ${name}`);
}
function isOpenAIChat(config) {
    return config.api_format === 'openai_chat';
}
function linkAbortSignal(controller, signal) {
    if (!signal) {
        return () => undefined;
    }
    const abort = () => controller.abort(signal.reason);
    if (signal.aborted) {
        abort();
    }
    else {
        signal.addEventListener('abort', abort, { once: true });
    }
    return () => signal.removeEventListener('abort', abort);
}
/** Journal classification of a failed attempt. */
function outcomeOf(error) {
    switch (error.errorType) {
        case 'request_aborted':
            return 'client_abort';
        case 'timeout_error':
            return 'timeout';
        case 'connection_error':
            return 'connection_error';
        case 'api_error':
            return 'upstream_error';
        default:
            return 'error';
    }
}
class ModelRouter {
    configManager;
    usageTracker;
    usageLog;
    constructor(configManager, usageTracker, usageLog) {
        this.configManager = configManager;
        this.usageTracker = usageTracker;
        this.usageLog = usageLog;
    }
    /**
     * One journal line per upstream attempt, whatever its outcome. Requests the
     * gateway rejects before reaching an upstream (unknown model, bad body) are
     * never billed and never journaled.
     */
    journal(route, request, startedAt, info) {
        this.usageLog?.append({
            ts: new Date(startedAt).toISOString(),
            ts_end: new Date().toISOString(),
            model: route.name,
            provider: route.config.provider_key ?? route.config.provider,
            model_id: route.config.model_id,
            session_id: (0, usage_log_js_1.sessionIdOf)(request),
            ...info,
        });
    }
    isLoggingEnabled() {
        return (0, logging_js_1.isInfoLoggingEnabled)(this.configManager.getConfig().gateway);
    }
    resolveRoute(modelName) {
        const resolvedName = this.configManager.resolveModelName(modelName);
        const modelConfig = this.configManager.getModel(resolvedName);
        if (!modelConfig) {
            const availableModels = Object.keys(this.configManager.getConfig().models).join(', ');
            throw new RouterError(`Model '${modelName}' not found. Available models: ${availableModels}`, 400, 'invalid_model');
        }
        const apiKey = this.configManager.getApiKey(resolvedName);
        if (!apiKey) {
            // C2: the error is the product — name the exact env var, where to get
            // a key, and how to verify, so the user can act without reading docs.
            throw new RouterError(`API key not configured for model '${modelConfig.display_name}'. ` +
                `Set ${modelConfig.api_key_env} in .env${consoleUrlClause(modelConfig)}, ` +
                `then verify with: ccmr doctor ${resolvedName}`, 401, 'authentication_error');
        }
        return {
            name: resolvedName,
            config: modelConfig,
            apiKey,
        };
    }
    /**
     * The primary model followed by its configured fallbacks (aliases
     * resolved, duplicates removed). Fallbacks are one level deep by design:
     * a fallback's own fallback list is ignored, so chains cannot cycle.
     */
    buildChain(modelName) {
        const primary = this.configManager.resolveModelName(modelName);
        const chain = [primary];
        const fallbacks = this.configManager.getModel(primary)?.fallback ?? [];
        for (const fallback of fallbacks) {
            const resolved = this.configManager.resolveModelName(fallback);
            if (!chain.includes(resolved)) {
                chain.push(resolved);
            }
        }
        return chain;
    }
    buildHeaders(route, originalHeaders) {
        // OpenAI-compatible endpoints authenticate with a Bearer token by convention.
        const authHeader = route.config.auth_header || (isOpenAIChat(route.config) ? 'Authorization' : 'x-api-key');
        const authType = route.config.auth_type || (authHeader.toLowerCase() === 'authorization' ? 'bearer' : 'api_key');
        const authValue = authType === 'bearer' ? `Bearer ${route.apiKey}` : route.apiKey;
        const headers = {
            'Content-Type': 'application/json',
            Accept: 'application/json',
            [authHeader]: authValue,
        };
        // Add Anthropic-specific headers for Anthropic provider
        if (route.config.provider === 'anthropic') {
            headers['anthropic-version'] = '2023-06-01';
            if (originalHeaders['anthropic-beta']) {
                headers['anthropic-beta'] = originalHeaders['anthropic-beta'];
            }
        }
        return headers;
    }
    /**
     * The body actually sent upstream: the Anthropic body, translated to
     * OpenAI Chat Completions for `api_format: openai_chat` providers.
     */
    buildUpstreamBody(request, modelConfig, stream) {
        const body = this.buildRequestBody(request, modelConfig);
        body.stream = stream;
        return isOpenAIChat(modelConfig) ? (0, openai_chat_js_1.anthropicToOpenAIChat)(body) : body;
    }
    buildRequestBody(request, modelConfig) {
        const body = { ...request };
        // Replace model name with actual model ID
        body.model = modelConfig.model_id;
        // Cap max_tokens if exceeds model limit
        const maxTokens = modelConfig.max_tokens || 8192;
        if (body.max_tokens && body.max_tokens > maxTokens) {
            body.max_tokens = maxTokens;
        }
        this.normalizeProviderRequestBody(body, modelConfig);
        return body;
    }
    validateCapabilities(route, request) {
        if (request.stream && route.config.supports_streaming === false) {
            throw new RouterError(`Model '${route.name}' does not support streaming`, 400, 'unsupported_feature');
        }
        if (request.tools && request.tools.length > 0 && route.config.supports_tools === false) {
            throw new RouterError(`Model '${route.name}' does not support tools`, 400, 'unsupported_feature');
        }
    }
    normalizeProviderRequestBody(body, modelConfig) {
        if (modelConfig.provider === 'deepseek') {
            this.normalizeDeepSeekRequestBody(body);
        }
    }
    normalizeDeepSeekRequestBody(body) {
        // DeepSeek documents Anthropic `metadata` as ignored, but the endpoint can still
        // reject Claude Code session metadata when `user_id` contains unsupported chars.
        delete body.metadata;
        delete body.user_id;
    }
    buildUrl(modelConfig, endpoint = '/v1/messages') {
        if (isOpenAIChat(modelConfig) && endpoint === '/v1/messages') {
            return (0, openai_chat_js_1.openAIChatUrl)(modelConfig.base_url);
        }
        const baseUrl = modelConfig.base_url.replace(/\/$/, '');
        const normalizedEndpoint = endpoint.startsWith('/') ? endpoint : `/${endpoint}`;
        return `${baseUrl}${normalizedEndpoint}`;
    }
    async forwardRequest(request, originalHeaders, signal, onRoute) {
        const chain = this.buildChain(request.model);
        let lastError = null;
        for (let i = 0; i < chain.length; i++) {
            let route;
            try {
                route = this.resolveRoute(chain[i]);
            }
            catch (error) {
                if (i === 0) {
                    // Primary resolution failures are client misconfiguration - no failover
                    throw error;
                }
                continue; // Skip fallbacks that are unknown or missing a key
            }
            const startedAt = Date.now();
            try {
                const response = await this.attemptRequest(route, request, originalHeaders, signal);
                onRoute?.(route);
                this.usageTracker?.record(route.name, response.usage ?? {});
                this.journal(route, request, startedAt, {
                    stream: false,
                    outcome: 'ok',
                    status: 200,
                    usage: { ...response.usage },
                    message_id: response.id,
                    response_model: response.model,
                    stop_reason: response.stop_reason,
                });
                if (this.isLoggingEnabled()) {
                    console.log(`[${route.config.display_name}] Request completed | ` +
                        `Input: ${response.usage?.input_tokens ?? 'N/A'} | ` +
                        `Output: ${response.usage?.output_tokens ?? 'N/A'}`);
                }
                return response;
            }
            catch (error) {
                const routerError = error instanceof RouterError
                    ? error
                    : new RouterError('Unknown error occurred', 500, 'internal_error');
                // unsupported_feature is refused before any upstream is contacted
                if (routerError.errorType !== 'unsupported_feature') {
                    this.journal(route, request, startedAt, {
                        stream: false,
                        outcome: outcomeOf(routerError),
                        status: routerError.errorType === 'api_error' ? routerError.statusCode : null,
                    });
                }
                if (routerError.errorType === 'request_aborted') {
                    // The client is gone: not a model failure, so no failover and no
                    // error counters - the /usage stats must reflect upstream health.
                    throw routerError;
                }
                this.usageTracker?.recordError(route.name);
                lastError = routerError;
                const hasMoreCandidates = i < chain.length - 1;
                if (isRetryable(routerError) && hasMoreCandidates) {
                    if (this.isLoggingEnabled()) {
                        console.log(`[failover] ${route.name} failed (${routerError.message}), trying ${chain[i + 1]}`);
                    }
                    continue;
                }
                throw routerError;
            }
        }
        throw lastError ?? new RouterError('No usable model in fallback chain', 500, 'internal_error');
    }
    async attemptRequest(route, request, originalHeaders, signal) {
        this.validateCapabilities(route, request);
        const headers = this.buildHeaders(route, originalHeaders);
        const body = this.buildUpstreamBody(request, route.config, false);
        const url = this.buildUrl(route.config);
        const timeout = this.configManager.getConfig().gateway.timeout * 1000;
        const controller = new AbortController();
        const unlinkAbort = linkAbortSignal(controller, signal);
        const timeoutId = setTimeout(() => controller.abort(), timeout);
        try {
            const response = await fetch(url, {
                method: 'POST',
                headers,
                body: JSON.stringify(body),
                signal: controller.signal,
            });
            if (!response.ok) {
                const errorText = await response.text();
                const upstreamMessage = `Upstream API error (${route.config.provider}): ${parseUpstreamErrorMessage(errorText)}`;
                throw new RouterError(response.status === 401 || response.status === 403
                    ? `${upstreamMessage} — key rejected. ${keyFixHint(route.name, route.config)}`
                    : upstreamMessage, response.status, 'api_error');
            }
            const payload = await response.json();
            return isOpenAIChat(route.config)
                ? (0, openai_chat_js_1.openAIChatToAnthropic)(payload, route.config.model_id)
                : payload;
        }
        catch (error) {
            if (error instanceof RouterError) {
                throw error;
            }
            // abort(reason) rejects fetch with the caller's reason, whose name is
            // NOT 'AbortError' - a client disconnect must be classified by the
            // signal, or it masquerades as a retryable connection error.
            if (signal?.aborted) {
                throw new RouterError('Client disconnected', 499, 'request_aborted');
            }
            if (error instanceof Error) {
                if (error.name === 'AbortError') {
                    throw new RouterError(`Request timed out after ${timeout / 1000}s`, 504, 'timeout_error');
                }
                throw new RouterError(`Connection error: ${error.message}`, 502, 'connection_error');
            }
            throw new RouterError('Unknown error occurred', 500, 'internal_error');
        }
        finally {
            clearTimeout(timeoutId);
            unlinkAbort();
        }
    }
    async forwardCountTokens(request, originalHeaders, signal) {
        const route = this.resolveRoute(request.model);
        if (isOpenAIChat(route.config)) {
            // Chat Completions has no token-counting endpoint; Claude Code falls
            // back to its own estimate when this fails.
            throw new RouterError(`Token counting is not available for OpenAI-compatible model '${route.name}'`, 404, 'not_found_error');
        }
        this.validateCapabilities(route, { ...request, stream: false });
        const headers = this.buildHeaders(route, originalHeaders);
        const body = this.buildRequestBody(request, route.config);
        delete body.stream;
        const url = this.buildUrl(route.config, '/v1/messages/count_tokens');
        const timeout = this.configManager.getConfig().gateway.timeout * 1000;
        const controller = new AbortController();
        const unlinkAbort = linkAbortSignal(controller, signal);
        const timeoutId = setTimeout(() => controller.abort(), timeout);
        try {
            const response = await fetch(url, {
                method: 'POST',
                headers,
                body: JSON.stringify(body),
                signal: controller.signal,
            });
            if (!response.ok) {
                const errorText = await response.text();
                const upstreamMessage = `Upstream API error (${route.config.provider}): ${parseUpstreamErrorMessage(errorText)}`;
                throw new RouterError(response.status === 401 || response.status === 403
                    ? `${upstreamMessage} — key rejected. ${keyFixHint(route.name, route.config)}`
                    : upstreamMessage, response.status, 'api_error');
            }
            return (await response.json());
        }
        catch (error) {
            if (error instanceof RouterError)
                throw error;
            // See attemptRequest: a client abort carries a custom reason, so it
            // must be classified by the signal rather than the error name.
            if (signal?.aborted) {
                throw new RouterError('Client disconnected', 499, 'request_aborted');
            }
            if (error instanceof Error && error.name === 'AbortError') {
                throw new RouterError(`Request timed out after ${timeout / 1000}s`, 504, 'timeout_error');
            }
            throw new RouterError(`Connection error: ${error instanceof Error ? error.message : 'Unknown error'}`, 502, 'connection_error');
        }
        finally {
            clearTimeout(timeoutId);
            unlinkAbort();
        }
    }
    async *forwardStream(request, originalHeaders, signal) {
        const chain = this.buildChain(request.model);
        const timeout = this.configManager.getConfig().gateway.timeout * 1000;
        let lastError = null;
        for (let i = 0; i < chain.length; i++) {
            if (signal?.aborted) {
                return;
            }
            let route;
            try {
                route = this.resolveRoute(chain[i]);
            }
            catch (error) {
                if (i === 0) {
                    const routerError = error instanceof RouterError
                        ? error
                        : new RouterError('Unknown error occurred', 500, 'internal_error');
                    yield this.formatErrorEvent(routerError.errorType, routerError.message);
                    return;
                }
                continue;
            }
            const headers = this.buildHeaders(route, originalHeaders);
            let body;
            try {
                this.validateCapabilities(route, request);
                body = this.buildUpstreamBody(request, route.config, true);
            }
            catch (error) {
                const routerError = error instanceof RouterError
                    ? error
                    : new RouterError('Unknown error occurred', 500, 'internal_error');
                yield this.formatErrorEvent(routerError.errorType, routerError.message);
                return;
            }
            const url = this.buildUrl(route.config);
            headers.Accept = 'text/event-stream';
            const startedAt = Date.now();
            const controller = new AbortController();
            const unlinkAbort = linkAbortSignal(controller, signal);
            const connectTimer = setTimeout(() => controller.abort(), timeout);
            let response;
            try {
                response = await fetch(url, {
                    method: 'POST',
                    headers,
                    body: JSON.stringify(body),
                    signal: controller.signal,
                });
            }
            catch (error) {
                clearTimeout(connectTimer);
                unlinkAbort();
                if (signal?.aborted) {
                    // Client disconnect, not a model failure: no error counters.
                    this.journal(route, request, startedAt, { stream: true, outcome: 'client_abort', status: null });
                    return;
                }
                const routerError = error instanceof Error && error.name === 'AbortError'
                    ? new RouterError(`Request timed out after ${timeout / 1000}s`, 504, 'timeout_error')
                    : new RouterError(`Connection error: ${error instanceof Error ? error.message : 'Unknown error'}`, 502, 'connection_error');
                this.journal(route, request, startedAt, {
                    stream: true,
                    outcome: outcomeOf(routerError),
                    status: null,
                });
                this.usageTracker?.recordError(route.name);
                lastError = routerError;
                if (i < chain.length - 1) {
                    this.logFailover(route.name, routerError.message, chain[i + 1]);
                    continue;
                }
                yield this.formatErrorEvent(routerError.errorType, routerError.message);
                return;
            }
            clearTimeout(connectTimer);
            if (!response.ok) {
                let errorText;
                try {
                    errorText = await response.text();
                }
                finally {
                    unlinkAbort();
                }
                // Same shape as the non-streaming paths: vendor text verbatim, and
                // on 401/403 the key-fix hint — Claude Code sessions stream by
                // default, so this is where a dead key actually surfaces (audit H2).
                const upstreamMessage = `Upstream API error (${route.config.provider}): ${parseUpstreamErrorMessage(errorText)}`;
                const routerError = new RouterError(response.status === 401 || response.status === 403
                    ? `${upstreamMessage} — key rejected. ${keyFixHint(route.name, route.config)}`
                    : upstreamMessage, response.status, 'api_error');
                this.journal(route, request, startedAt, {
                    stream: true,
                    outcome: 'upstream_error',
                    status: response.status,
                });
                this.usageTracker?.recordError(route.name);
                lastError = routerError;
                if (isRetryable(routerError) && i < chain.length - 1) {
                    this.logFailover(route.name, routerError.message, chain[i + 1]);
                    continue;
                }
                yield this.formatErrorEvent('api_error', routerError.message);
                return;
            }
            // Connected: stream the body. No failover past this point - the
            // client may already have received partial output.
            try {
                yield* this.streamBody(route, response, controller, timeout, signal, {
                    request,
                    startedAt,
                });
            }
            finally {
                unlinkAbort();
            }
            return;
        }
        const message = lastError?.message ?? 'No usable model in fallback chain';
        yield this.formatErrorEvent(lastError?.errorType ?? 'internal_error', message);
    }
    async *streamBody(route, response, controller, timeoutMs, clientSignal, journal) {
        let outcome = 'ok';
        let completed = false;
        let eventCount = 0;
        const usage = { input: 0, output: 0 };
        const translator = isOpenAIChat(route.config)
            ? new openai_chat_stream_js_1.OpenAIChatStreamTranslator(route.config.model_id)
            : null;
        // Upstream event -> the Anthropic events forwarded to the client.
        const toClient = (event, delimiter) => translator ? translator.push(event) : [event + delimiter];
        const decoder = new TextDecoder();
        let buffer = '';
        let usedByteDecoder = false;
        // Idle watchdog: a stream that stops producing chunks for the full
        // gateway timeout is aborted instead of hanging the connection forever.
        let lastChunkAt = Date.now();
        const idleTimer = setInterval(() => {
            if (Date.now() - lastChunkAt > timeoutMs) {
                controller.abort();
            }
        }, Math.min(1000, timeoutMs));
        try {
            if (!response.body) {
                outcome = 'error';
                this.usageTracker?.recordError(route.name);
                yield this.formatErrorEvent('internal_error', 'No response body');
                return;
            }
            for await (const value of response.body) {
                lastChunkAt = Date.now();
                const chunk = typeof value === 'string'
                    ? value
                    : ((usedByteDecoder = true), decoder.decode(value, { stream: true }));
                buffer += chunk;
                // Process complete SSE events
                while (true) {
                    const delimiter = /\r?\n\r?\n/.exec(buffer);
                    if (!delimiter || delimiter.index === undefined) {
                        break;
                    }
                    const idx = delimiter.index;
                    const event = buffer.slice(0, idx);
                    buffer = buffer.slice(idx + delimiter[0].length);
                    if (event.trim()) {
                        for (const out of toClient(event, delimiter[0])) {
                            eventCount++;
                            this.accumulateStreamUsage(out, usage);
                            yield out;
                        }
                    }
                }
            }
            if (usedByteDecoder) {
                buffer += decoder.decode();
            }
            // Don't forget remaining data
            const tail = buffer.trim() ? toClient(buffer, '\n\n') : [];
            // An OpenAI stream that ends without [DONE] still needs message_stop.
            if (translator)
                tail.push(...translator.finish());
            for (const out of tail) {
                eventCount++;
                this.accumulateStreamUsage(out, usage);
                yield out;
            }
            completed = true;
            this.usageTracker?.record(route.name, {
                input_tokens: usage.input,
                output_tokens: usage.output,
            });
            if (this.isLoggingEnabled()) {
                console.log(`[${route.config.display_name}] Stream completed (${eventCount} events)`);
            }
        }
        catch (error) {
            if (clientSignal?.aborted) {
                // Client disconnect, not a model failure: no error counters.
                outcome = 'client_abort';
                return;
            }
            this.usageTracker?.recordError(route.name);
            let errorMessage = 'Unknown error';
            let errorType = 'internal_error';
            if (error instanceof Error) {
                if (error.name === 'AbortError') {
                    errorMessage = `Stream idle for more than ${timeoutMs / 1000}s, aborted`;
                    errorType = 'timeout_error';
                }
                else {
                    errorMessage = error.message;
                }
            }
            outcome = errorType === 'timeout_error' ? 'timeout' : 'error';
            yield this.formatErrorEvent(errorType, errorMessage);
        }
        finally {
            clearInterval(idleTimer);
            // The caller only abandons a stream midway when the client is gone.
            if (!completed && outcome === 'ok')
                outcome = 'client_abort';
            if (journal) {
                this.journal(route, journal.request, journal.startedAt, {
                    stream: true,
                    outcome,
                    status: response.status,
                    events: eventCount,
                    usage: usage.raw,
                    message_id: usage.messageId,
                    response_model: usage.responseModel,
                    stop_reason: usage.stopReason ?? null,
                });
            }
        }
    }
    /** Pull token counts out of message_start / message_delta SSE events. */
    accumulateStreamUsage(event, usage) {
        if (!event.includes('"usage"')) {
            return;
        }
        const dataLine = event.split(/\r?\n/).find((line) => line.startsWith('data:'));
        if (!dataLine) {
            return;
        }
        try {
            const parsed = JSON.parse(dataLine.slice(5));
            if (parsed.type === 'message_start' && parsed.message?.usage) {
                // Keep the wire object whole: cache counters and provider extras
                // ride along for the usage journal.
                usage.raw = { ...parsed.message.usage };
                usage.messageId = parsed.message.id;
                usage.responseModel = parsed.message.model;
                usage.input += parsed.message.usage.input_tokens ?? 0;
                usage.output =
                    parsed.message.usage.output_tokens ?? usage.output;
            }
            else if (parsed.type === 'message_delta') {
                // message_delta reports the cumulative output count; translated
                // OpenAI streams only learn input tokens here, at the very end.
                if (parsed.usage) {
                    usage.raw = { ...usage.raw, ...parsed.usage };
                    usage.output = parsed.usage.output_tokens ?? usage.output;
                    usage.input = Math.max(usage.input, parsed.usage.input_tokens ?? 0);
                }
                if (parsed.delta && parsed.delta.stop_reason !== undefined) {
                    usage.stopReason = parsed.delta.stop_reason;
                }
            }
        }
        catch {
            // Non-JSON data lines are passed through untouched
        }
    }
    logFailover(from, reason, to) {
        if (this.isLoggingEnabled()) {
            console.log(`[failover] ${from} failed (${reason}), trying ${to}`);
        }
    }
    formatErrorEvent(errorType, message) {
        const errorEvent = {
            type: 'error',
            error: { type: errorType, message },
        };
        return `event: error\ndata: ${JSON.stringify(errorEvent)}\n\n`;
    }
}
exports.ModelRouter = ModelRouter;
//# sourceMappingURL=router.js.map