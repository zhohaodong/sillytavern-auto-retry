import { createRetryEngine, DEFAULT_SETTINGS, normalizeSettings } from './retry-engine.js';

const SETTINGS_KEY = 'auto_retry_capacity';
const HISTORY_LIMIT = 200;
const EMPTY_STATS = { requests: 0, retries: 0, recovered: 0, failed: 0, cancelled: 0 };

function initialize() {
    if (document.getElementById('ar-root')) return;
    const context = SillyTavern.getContext();
    const savedSettings = context.extensionSettings[SETTINGS_KEY] ?? {};
    const settings = normalizeSettings(savedSettings);
    context.extensionSettings[SETTINGS_KEY] = settings;
    const stats = { ...EMPTY_STATS };
    for (const key of Object.keys(stats)) {
        if (Number.isSafeInteger(savedSettings.stats?.[key]) && savedSettings.stats[key] >= 0) stats[key] = savedSettings.stats[key];
    }
    const history = Array.isArray(savedSettings.history) ? savedSettings.history.filter(validRecord).slice(0, HISTORY_LIMIT) : [];
    settings.stats = { ...stats };
    settings.history = [...history];
    const jobs = new Map();
    let open = false;
    let previousFocus = null;
    let saveTimer;
    let pendingRecoveryNotification = false;

    const root = document.createElement('div');
    root.id = 'ar-root';
    root.innerHTML = `
        <button id="ar-ball" type="button" aria-label="打开自动重试设置，可拖动悬浮球" aria-expanded="false" aria-controls="ar-panel" title="自动重试 · 点击设置，拖动移动">
            <svg viewBox="0 0 24 24" width="25" height="25" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M20 7v5h-5"/><path d="M4 17v-5h5"/><path d="M6.1 6.1A8 8 0 0 1 19.6 11M4.4 13A8 8 0 0 0 17.9 17.9"/></svg>
            <span id="ar-ball-dot" aria-hidden="true"></span>
            <span id="ar-ball-count" hidden></span>
        </button>
        <section id="ar-panel" role="dialog" aria-labelledby="ar-heading" hidden>
            <header class="ar-header">
                <div><h2 id="ar-heading">自动重试</h2><p>复用酒馆主 API</p></div>
                <button id="ar-close" type="button" class="ar-icon-button" aria-label="关闭设置">×</button>
            </header>
            <div class="ar-panel-body">
                <label class="ar-enable"><span><strong>启用自动重试</strong><small>遇到限流或算力不足时重新请求</small></span><input id="ar-enabled" type="checkbox" role="switch"></label>
                <div class="ar-status"><span id="ar-status-dot"></span><span id="ar-status" role="status" aria-live="polite"></span></div>
                <div id="ar-active" hidden><div id="ar-jobs"></div><button id="ar-cancel" type="button" class="ar-button ar-danger">停止当前请求与重试</button></div>
                <form id="ar-form">
                    <div class="ar-fields">
                        <label for="ar-maxRetries">最多重试次数<input id="ar-maxRetries" name="maxRetries" type="number" min="0" max="100" step="1" required><small>不含首次请求，0 表示不重试</small></label>
                        <label for="ar-delayMs">重试间隔（秒）<input id="ar-delayMs" name="delayMs" type="number" min="0.5" max="300" step="0.5" required><small>每次重试前的基础等待时间</small></label>
                    </div>
                    <label class="ar-check"><input id="ar-exponentialBackoff" type="checkbox">失败后逐次延长等待时间</label>
                    <label id="ar-max-delay-field" for="ar-maxDelayMs">最长基础间隔（秒）<input id="ar-maxDelayMs" name="maxDelayMs" type="number" min="0.5" max="300" step="0.5" required></label>
                    <label class="ar-check"><input id="ar-jitter" type="checkbox">等待时增加 0–20% 随机延迟</label>
                    <label class="ar-check"><input id="ar-retryServerErrors" type="checkbox">同时重试 502、503、504 错误</label>
                    <label class="ar-check"><input id="ar-notifyOnRecovery" type="checkbox">重试成功并收到回复后弹出酒馆通知</label>
                    <label class="ar-check"><input id="ar-hideBall" type="checkbox">隐藏屏幕上的悬浮球</label>
                    <p class="ar-help">只自动重试限流和临时服务错误。格式、参数、权限等错误不会重试。上游要求的等待时间优先。</p>
                    <div class="ar-actions"><button class="ar-button ar-primary" type="submit">保存设置</button><span id="ar-save-status" role="status"></span></div>
                </form>
                <div class="ar-section-heading"><h3>累计统计</h3><button id="ar-reset-stats" type="button" class="ar-text-button">清空统计</button></div>
                <div class="ar-stats">
                    <div><strong id="ar-stat-requests">0</strong><span>接管请求</span></div>
                    <div><strong id="ar-stat-retries">0</strong><span>实际重试</span></div>
                    <div><strong id="ar-stat-recovered">0</strong><span>重试接通</span></div>
                    <div><strong id="ar-stat-failed">0</strong><span>失败</span></div>
                    <div><strong id="ar-stat-cancelled">0</strong><span>已停止</span></div>
                </div>
                <p class="ar-help">“重试接通”表示重试后收到正常响应或开始流式输出。</p>
                <div class="ar-section-heading"><h3>重试记录</h3><button id="ar-clear-history" type="button" class="ar-text-button">清空记录</button></div>
                <p id="ar-history-empty" class="ar-empty">暂时没有重试记录</p>
                <ol id="ar-history"></ol>
                <footer class="ar-footer"><span id="ar-storage-note">保留最近 200 条，不记录密钥或对话内容</span><button id="ar-reset-position" type="button" class="ar-text-button">重置悬浮球位置</button></footer>
            </div>
        </section>`;
    document.body.append(root);
    const select = id => root.querySelector(`#ar-${id}`);
    const ball = select('ball');
    const panel = select('panel');

    function validRecord(record) {
        return record && Number.isFinite(record.timestamp) && Math.abs(record.timestamp) <= 8.64e15
            && ['waiting', 'succeeded', 'failed', 'cancelled'].includes(record.kind)
            && Number.isInteger(record.retries) && record.retries >= 0 && record.retries <= 100
            && Number.isInteger(record.status) && record.status >= 0 && record.status <= 599
            && Number.isFinite(record.delay) && record.delay >= 0;
    }

    function persist() {
        clearTimeout(saveTimer);
        saveTimer = setTimeout(flushHistory, 200);
    }

    function flushHistory() {
        clearTimeout(saveTimer);
        try {
            settings.stats = { ...stats };
            settings.history = [...history];
            context.saveSettingsDebounced();
            select('storage-note').textContent = '保留最近 200 条，不记录密钥或对话内容';
        } catch {
            select('storage-note').textContent = '无法保存到酒馆设置，统计和记录仅在当前页面保留';
        }
    }

    function saveSettings() {
        context.saveSettingsDebounced();
    }

    function addRecord(event, kind) {
        history.unshift({
            kind,
            timestamp: event.timestamp,
            retries: event.retries,
            status: event.status ?? 0,
            delay: event.delay ?? 0,
            reason: typeof event.reason === 'string' ? event.reason.slice(0, 120) : '',
        });
        history.splice(HISTORY_LIMIT);
    }

    function handleEvent(event) {
        if (event.type === 'start') {
            stats.requests += 1;
            jobs.set(event.id, event);
        } else if (event.type === 'attempt') {
            if (event.retries > 0) stats.retries += 1;
            jobs.set(event.id, event);
        } else if (event.type === 'waiting') {
            jobs.set(event.id, event);
            addRecord(event, 'waiting');
        } else if (event.type === 'finish') {
            jobs.delete(event.id);
            if (event.outcome === 'succeeded' && event.retries > 0) {
                stats.recovered += 1;
                pendingRecoveryNotification ||= settings.notifyOnRecovery;
            }
            if (event.outcome === 'failed') stats.failed += 1;
            if (event.outcome === 'cancelled') stats.cancelled += 1;
            if (event.retries > 0 || event.outcome !== 'succeeded') addRecord(event, event.outcome);
        }
        persist();
        renderStatus();
        if (open) renderRecords();
    }

    const previousFetch = window.fetch;
    const engine = createRetryEngine({
        fetch: previousFetch.bind(window),
        baseUrl: window.location.href,
        getSettings: () => settings,
        onEvent: handleEvent,
    });
    window.fetch = engine.fetch;

    function setOpen(value) {
        open = value;
        panel.hidden = !value;
        ball.setAttribute('aria-expanded', String(value));
        if (value) {
            previousFocus = document.activeElement;
            renderRecords();
            select('close').focus({ preventScroll: true });
        } else if (panel.contains(document.activeElement)) {
            (previousFocus?.isConnected ? previousFocus : ball).focus({ preventScroll: true });
        }
    }

    function renderStatus() {
        const waiting = [...jobs.values()].filter(job => job.type === 'waiting');
        root.dataset.state = jobs.size > 0 ? 'busy' : (settings.enabled ? 'enabled' : 'disabled');
        select('status').textContent = jobs.size > 0
            ? `${jobs.size} 个请求处理中${waiting.length ? `，${waiting.length} 个正在等待重试` : ''}`
            : (settings.enabled ? '已开启，等待主 API 请求' : '已关闭');
        const count = select('ball-count');
        count.hidden = jobs.size === 0;
        count.textContent = String(jobs.size);
        select('active').hidden = jobs.size === 0;
        select('enabled').checked = settings.enabled;
        select('jobs').replaceChildren(...[...jobs.values()].map(job => {
            const row = document.createElement('p');
            if (job.type === 'waiting') {
                const seconds = Math.max(0, Math.ceil((job.nextAt - Date.now()) / 1000));
                row.textContent = `${job.status || '错误'} · ${seconds} 秒后第 ${job.retries}/${job.maxRetries} 次重试`;
            } else {
                row.textContent = job.retries > 0 ? `正在发送第 ${job.retries}/${job.maxRetries} 次重试…` : '正在请求主 API…';
            }
            return row;
        }));
    }

    function recordDescription(record) {
        const status = record.status ? `HTTP / 上游 ${record.status} · ` : '';
        const reason = record.reason ? `${record.reason} · ` : '';
        if (record.kind === 'waiting') return `${reason}${status}等待 ${Math.ceil(record.delay / 1000)} 秒，准备第 ${record.retries} 次重试`;
        if (record.kind === 'succeeded') return `第 ${record.retries} 次重试已接通`;
        if (record.kind === 'cancelled') return '请求与重试已停止';
        return `${reason}${status}请求失败${record.retries ? `，已安排 ${record.retries} 次重试` : ''}`;
    }

    function renderRecords() {
        for (const key of Object.keys(stats)) select(`stat-${key}`).textContent = stats[key].toLocaleString();
        select('history-empty').hidden = history.length > 0;
        const fragment = document.createDocumentFragment();
        for (const record of history) {
            const row = document.createElement('li');
            row.className = `ar-record ar-record-${record.kind}`;
            const time = document.createElement('time');
            time.dateTime = new Date(record.timestamp).toISOString();
            time.textContent = new Date(record.timestamp).toLocaleString();
            const description = document.createElement('span');
            description.textContent = recordDescription(record);
            row.append(time, description);
            fragment.append(row);
        }
        select('history').replaceChildren(fragment);
    }

    function fillSettings() {
        for (const key of ['maxRetries', 'delayMs', 'maxDelayMs']) {
            select(key).value = key.endsWith('Ms') ? settings[key] / 1000 : settings[key];
        }
        for (const key of ['exponentialBackoff', 'jitter', 'retryServerErrors', 'notifyOnRecovery', 'hideBall']) select(key).checked = settings[key];
        select('max-delay-field').hidden = !settings.exponentialBackoff;
    }

    select('enabled').addEventListener('change', event => {
        settings.enabled = event.target.checked;
        if (!settings.enabled) engine.cancelAll();
        saveSettings();
        renderStatus();
    });
    select('exponentialBackoff').addEventListener('change', event => {
        select('max-delay-field').hidden = !event.target.checked;
    });
    select('form').addEventListener('submit', event => {
        event.preventDefault();
        const next = { ...settings };
        for (const key of ['maxRetries', 'delayMs', 'maxDelayMs']) {
            next[key] = Number(select(key).value) * (key.endsWith('Ms') ? 1000 : 1);
        }
        for (const key of ['exponentialBackoff', 'jitter', 'retryServerErrors', 'notifyOnRecovery', 'hideBall']) next[key] = select(key).checked;
        Object.assign(settings, normalizeSettings(next));
        ball.hidden = settings.hideBall;
        saveSettings();
        fillSettings();
        select('save-status').textContent = '已保存';
    });
    select('form').addEventListener('input', () => { select('save-status').textContent = ''; });
    select('close').addEventListener('click', () => setOpen(false));
    select('cancel').addEventListener('click', () => engine.cancelAll());
    select('reset-stats').addEventListener('click', () => {
        Object.assign(stats, EMPTY_STATS);
        persist();
        renderRecords();
    });
    select('clear-history').addEventListener('click', () => {
        history.length = 0;
        persist();
        renderRecords();
    });
    root.addEventListener('keydown', event => {
        if (event.key === 'Escape' && open) {
            event.preventDefault();
            event.stopPropagation();
            setOpen(false);
        }
    });

    function positionBall() {
        if (!settings.ballPosition) {
            ball.style.left = '';
            ball.style.top = '';
            ball.style.right = '16px';
            ball.style.bottom = '96px';
            return;
        }
        const width = Math.max(0, window.innerWidth - (ball.offsetWidth || 52) - 8);
        const height = Math.max(0, window.innerHeight - (ball.offsetHeight || 52) - 8);
        const position = settings.ballPosition;
        ball.style.right = 'auto';
        ball.style.bottom = 'auto';
        ball.style.left = `${4 + position.x * width}px`;
        ball.style.top = `${4 + position.y * height}px`;
    }

    let drag = null;
    let suppressClick = false;
    ball.addEventListener('pointerdown', event => {
        if (!event.isPrimary || event.button !== 0) return;
        const rect = ball.getBoundingClientRect();
        drag = { pointerId: event.pointerId, x: event.clientX, y: event.clientY, left: rect.left, top: rect.top, moved: false };
        suppressClick = false;
        ball.setPointerCapture(event.pointerId);
    });
    ball.addEventListener('pointermove', event => {
        if (!drag || drag.pointerId !== event.pointerId) return;
        const deltaX = event.clientX - drag.x;
        const deltaY = event.clientY - drag.y;
        if (!drag.moved && Math.hypot(deltaX, deltaY) < 5) return;
        drag.moved = true;
        suppressClick = true;
        const width = Math.max(1, window.innerWidth - ball.offsetWidth - 8);
        const height = Math.max(1, window.innerHeight - ball.offsetHeight - 8);
        settings.ballPosition = {
            x: Math.min(1, Math.max(0, (drag.left + deltaX - 4) / width)),
            y: Math.min(1, Math.max(0, (drag.top + deltaY - 4) / height)),
        };
        positionBall();
    });
    const endDrag = event => {
        if (!drag || drag.pointerId !== event.pointerId) return;
        if (drag.moved) saveSettings();
        drag = null;
    };
    ball.addEventListener('pointerup', endDrag);
    ball.addEventListener('pointercancel', endDrag);
    ball.addEventListener('lostpointercapture', endDrag);
    ball.addEventListener('click', event => {
        if (suppressClick && event.detail !== 0) {
            suppressClick = false;
            return;
        }
        setOpen(!open);
    });
    select('reset-position').addEventListener('click', () => {
        settings.ballPosition = DEFAULT_SETTINGS.ballPosition;
        positionBall();
        saveSettings();
    });

    const extensionsSettings = document.getElementById('extensions_settings');
    if (extensionsSettings) {
        const entry = document.createElement('div');
        entry.className = 'ar-extension-entry';
        const button = document.createElement('button');
        button.type = 'button';
        button.className = 'ar-open-settings';
        button.textContent = '自动重试设置';
        button.setAttribute('aria-controls', 'ar-panel');
        button.addEventListener('click', () => setOpen(true));
        entry.append(button);
        extensionsSettings.append(entry);
    }

    window.addEventListener('resize', positionBall);
    window.addEventListener('pagehide', () => { engine.cancelAll(); flushHistory(); });
    context.eventSource.on(context.eventTypes.GENERATION_STOPPED, () => {
        pendingRecoveryNotification = false;
        engine.cancelAll();
    });
    context.eventSource.on(context.eventTypes.CHAT_CHANGED, () => {
        pendingRecoveryNotification = false;
        engine.cancelAll();
    });
    if (context.eventTypes.GENERATION_STARTED) {
        context.eventSource.on(context.eventTypes.GENERATION_STARTED, () => { pendingRecoveryNotification = false; });
    }
    if (context.eventTypes.MESSAGE_RECEIVED) {
        context.eventSource.on(context.eventTypes.MESSAGE_RECEIVED, () => {
            if (!pendingRecoveryNotification) return;
            pendingRecoveryNotification = false;
            if (settings.notifyOnRecovery && typeof globalThis.toastr?.success === 'function') {
                globalThis.toastr.success('重试后已成功生成', '自动重试');
            }
        });
    }

    fillSettings();
    ball.hidden = settings.hideBall;
    positionBall();
    renderStatus();
    setInterval(() => {
        if (open && jobs.size > 0 && !document.hidden) renderStatus();
    }, 1000);
}

function scheduleInitialization() {
    if (document.readyState === 'loading') {
        document.addEventListener('DOMContentLoaded', initialize, { once: true });
    } else {
        initialize();
    }
}

const context = globalThis.SillyTavern?.getContext?.();
if (context) {
    context.eventSource.on(context.eventTypes.APP_READY, scheduleInitialization);
    scheduleInitialization();
} else {
    console.error('[Auto Retry] 未找到酒馆扩展接口，请在 SillyTavern 中安装本扩展。');
}
