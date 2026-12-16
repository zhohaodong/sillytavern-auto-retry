export const DEFAULT_SETTINGS = Object.freeze({
    enabled: true,
    maxRetries: 10,
    delayMs: 2000,
    maxDelayMs: 30000,
    exponentialBackoff: false,
    jitter: true,
    retryServerErrors: true,
    notifyOnRecovery: true,
    hideBall: false,
    ballPosition: null,
});

const GENERATION_PATHS = [
    '/api/backends/chat-completions/generate',
    '/api/backends/text-completions/generate',
];
const PROBE_LIMIT = 64 * 1024;
const MAX_TIMER_DELAY = 2147483647;

function boundedNumber(value, fallback, minimum, maximum) {
    const number = Number(value);
    return Number.isFinite(number) ? Math.min(maximum, Math.max(minimum, number)) : fallback;
}

export function normalizeSettings(value) {
    value ??= {};
    const settings = { ...DEFAULT_SETTINGS };
    for (const key of ['enabled', 'exponentialBackoff', 'jitter', 'retryServerErrors', 'notifyOnRecovery', 'hideBall']) {
        if (typeof value[key] === 'boolean') settings[key] = value[key];
    }
    settings.maxRetries = Math.floor(boundedNumber(value.maxRetries, 10, 0, 100));
    settings.delayMs = boundedNumber(value.delayMs, 2000, 500, 300000);
    settings.maxDelayMs = boundedNumber(value.maxDelayMs, 30000, settings.delayMs, 300000);
    if (value.ballPosition && Number.isFinite(value.ballPosition.x) && Number.isFinite(value.ballPosition.y)) {
        settings.ballPosition = {
            x: Math.min(1, Math.max(0, value.ballPosition.x)),
            y: Math.min(1, Math.max(0, value.ballPosition.y)),
        };
    }
    return settings;
}

export function parseRetryAfter(value, now = Date.now()) {
    if (!value?.trim()) return 0;
    const seconds = Number(value);
    if (Number.isFinite(seconds)) return Math.max(0, Math.min(Number.MAX_SAFE_INTEGER - now, seconds * 1000));
    const timestamp = Date.parse(value);
    return Number.isFinite(timestamp) ? Math.max(0, timestamp - now) : 0;
}

export function retryDelay(settings, retryNumber, retryAfter, random = Math.random) {
    const multiplier = settings.exponentialBackoff ? 2 ** (retryNumber - 1) : 1;
    const interval = Math.min(settings.maxDelayMs, settings.delayMs * multiplier);
    const jittered = Math.min(settings.maxDelayMs, interval * (settings.jitter ? 1 + random() * 0.2 : 1));
    return Math.ceil(Math.max(jittered, retryAfter));
}

function abortError(signal) {
    return signal.reason ?? new DOMException('请求已停止', 'AbortError');
}

export function abortableSleep(duration, signal) {
    return new Promise((resolve, reject) => {
        if (signal.aborted) return reject(abortError(signal));
        const deadline = Date.now() + duration;
        let timer;
        const abort = () => {
            clearTimeout(timer);
            reject(abortError(signal));
        };
        const tick = () => {
            const remaining = deadline - Date.now();
            if (remaining > 0) {
                timer = setTimeout(tick, Math.min(remaining, MAX_TIMER_DELAY));
            } else {
                signal.removeEventListener('abort', abort);
                resolve();
            }
        };
        signal.addEventListener('abort', abort, { once: true });
        tick();
    });
}

function failureForStatus(status, settings) {
    let reason = `上游返回 ${status}`;
    if ([400, 413, 415, 422].includes(status)) reason = '请求格式、参数或内容长度错误';
    if ([401, 403].includes(status)) reason = 'API 认证或权限错误';
    if (status === 404) reason = '接口或模型不存在';
    if (status === 429) reason = '上游限流或算力不足';
    if ([502, 503, 504].includes(status)) reason = `上游临时服务错误 ${status}`;
    return {
        status,
        retryable: status === 429 || (settings.retryServerErrors && [502, 503, 504].includes(status)),
        reason,
    };
}

function statusInError(value, depth = 0) {
    if (!value || depth > 4 || typeof value !== 'object') return 0;
    for (const key of ['status', 'status_code', 'statusCode', 'code']) {
        const status = Number(value[key]);
        if (Number.isInteger(status) && status >= 400 && status <= 599) return status;
    }
    for (const key of ['error', 'cause', 'details', 'response']) {
        const status = statusInError(value[key], depth + 1);
        if (status) return status;
    }
    return 0;
}

function errorText(value, depth = 0) {
    if (depth > 4 || value == null) return '';
    if (typeof value === 'string') return value.slice(0, 4000);
    if (typeof value !== 'object') return '';
    return ['message', 'error', 'type', 'code', 'detail', 'details', 'cause', 'response']
        .map(key => errorText(value[key], depth + 1)).join(' ').slice(0, 12000);
}

function failureInPayload(payload, settings, errorEvent = false) {
    if (!payload || typeof payload !== 'object') return null;
    const isError = Boolean(payload.error) || payload.quota_error === true || payload.type === 'error' || payload.object === 'error' || errorEvent;
    if (!isError) return null;
    const message = errorText(payload);
    const status = statusInError(payload);
    if (payload.quota_error === true || /insufficient[ _-]quota|billing[ _-]hard[ _-]limit|check your plan and billing|(?:quota.{0,40}(?:exceeded|exhausted|depleted)|(?:exceeded|reached).{0,40}(?:your )?(?:monthly )?(?:account )?quota)/i.test(message)) {
        return { status: status || 429, retryable: false, quota: true };
    }
    if (/context length|maximum context|too many tokens|input.{0,16}too long|上下文.{0,8}(?:过长|超限)|输入.{0,8}过长/i.test(message)) {
        return { status: 400, retryable: false, reason: '上下文或输入长度超限' };
    }
    if (/invalid.{0,40}(?:request|format|json|schema|parameter|argument)|malformed|unsupported (?:content|request)|(?:missing|required).{0,30}(?:prompt|message|field)|(?:prompt|messages?|field).{0,30}(?:required|missing|invalid|must be)|格式错误|参数错误|JSON 格式/i.test(message)) {
        return { status: 400, retryable: false, reason: '请求格式或参数错误' };
    }
    if (status) return failureForStatus(status, settings);
    const statusMatch = message.match(/(?:^|\b(?:http(?: error)?|status(?: code)?|error(?: code)?|code)[\s:="']+)([45]\d{2})\b/i);
    if (statusMatch) return failureForStatus(Number(statusMatch[1]), settings);
    if (/rate[ _-]?limit|too many requests|resource[ _-]?exhausted|限流|请求过多/i.test(message)) {
        return failureForStatus(429, settings);
    }
    if (/overload|over capacity|insufficient capacity|no available (?:channel|capacity)|算力不足|负载过高|渠道不可用|无可用渠道/i.test(message)) {
        return failureForStatus(503, settings);
    }
    return { status: 0, retryable: false, reason: '上游返回错误' };
}

function cancelBody(body) {
    if (body && !body.locked) void body.cancel().catch(() => {});
}

async function readWithSignal(reader, signal) {
    signal.throwIfAborted();
    let onAbort;
    const aborted = new Promise((resolve, reject) => {
        onAbort = () => reject(abortError(signal));
        signal.addEventListener('abort', onAbort, { once: true });
    });
    try {
        return await Promise.race([reader.read(), aborted]);
    } finally {
        signal.removeEventListener('abort', onAbort);
    }
}

function replayResponse(response, reader, chunks, ended) {
    const body = new ReadableStream({
        start(controller) {
            for (const chunk of chunks) controller.enqueue(chunk);
            if (ended) controller.close();
        },
        async pull(controller) {
            if (ended) return;
            try {
                const next = await reader.read();
                if (next.done) {
                    ended = true;
                    controller.close();
                } else {
                    controller.enqueue(next.value);
                }
            } catch (error) {
                ended = true;
                controller.error(error);
            }
        },
        cancel(reason) {
            ended = true;
            return reader.cancel(reason);
        },
    });
    const restored = new Response(body, {
        status: response.status,
        statusText: response.statusText,
        headers: response.headers,
    });
    for (const key of ['url', 'type', 'redirected']) {
        Object.defineProperty(restored, key, { value: response[key] });
    }
    return restored;
}

function hasOutput(payload, depth = 0) {
    if (!payload || typeof payload !== 'object' || depth > 5) return false;
    if (Array.isArray(payload)) return payload.some(item => hasOutput(item, depth + 1));
    for (const key of ['content', 'text', 'token', 'reasoning', 'reasoning_content', 'thinking', 'tool_calls', 'function_call', 'audio', 'images', 'image']) {
        const value = payload[key];
        if (typeof value === 'string' && value.length > 0) return true;
        if (value && typeof value === 'object' && Object.keys(value).length > 0) return true;
    }
    return ['choices', 'delta', 'message', 'candidates', 'content_block'].some(key => hasOutput(payload[key], depth + 1));
}

function inspectSseEvent(frame, settings) {
    const lines = frame.split(/\r\n|\n|\r/);
    const data = lines.filter(line => line.startsWith('data:')).map(line => line.slice(5).trimStart()).join('\n');
    if (!data) return {};
    if (data.trim() === '[DONE]') return { started: true };
    try {
        const payload = JSON.parse(data);
        const errorEvent = lines.some(line => /^event:\s*error\s*$/.test(line));
        const failure = failureInPayload(payload, settings, errorEvent);
        return { failure, started: !failure && hasOutput(payload) };
    } catch {
        if (lines.some(line => /^event:\s*error\s*$/.test(line))) {
            return { failure: failureInPayload({ error: data }, settings) };
        }
        return { started: true };
    }
}

function parseJsonFailure(text, settings) {
    try { return failureInPayload(JSON.parse(text), settings); } catch { return null; }
}

async function probeResponse(response, settings, signal, format) {
    const reader = response.body.getReader();
    const chunks = [];
    const decoder = new TextDecoder();
    let text = '';
    let size = 0;
    let ended = false;
    try {
        let failure = null;
        while (size < PROBE_LIMIT) {
            const next = await readWithSignal(reader, signal);
            ended = next.done;
            if (!next.done) {
                chunks.push(next.value);
                size += next.value.byteLength;
                text += decoder.decode(next.value, { stream: true });
            } else {
                text += decoder.decode();
            }
            if (format === 'auto' && text.trimStart()) {
                const firstCharacter = text.trimStart()[0];
                format = firstCharacter === '{' || firstCharacter === '[' ? 'json' : 'sse';
            }
            if (format === 'sse') {
                let delimiter;
                let started = false;
                while ((delimiter = /\r\n\r\n|\n\n|\r\r|\r\n\n|\n\r\n/.exec(text))) {
                    const inspection = inspectSseEvent(text.slice(0, delimiter.index), settings);
                    text = text.slice(delimiter.index + delimiter[0].length);
                    failure = inspection.failure;
                    started = inspection.started;
                    if (failure || started) break;
                }
                if (failure || started) break;
                if (ended && text.trim()) failure = inspectSseEvent(text, settings).failure;
            } else if (format === 'json' && ended) {
                failure = parseJsonFailure(text, settings);
            }
            if (ended) break;
        }
        return { response: replayResponse(response, reader, chunks, ended), failure };
    } catch (error) {
        void reader.cancel().catch(() => {});
        throw error;
    }
}

async function inspectResponse(response, settings, signal, streamRequested) {
    const httpFailure = response.ok ? null : failureForStatus(response.status, settings);
    if (!response.body || (response.status >= 400 && response.status < 500 && ![400, 413, 415, 422, 429].includes(response.status))) {
        return { response, failure: httpFailure };
    }
    const contentType = response.headers.get('content-type')?.toLowerCase() ?? '';
    let format;
    if (contentType.includes('text/event-stream')) format = 'sse';
    else if (contentType.includes('json')) format = 'json';
    else if ((streamRequested || response.status === 429) && (!contentType || contentType.startsWith('text/plain'))) format = 'auto';
    if (!format) return { response, failure: httpFailure };
    const inspected = await probeResponse(response, settings, signal, format);
    if (response.status === 429 && !inspected.failure?.quota) inspected.failure = httpFailure;
    if ([400, 413, 415, 422].includes(response.status) && !inspected.failure?.retryable && !inspected.failure?.status) {
        inspected.failure = httpFailure;
    }
    inspected.failure ??= httpFailure;
    return inspected;
}

export function createRetryEngine({
    fetch: fetchImplementation,
    baseUrl,
    getSettings,
    onEvent = () => {},
    sleep = abortableSleep,
    now = Date.now,
    random = Math.random,
}) {
    const active = new Map();
    let sequence = 0;
    const base = new URL(baseUrl);
    const emit = event => {
        try { onEvent({ ...event, timestamp: now() }); } catch (error) { console.warn('[Auto Retry] 状态更新失败', error); }
    };

    function endpointFor(input, init) {
        try {
            const method = init?.method ?? (input instanceof Request ? input.method : 'GET');
            if (method.toUpperCase() !== 'POST') return null;
            const url = new URL(input instanceof Request ? input.url : input, base);
            if (url.origin !== base.origin) return null;
            return GENERATION_PATHS.find(path => url.pathname.endsWith(path)) ?? null;
        } catch {
            return null;
        }
    }

    async function fetchWithRetry(input, init) {
        const settings = normalizeSettings(getSettings());
        const endpoint = settings.enabled && endpointFor(input, init);
        if (!endpoint) return fetchImplementation(input, init);
        const requestInput = input instanceof Request ? input.clone() : new URL(input, base);
        const template = new Request(requestInput, init);
        const controller = new AbortController();
        const signal = AbortSignal.any([template.signal, controller.signal]);
        const id = ++sequence;
        let retries = 0;
        active.set(id, controller);
        emit({ type: 'start', id, endpoint, maxRetries: settings.maxRetries });
        try {
            let streamRequested = false;
            try {
                const requestBody = typeof init?.body === 'string' ? JSON.parse(init.body) : await template.clone().json();
                streamRequested = requestBody?.stream === true;
            } catch {}
            while (true) {
                signal.throwIfAborted();
                emit({ type: 'attempt', id, retries, maxRetries: settings.maxRetries });
                const result = await fetchImplementation(template.clone(), { signal });
                signal.throwIfAborted();
                const { response, failure } = await inspectResponse(result, settings, signal, streamRequested);
                signal.throwIfAborted();
                if (!failure) {
                    emit({ type: 'finish', id, outcome: 'succeeded', retries });
                    return response;
                }
                if (!failure.retryable || retries >= settings.maxRetries) {
                    emit({ type: 'finish', id, outcome: 'failed', retries, ...failure });
                    return response;
                }
                const nextRetry = retries + 1;
                const delay = retryDelay(settings, nextRetry, parseRetryAfter(response.headers.get('retry-after'), now()), random);
                cancelBody(response.body);
                emit({ type: 'waiting', id, retries: nextRetry, maxRetries: settings.maxRetries, delay, nextAt: now() + delay, ...failure });
                await sleep(delay, signal);
                signal.throwIfAborted();
                retries = nextRetry;
            }
        } catch (error) {
            emit({ type: 'finish', id, retries, outcome: signal.aborted ? 'cancelled' : 'failed', reason: signal.aborted ? '用户停止或页面切换' : '连接中断，请检查网络或主 API' });
            throw error;
        } finally {
            active.delete(id);
        }
    }

    return {
        fetch: fetchWithRetry,
        cancelAll() {
            for (const controller of active.values()) controller.abort(new DOMException('自动重试已停止', 'AbortError'));
        },
    };
}
