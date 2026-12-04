/* Run with: node --test tests/test_journey_client.js. No browser/network services. */
'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const test = require('node:test');
const {webcrypto} = require('node:crypto');

const source = fs.readFileSync(path.join(__dirname, '..', 'static/assets/js/codejet-analytics.js'), 'utf8');
const sessionKey = 'codejet_demo_visit_v1';
const navigationKey = 'codejet_next_navigation_v2';
const videoId = '38ccab99e8156adae4abcfbb1d36cc0f';

function emitter(object = {}) {
    const listeners = new Map();
    return Object.assign(object, {
        addEventListener(name, callback) {
            if (!listeners.has(name)) listeners.set(name, []);
            listeners.get(name).push(callback);
        },
        emit(name, event = {}) {
            for (const callback of listeners.get(name) || []) callback(event);
        }
    });
}

function harness(options = {}) {
    let now = options.now || 1800000000000;
    let monotonic = 0;
    let timerId = 0;
    const timers = new Map();
    const calls = [];
    const stored = new Map(options.storage || []);
    const page = options.page || '/retail-analytics-software';
    const location = new URL('https://codejet.app' + page + (options.query || '') + (options.hash || ''));
    const tag = {getAttribute(name) {
        return name === 'data-cj-page' ? page :
            ['/demo', '/retail-analytics-software'].includes(page) ? videoId : '';
    }};
    const bounds = {top: options.formVisible ? 50 : 1800, bottom: options.formVisible ? 450 : 2200,
        left: 20, right: 420, width: 400, height: 400};
    const fields = new Map();
    const form = emitter({
        hidden: false,
        getAttribute(name) { return name === 'action' ? '/send_email' : null; },
        getBoundingClientRect() { return bounds; },
        querySelector(selector) {
            const match = /^input\[name="([^"]+)"\]$/.exec(selector);
            return match ? fields.get(match[1]) || null : null;
        },
        appendChild(field) { fields.set(field.name, field); }
    });
    const player = emitter({paused: true, ended: false, currentTime: 0, duration: 81.31,
        played: {length: 1, start() { return 0; }, end() { return player.currentTime; }}});
    Object.assign(player, options.playerState || {});
    const document = emitter({
        visibilityState: options.hidden ? 'hidden' : 'visible',
        referrer: options.referrer || '',
        querySelector(selector) { return selector === 'script[data-cj-analytics]' ? tag : null; },
        querySelectorAll(selector) { return selector.startsWith('form[') && options.form ? [form] : []; },
        createElement() { return {type: '', name: '', value: ''}; }
    });
    let observerCallback;
    const window = emitter({
        location, crypto: webcrypto, codejetDemoPlayer: player,
        innerWidth: 1200, innerHeight: 800,
        performance: {now() { return monotonic; }, getEntriesByType() { return [{type: options.navigationType || 'navigate'}]; }},
        getComputedStyle() { return {display: form.hidden ? 'none' : 'block', visibility: 'visible'}; },
        sessionStorage: {
            getItem(key) { if (options.blockStorage) throw Error('Blocked'); return stored.get(key) || null; },
            setItem(key, value) { if (options.blockStorage) throw Error('Blocked'); stored.set(key, value); },
            removeItem(key) { if (options.blockStorage) throw Error('Blocked'); stored.delete(key); }
        },
        setTimeout(callback, delay) { const id = ++timerId; timers.set(id, {callback, due: monotonic + delay}); return id; },
        clearTimeout(id) { timers.delete(id); },
        fetch(url, init) {
            const call = {url, body: JSON.parse(init.body), init};
            calls.push(call);
            if (options.fetch) return options.fetch(call, goodVisit);
            return Promise.resolve(url.endsWith('/visit') ? goodVisit() : response(204));
        }
    });
    if (options.observer) window.IntersectionObserver = class {
        constructor(callback) { observerCallback = callback; }
        observe() {}
    };
    if (options.earlyPlay) window.codejetEarlyPlayRequests = options.earlyPlay;
    function response(status, body) { return {status, ok: status >= 200 && status < 300, json: async () => body}; }
    function goodVisit() { return response(200, {visit_id: '252d7a28-4c82-4480-b50d-ec9dd902d3a7',
        visit_token: 'test-signed-token', expires_at: now / 1000 + 14400}); }
    class ClockDate extends Date { static now() { return now; } }
    vm.runInNewContext(source, {window, document, navigator: options.navigator || {},
        Date: ClockDate, URL, URLSearchParams, Uint8Array, AbortController});
    async function settle() { for (let i = 0; i < 80; i++) await Promise.resolve(); }
    async function advance(ms) {
        now += ms; monotonic += ms;
        for (const [id, timer] of [...timers]) if (timer.due <= monotonic) {
            timers.delete(id); timer.callback();
        }
        await settle();
    }
    function events(type) {
        const unique = new Map();
        for (const call of calls) if (call.url.endsWith('/event')) unique.set(call.body.event_id, call.body);
        return [...unique.values()].filter(item => !type || item.event_type === type);
    }
    function click(href, extra = {}) {
        const link = {getAttribute(name) { return name === 'href' ? href : name === 'target' ? extra.target || null : null; },
            hasAttribute() { return false; }};
        document.emit('click', {isTrusted: true, button: 0, target: {closest() { return link; }}, ...extra,
            ...(extra.target ? {target: {closest() { return link; }}} : {})});
    }
    function visible(value) {
        document.visibilityState = value ? 'visible' : 'hidden';
        document.emit('visibilitychange');
    }
    function exposeForm() { bounds.top = 100; bounds.bottom = 500; if (observerCallback) observerCallback([]); else window.emit('scroll'); }
    return {window, document, form, fields, player, calls, stored, bounds, response, goodVisit,
        events, click, visible, exposeForm, advance, settle,
        clockJump(ms) { now += ms; }, now() { return now; }};
}

test('new page context identifies a reload and keeps query data out of path/referrer', async () => {
    const h = harness({navigationType: 'reload', query: '?email=secret%40example.com',
        referrer: 'https://codejet.app/?email=private%40example.com#contact'});
    await h.settle();
    const open = h.calls[0].body;
    assert.equal(open.context.page_view_id, open.event_id);
    assert.equal(open.context.sequence, 0);
    assert.equal(open.context.navigation_type, 'reload');
    assert.equal(open.context.source_path, '/#contact');
    assert.equal(open.context.path, '/retail-analytics-software');
    assert.equal(JSON.stringify(h.calls).includes('secret'), false);
    assert.equal(JSON.stringify(h.calls).includes('private'), false);
    await h.advance(15000);
    const heartbeat = h.events('page_heartbeat')[0];
    assert.equal(heartbeat.context.sequence, 1);
    assert.equal(heartbeat.context.page_view_id, open.event_id);
    assert.equal(heartbeat.context.visible_seconds, 15);
    assert.equal(heartbeat.video_id, undefined);
});

test('visible time excludes background intervals and non-video pages flush on exit', async () => {
    const h = harness({page: '/'});
    await h.settle();
    await h.advance(10000);
    h.visible(false);
    await h.settle();
    assert.equal(h.events('page_hidden')[0].context.visible_seconds, 10);
    await h.advance(30000);
    assert.equal(h.events('page_heartbeat').length, 0);
    h.visible(true);
    await h.settle();
    const restored = h.events('page_visible')[0];
    assert.equal(restored.context.elapsed_seconds, 40);
    assert.equal(restored.context.visible_seconds, 10);
    await h.advance(5000);
    h.window.emit('pagehide', {persisted: false});
    await h.settle();
    const exit = h.events('page_exit')[0];
    assert.equal(exit.context.elapsed_seconds, 45);
    assert.equal(exit.context.visible_seconds, 15);
});

test('back/forward cache restoration resumes the document without counting time on another page', async () => {
    const h = harness({page: '/'});
    await h.settle();
    await h.advance(5000);
    h.window.emit('pagehide', {persisted: true});
    await h.settle();
    await h.advance(120000);
    h.window.emit('pageshow', {persisted: true});
    await h.settle();
    assert.equal(h.calls.filter(call => call.url.endsWith('/visit')).length, 1);
    const restored = h.events('page_restored')[0];
    assert.equal(restored.context.navigation_type, 'restore');
    assert.equal(restored.context.elapsed_seconds, 5);
    assert.equal(restored.context.visible_seconds, 5);
    await h.advance(3000);
    h.window.emit('pagehide', {persisted: true});
    await h.settle();
    assert.equal(h.events('page_exit').at(-1).context.visible_seconds, 8);
    assert.equal(h.events('page_exit').at(-1).context.elapsed_seconds, 8);
    assert.equal(new Set(h.events().map(event => event.context.page_view_id)).size, 1);
});

test('visibility before pageshow cannot report a cached document as visited before restoration', async () => {
    const h = harness({form: true});
    await h.settle();
    await h.advance(5000);
    h.window.emit('pagehide', {persisted: true});
    h.visible(false);
    await h.settle();
    await h.advance(120000);

    // This order matches Chromium's actual bfcache restoration: visible first,
    // then pageshow. No event or form state may start the next residency early.
    h.visible(true);
    h.exposeForm();
    const input = {tagName: 'INPUT', type: 'text'};
    h.form.emit('input', {isTrusted: true, target: input});
    h.form.emit('submit', {isTrusted: true});
    await h.advance(200);
    assert.deepEqual(h.events().map(event => event.event_type), ['page_exit']);

    h.window.emit('pageshow', {persisted: true});
    await h.settle();
    assert.deepEqual(h.events().map(event => event.event_type),
        ['page_exit', 'page_restored', 'form_impression']);
    const restored = h.events('page_restored')[0];
    assert.equal(restored.context.elapsed_seconds, 5);
    assert.equal(restored.context.visible_seconds, 5);
    assert.equal(restored.context.visibility, 'visible');
    assert.equal(h.calls.filter(call => call.url.endsWith('/visit')).length, 1);

    h.form.emit('input', {isTrusted: true, target: input});
    await h.settle();
    assert.equal(h.events('form_started').length, 1);
    await h.advance(14999);
    assert.equal(h.events('page_heartbeat').length, 0);
    await h.advance(1);
    assert.equal(h.events('page_heartbeat').length, 1);
    assert.equal(h.events('page_heartbeat')[0].context.elapsed_seconds, 20);
    assert.equal(h.events('page_heartbeat')[0].context.visible_seconds, 20);

    h.visible(false); h.visible(true);
    await h.settle();
    assert.equal(h.events('page_hidden').length, 1);
    assert.equal(h.events('page_visible').length, 1);
    assert.ok(h.events('page_visible')[0].context.sequence > restored.context.sequence);
});

test('monotonic timing survives a system-clock correction', async () => {
    const h = harness({page: '/'});
    await h.settle();
    await h.advance(5000);
    h.clockJump(-3600000);
    await h.advance(5000);
    h.visible(false);
    await h.settle();
    assert.equal(h.events('page_hidden')[0].context.elapsed_seconds, 10);
    assert.equal(h.events('page_hidden')[0].context.visible_seconds, 10);
});

test('hidden and exit flush retries reuse event IDs while a request is in flight', async () => {
    const h = harness({page: '/', fetch(call, goodVisit) {
        return call.url.endsWith('/visit') ? Promise.resolve(goodVisit()) : new Promise(() => {});
    }});
    await h.settle();
    await h.advance(1000);
    h.visible(false);
    h.window.emit('pagehide', {persisted: true});
    await h.settle();
    const attempts = h.calls.filter(call => call.url.endsWith('/event'));
    assert.ok(attempts.length > h.events().length);
    assert.deepEqual(h.events().map(event => event.event_type), ['page_hidden', 'page_exit']);
    assert.equal(h.events('page_hidden')[0].context.visible_seconds, 1);
    assert.ok(attempts.every(call => call.init.keepalive));
});

test('manual same-tab link records source/destination and survives on the matching next page', async () => {
    const h = harness({page: '/'});
    await h.settle();
    h.click('/demo?email=secret%40example.com');
    await h.settle();
    const choice = h.events('navigation')[0];
    assert.equal(choice.context.source_path, '/');
    assert.equal(choice.context.target_path, '/demo');
    assert.equal(choice.context.initiator, 'manual');
    assert.equal(JSON.stringify([...h.stored]).includes('secret'), false);
    const next = harness({page: '/demo', storage: h.stored, now: h.now() + 100});
    await next.settle();
    assert.equal(next.calls[0].body.context.navigation_cause, 'link_click');
    assert.equal(next.calls[0].body.context.initiator, 'manual');
    assert.equal(next.calls[0].body.context.source_path, '/');
    assert.equal(next.stored.has(navigationKey), false);
});

test('reload, back/forward, expired, changed-session and mismatched navigation hints remain unknown', async () => {
    const h = harness({page: '/'});
    await h.settle(); h.click('/demo'); await h.settle();
    for (const options of [
        {navigationType: 'reload'}, {navigationType: 'back_forward'},
        {now: h.now() + 16000}, {page: '/retail-data-questions'},
        {query: '?utm_campaign=new-campaign'}
    ]) {
        const next = harness({page: '/demo', storage: h.stored, ...options});
        await next.settle();
        assert.equal(next.calls[0].body.context.initiator, 'unknown');
        assert.notEqual(next.calls[0].body.context.navigation_cause, 'link_click');
    }
});

test('same-page anchor navigation records one manual choice and never another page open', async () => {
    const h = harness();
    await h.settle();
    h.click('#demo-contact');
    h.window.location.hash = '#demo-contact';
    h.window.emit('hashchange');
    await h.settle();
    assert.equal(h.events('navigation').length, 1);
    assert.equal(h.events('navigation')[0].context.target_path, '/retail-analytics-software#demo-contact');
    assert.equal(h.calls.filter(call => call.url.endsWith('/visit')).length, 1);
    assert.equal(h.stored.has(navigationKey), false);
    h.window.location.hash = '#retail-video';
    h.window.emit('hashchange');
    await h.settle();
    assert.equal(h.events('navigation').at(-1).context.initiator, 'unknown');
});

test('a same-path query change with an anchor still carries a document-navigation hint', async () => {
    const h = harness();
    await h.settle();
    h.click('/retail-analytics-software?view=next#demo-contact');
    await h.settle();
    assert.equal(h.events('navigation')[0].context.target_path, '/retail-analytics-software#demo-contact');
    assert.equal(JSON.stringify([...h.stored]).includes('view=next'), false);
    const next = harness({query: '?view=next', hash: '#demo-contact', storage: h.stored});
    await next.settle();
    assert.equal(next.calls[0].body.context.navigation_cause, 'link_click');
    assert.equal(next.calls[0].body.context.initiator, 'manual');
});

test('external links and script clicks are not manual navigation; new-tab clicks leave no same-tab hint', async () => {
    const h = harness();
    await h.settle();
    h.click('https://external.example/demo?secret=value');
    h.click('/demo', {isTrusted: false});
    assert.equal(h.events('navigation').length, 0);
    h.click('/demo', {ctrlKey: true});
    await h.settle();
    assert.equal(h.events('navigation').length, 1);
    assert.equal(h.stored.has(navigationKey), false);
});

test('end of video does not invent automatic navigation, while an explicit redirect hook labels it', async () => {
    const h = harness();
    await h.settle();
    h.player.emit('playing'); h.player.emit('ended'); await h.settle();
    assert.equal(h.events('navigation').length, 0);
    h.window.codejetAnalytics.recordAutomaticNavigation('/#contact');
    await h.settle();
    assert.equal(h.events('navigation')[0].context.navigation_cause, 'video_end');
    assert.equal(h.events('navigation')[0].context.initiator, 'automatic');
});

test('forms are observed only when visible in the viewport, including fallback browsers', async () => {
    for (const observer of [false, true]) {
        const h = harness({form: true, observer, hidden: true});
        await h.settle();
        h.exposeForm(); await h.advance(200);
        assert.equal(h.events('form_impression').length, 0);
        h.visible(true); await h.settle();
        assert.equal(h.events('form_impression').length, 1);
        h.window.emit('resize'); h.exposeForm(); await h.advance(200);
        assert.equal(h.events('form_impression').length, 1);
        assert.equal(h.events('form_impression')[0].context.form_id, 'contact');
    }
});

test('form start needs trusted edits and never reads form field values', async () => {
    const h = harness({form: true});
    await h.settle();
    const input = {tagName: 'INPUT', type: 'email', get value() { throw Error('Personal data must not be read'); }};
    h.form.emit('focusin', {isTrusted: true, target: input});
    h.form.emit('input', {isTrusted: false, target: input});
    h.form.emit('input', {isTrusted: true, target: {tagName: 'INPUT', type: 'hidden'}});
    await h.settle();
    assert.equal(h.events('form_started').length, 0);
    h.form.emit('input', {isTrusted: true, target: input});
    h.form.emit('change', {isTrusted: true, target: input});
    await h.settle();
    assert.equal(h.events('form_started').length, 1);
    assert.equal(h.events('form_started')[0].context.initiator, 'manual');
    assert.equal(JSON.stringify(h.calls).includes('Personal data'), false);
});

test('a submit attempt attaches only the session bridge and does not claim server acceptance', async () => {
    const h = harness({form: true});
    await h.settle();
    const initialId = h.fields.get('cj_analytics_submission_id').value;
    const event = {isTrusted: true, preventDefault() { throw Error('Analytics cannot block submission'); }};
    h.form.emit('submit', event); await h.settle();
    assert.equal(h.events('form_submit_attempt').length, 1);
    assert.equal(h.events('form_submitted').length, 0);
    assert.equal(h.fields.get('cj_analytics_visit_token').value, 'test-signed-token');
    assert.equal(h.fields.get('cj_analytics_page_view_id').value, h.calls[0].body.event_id);
    assert.notEqual(h.fields.get('cj_analytics_submission_id').value, initialId);
    assert.equal(h.fields.size, 3);
    assert.equal(h.events('form_submit_attempt')[0].video_id, undefined);
});

test('known poster/replay clicks differ from programmatic and native media events', async () => {
    const h = harness();
    await h.settle();
    h.window.codejetAnalytics.recordPlayRequest('play_button', {isTrusted: false});
    h.player.emit('playing'); await h.settle();
    assert.equal(h.events('video_started')[0].context.initiator, 'unknown');
    assert.equal(h.events('video_play_requested').length, 0);
    h.player.emit('pause'); await h.settle();
    h.player.emit('playing'); h.player.emit('playing'); await h.settle();
    assert.equal(h.events('video_resumed').length, 1);
    assert.equal(h.events('video_resumed')[0].context.initiator, 'unknown');
    h.player.emit('ended');
    h.window.codejetAnalytics.recordPlayRequest('replay_button', {isTrusted: true});
    h.player.emit('playing'); await h.settle();
    assert.equal(h.events('video_started').length, 1);
    assert.equal(h.events('video_resumed').at(-1).context.initiator, 'manual');
    assert.equal(h.events('video_play_requested')[0].context.interaction, 'replay_button');
});

test('a trusted click reported before tracker attachment still explains already-playing video', async () => {
    const h = harness({earlyPlay: ['play_button'], playerState: {paused: false, currentTime: 4}});
    await h.settle();
    assert.deepEqual(h.events().map(event => event.event_type), ['video_play_requested', 'video_started']);
    assert.equal(h.events('video_started')[0].context.initiator, 'manual');
    assert.equal(h.events('video_started')[0].context.interaction, 'play_button');
    assert.equal(h.window.codejetEarlyPlayRequests.length, 0);
});

test('blocked storage keeps form/lifecycle events functional and privacy opt-outs suppress all tracking', async () => {
    const h = harness({form: true, blockStorage: true});
    await h.settle(); h.exposeForm(); await h.advance(200);
    h.visible(false); await h.settle();
    assert.equal(h.events('form_impression').length, 1);
    assert.equal(h.events('page_hidden').length, 1);
    for (const navigator of [{globalPrivacyControl: true}, {doNotTrack: '1'}]) {
        const optedOut = harness({form: true, formVisible: true, navigator});
        await optedOut.advance(20000);
        assert.equal(optedOut.calls.length, 0);
        assert.equal(optedOut.fields.size, 0);
        assert.equal(optedOut.window.codejetAnalytics, undefined);
    }
});
