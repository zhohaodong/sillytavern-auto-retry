import assert from 'node:assert/strict';
import { test } from 'node:test';
import { abortableSleep, createRetryEngine, normalizeSettings, parseRetryAfter, retryDelay } from '../retry-engine.js';

const BASE = 'http://localhost:8000/';
const CHAT = '/api/backends/chat-completions/generate';
const TEXT = '/api/backends/text-completions/generate';
const PROMPT = { messages: [{ role: 'user', content: 'hello' }] };

function makeEngine(responses, settings, sleep) {
    const calls = [];
    const events = [];
    const delays = [];
    const engine = createRetryEngine({
        fetch: async (request, init) => {
            calls.push([request, init]);
            const response = responses.shift();
            assert.ok(response, '收到多余的请求');
            return response;
        },
        baseUrl: BASE,
        getSettings: () => ({ maxRetries: 2, delayMs: 500, jitter: false, ...settings }),
        onEvent: event => events.push(event),
        sleep: sleep ?? (async delay => { delays.push(delay); }),
    });
    return { engine, calls, events, delays };
}

function send(engine, path = CHAT, body = PROMPT, init = {}) {
    return engine.fetch(path, { method: 'POST', headers: { 'Content-Type': 'application/json', 'X-CSRF-Token': 'test-token' }, body: JSON.stringify(body), ...init });
}

function sse(chunks, headers) {
    const encoder = new TextEncoder();
    return new Response(new ReadableStream({
        start(controller) {
            for (const chunk of chunks) controller.enqueue(encoder.encode(chunk));
            controller.close();
        },
    }), { headers });
}

test('HTTP 429 遵循 Retry-After 并重放原生成参数和请求头', async () => {
    const success = { choices: [{ message: { content: 'ok' } }] };
    const { engine, calls, events, delays } = makeEngine([
        new Response('busy', { status: 429, headers: { 'Retry-After': '3' } }),
        Response.json(success),
    ]);
    assert.deepEqual(await (await send(engine)).json(), success);
    assert.deepEqual(delays, [3000]);
    assert.equal(calls.length, 2);
    for (const [request] of calls) {
        assert.equal(request.url, new URL(CHAT, BASE).href);
        assert.equal(request.headers.get('x-csrf-token'), 'test-token');
        assert.deepEqual(await request.json(), PROMPT);
    }
    assert.equal(events.at(-1).outcome, 'succeeded');
    assert.equal(events.at(-1).retries, 1);
});

test('支持 Request 输入和 HTTP 200、502 包装的上游 429', async () => {
    const { engine, calls, events } = makeEngine([
        Response.json({ error: { message: 'Too many requests' } }),
        Response.json({ error: { code: 429 } }, { status: 502 }),
        Response.json({ results: [{ text: 'ok' }] }),
    ], { retryServerErrors: false });
    const request = new Request(new URL(TEXT, BASE), { method: 'POST', body: JSON.stringify({ prompt: 'hello' }) });
    assert.deepEqual(await (await engine.fetch(request)).json(), { results: [{ text: 'ok' }] });
    assert.equal(request.bodyUsed, false);
    assert.equal(calls.length, 3);
    assert.deepEqual(events.filter(event => event.type === 'waiting').map(event => event.status), [429, 429]);
});

test('额度耗尽、认证失败与普通 400 直接交回酒馆', async () => {
    const exhausted = { error: { code: 'insufficient_quota', message: 'Quota exceeded' } };
    const exhaustedMessage = { error: { message: 'You exceeded your current quota, please check your plan and billing details.' } };
    const responses = [Response.json(exhausted, { status: 429 }), Response.json(exhaustedMessage, { status: 429 }), Response.json({ error: { code: 401 } }), Response.json({ error: 'bad input' }, { status: 400 })];
    for (const response of responses) {
        const { engine, calls, delays } = makeEngine([response]);
        assert.equal((await send(engine)).status, response.status);
        assert.equal(calls.length, 1);
        assert.deepEqual(delays, []);
    }
});

test('格式错误不重试，HTTP 400 包装的明确限流错误仍可重试', async () => {
    const { engine, calls, delays, events } = makeEngine([
        Response.json({ error: { message: 'Invalid JSON request format' } }, { status: 400 }),
        Response.json({ error: { status: 429, message: 'Rate limit exceeded' } }, { status: 400 }),
        Response.json({ ok: true }),
    ]);
    const formatError = await send(engine);
    assert.equal(formatError.status, 400);
    assert.deepEqual(await formatError.json(), { error: { message: 'Invalid JSON request format' } });
    assert.equal(calls.length, 1);
    const limited = await send(engine);
    assert.deepEqual(await limited.json(), { ok: true });
    assert.equal(calls.length, 3);
    assert.deepEqual(delays, [500]);
    assert.deepEqual(events.filter(event => event.type === 'waiting').map(event => event.status), [429]);
    assert.equal(events.filter(event => event.type === 'finish' && event.outcome === 'failed')[0].reason, '请求格式或参数错误');
});

test('临时 HTTP 状态中的明确格式错误也不重试', async () => {
    const invalidRequest = Response.json({ error: { status: 503, message: 'Invalid JSON request format' } }, { status: 503 });
    const { engine, calls, delays, events } = makeEngine([invalidRequest]);
    const response = await send(engine);
    assert.equal(response.status, 503);
    assert.equal(calls.length, 1);
    assert.deepEqual(delays, []);
    assert.equal(events.at(-1).reason, '请求格式或参数错误');
});

test('超过重试上限后返回最后一次响应和原始内容', async () => {
    const { engine, calls, events } = makeEngine([
        new Response('first', { status: 429 }),
        new Response('second', { status: 429 }),
        new Response('last', { status: 429 }),
    ]);
    const response = await send(engine);
    assert.equal(response.status, 429);
    assert.equal(await response.text(), 'last');
    assert.equal(calls.length, 3);
    assert.equal(events.at(-1).outcome, 'failed');
    assert.equal(events.at(-1).retries, 2);
});

test('无类型标头的 SSE 在输出前可跨块识别错误并保留成功流的原字节', async () => {
    const role = 'data: {"choices":[{"delta":{"role":"assistant"}}]}\r\n\r\n';
    const content = 'data: {"choices":[{"delta":{"content":"你好"}}]}\n\n';
    const done = 'data: [DONE]\n\n';
    const { engine, calls, events } = makeEngine([
        sse([role, 'data: {"error": {"sta', 'tus": 429}}\r\n', '\r\n']),
        sse([role, content, done]),
    ]);
    const response = await send(engine, CHAT, { ...PROMPT, stream: true });
    assert.equal(await response.text(), role + content + done);
    assert.equal(calls.length, 2);
    assert.equal(events.at(-1).outcome, 'succeeded');
});

test('已返回文字、推理或工具调用的流遇到后续错误时不重复生成', async () => {
    const error = 'data: {"error":{"code":429}}\n\n';
    const outputs = [{ content: 'hello' }, { reasoning_content: 'thinking' }, { tool_calls: [{ index: 0 }] }];
    for (const output of outputs) {
        const started = `data: ${JSON.stringify({ choices: [{ delta: output }] })}\n\n`;
        const { engine, calls, delays } = makeEngine([sse([started + error], { 'Content-Type': 'text/event-stream' })]);
        assert.equal(await (await send(engine)).text(), started + error);
        assert.equal(calls.length, 1);
        assert.deepEqual(delays, []);
    }
});

test('上游 503 开关仅影响临时服务错误', async () => {
    const disabled = makeEngine([new Response(null, { status: 503 })], { retryServerErrors: false });
    assert.equal((await send(disabled.engine)).status, 503);
    assert.equal(disabled.calls.length, 1);
    const enabled = makeEngine([Response.json({ error: '上游算力不足' }), Response.json({ ok: true })]);
    assert.deepEqual(await (await send(enabled.engine)).json(), { ok: true });
    assert.equal(enabled.calls.length, 2);
});

test('等待时停止会取消计时，且不计入尚未发送的重试', async () => {
    for (const useOriginalSignal of [false, true]) {
        const controller = new AbortController();
        let resolveWaiting;
        const waiting = new Promise(resolve => { resolveWaiting = resolve; });
        const { engine, calls, events } = makeEngine([new Response(null, { status: 429 })], {}, (delay, signal) => {
            resolveWaiting();
            return abortableSleep(delay, signal);
        });
        const pending = send(engine, CHAT, PROMPT, { signal: controller.signal });
        await waiting.promise;
        if (useOriginalSignal) controller.abort();
        else engine.cancelAll();
        await assert.rejects(pending, { name: 'AbortError' });
        assert.equal(calls.length, 1);
        assert.equal(events.at(-1).outcome, 'cancelled');
        assert.equal(events.at(-1).retries, 0);
    }
});

test('关闭、非生成请求及外部请求原样透传', async () => {
    const inputs = [
        [CHAT, { method: 'POST' }, { enabled: false }],
        [CHAT, undefined, {}],
        ['/api/backends/chat-completions/status', { method: 'POST' }, {}],
        [`https://example.com${CHAT}`, { method: 'POST' }, {}],
    ];
    for (const [input, init, settings] of inputs) {
        const response = new Response(null, { status: 429 });
        const { engine, calls, events } = makeEngine([response], settings);
        assert.equal(await engine.fetch(input, init), response);
        assert.deepEqual(calls, [[input, init]]);
        assert.deepEqual(events, []);
    }
});

test('Retry-After 日期、退避上限和用户输入边界', () => {
    const now = Date.parse('2026-12-16T12:00:00Z');
    assert.equal(parseRetryAfter('Wed, 16 Dec 2026 12:00:30 GMT', now), 30000);
    assert.equal(parseRetryAfter('Wed, 16 Dec 2026 11:59:30 GMT', now), 0);
    const settings = normalizeSettings({ maxRetries: 130, delayMs: 1000, maxDelayMs: 3000, exponentialBackoff: true });
    assert.equal(normalizeSettings().notifyOnRecovery, true);
    assert.equal(normalizeSettings({ notifyOnRecovery: false }).notifyOnRecovery, false);
    assert.equal(settings.maxRetries, 100);
    assert.equal(retryDelay(settings, 1, 0, () => 0.5), 1100);
    assert.equal(retryDelay(settings, 3, 0, () => 0.5), 3000);
    assert.equal(retryDelay(settings, 4, 6000, () => 0.5), 6000);
});
