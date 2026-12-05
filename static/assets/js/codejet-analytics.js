/* First-party session telemetry. Playback, navigation and forms never depend on it. */
(function () {
    'use strict';

    try {
        var tag = document.querySelector('script[data-cj-analytics]');
        if (!tag || window.codejetAnalyticsLoaded || typeof window.fetch !== 'function') return;
        if (navigator.globalPrivacyControl === true || navigator.doNotTrack === '1' ||
                window.doNotTrack === '1') return;
        var page = tag.getAttribute('data-cj-page');
        var publicPages = ['/', '/demo', '/retail-analytics-software',
            '/retail-reporting-automation', '/retail-data-questions'];
        if (publicPages.indexOf(page) < 0) return;
        if (!window.crypto || typeof window.crypto.getRandomValues !== 'function') return;
        window.codejetAnalyticsLoaded = true;

        var STORAGE_KEY = 'codejet_demo_visit_v1';
        var NAVIGATION_KEY = 'codejet_next_navigation_v2';
        var UTM_KEYS = ['utm_source', 'utm_medium', 'utm_campaign', 'utm_content', 'utm_term'];
        var ANCHORS = ['contact', 'demo-contact', 'retail-video', 'main-content',
            'intro', 'first', 'second', 'cta', 'wrapper', 'top'];
        var MAX_PENDING = 32;
        var MAX_SECONDS = 86400;
        var videoId = tag.getAttribute('data-cj-video-id') || '';
        var pending = [];
        var flushing = false;
        var renewing = false;
        var token = null;
        var tokenExpiry = 0;
        var initPromise = null;
        var leaving = false;
        var retryScheduled = false;
        var disabled = false;
        var visitId = '';
        var pageViewId = uuid();
        var sequence = 0;
        var visible = document.visibilityState === 'visible';
        var suspended = false;
        var elapsedMs = 0;
        var visibleMs = 0;
        var lastTick = clock();
        var heartbeatTimer = null;
        var formStates = [];
        var flushPlayback = function () {};
        var readPlayback = function () { return {}; };
        var pendingPlayRequest = null;
        var lastManualAnchor = null;

        function uuid() {
            if (typeof window.crypto.randomUUID === 'function') return window.crypto.randomUUID();
            var bytes = new Uint8Array(16);
            window.crypto.getRandomValues(bytes);
            bytes[6] = (bytes[6] & 15) | 64;
            bytes[8] = (bytes[8] & 63) | 128;
            var hex = Array.from(bytes, function (b) { return b.toString(16).padStart(2, '0'); }).join('');
            return hex.slice(0, 8) + '-' + hex.slice(8, 12) + '-' + hex.slice(12, 16) + '-' +
                hex.slice(16, 20) + '-' + hex.slice(20);
        }

        function expiresMs(value) {
            if (typeof value === 'number') return value < 1000000000000 ? value * 1000 : value;
            return typeof value === 'string' ? Date.parse(value) : 0;
        }

        function clock() {
            // Wall-clock changes must not create negative/extra time on a page.
            try {
                if (window.performance && typeof window.performance.now === 'function') {
                    return window.performance.now();
                }
            } catch (_) {}
            return Date.now();
        }

        function tick() {
            var now = clock();
            var delta = Math.max(0, now - lastTick);
            lastTick = now;
            // A cached document is not being visited while another page is open.
            if (!suspended) {
                elapsedMs = Math.min(MAX_SECONDS * 1000, elapsedMs + delta);
                if (visible) visibleMs = Math.min(elapsedMs, visibleMs + delta);
            }
        }

        function safePath(value, allowResult) {
            try {
                var current = new URL(window.location.href);
                var url = new URL(value, current.href);
                if (url.origin !== current.origin || url.username || url.password ||
                        (publicPages.indexOf(url.pathname) < 0 &&
                         !(allowResult && url.pathname === '/send_email'))) return null;
                var anchor = url.hash.slice(1);
                // Arbitrary query strings and hash text may contain personal data.
                return url.pathname + (ANCHORS.indexOf(anchor) >= 0 ? '#' + anchor : '');
            } catch (_) { return null; }
        }

        function currentPath() {
            return safePath(window.location.href, false) || page;
        }

        function context(extra) {
            tick();
            return Object.assign({
                page_view_id: pageViewId,
                sequence: sequence++,
                client_time_ms: Date.now(),
                elapsed_seconds: Math.round(elapsedMs) / 1000,
                visible_seconds: Math.round(visibleMs) / 1000,
                visibility: visible && !suspended ? 'visible' : 'hidden',
                path: currentPath()
            }, extra || {});
        }

        function navigationType() {
            try {
                var performance = window.performance;
                var entry = performance && typeof performance.getEntriesByType === 'function' &&
                    performance.getEntriesByType('navigation')[0];
                if (entry && ['navigate', 'reload', 'back_forward'].indexOf(entry.type) >= 0) return entry.type;
                if (performance && performance.navigation) {
                    return ['navigate', 'reload', 'back_forward'][performance.navigation.type] || 'unknown';
                }
            } catch (_) {}
            return 'unknown';
        }

        function cleanCampaign(input) {
            var result = {};
            UTM_KEYS.forEach(function (key) {
                if (input && typeof input[key] === 'string') {
                    var value = input[key].replace(/[\x00-\x1f\x7f]/g, '').trim().slice(0, 100);
                    if (value) result[key] = value;
                }
            });
            return result;
        }

        var stored = null;
        try {
            stored = JSON.parse(window.sessionStorage.getItem(STORAGE_KEY) || 'null');
        } catch (_) { /* Blocked storage still permits this page's in-memory visit. */ }
        var parameters = new URLSearchParams(window.location.search);
        var incoming = {};
        UTM_KEYS.forEach(function (key) {
            if (parameters.has(key)) incoming[key] = parameters.get(key);
        });
        incoming = cleanCampaign(incoming);
        var cachedSessionLive = Boolean(stored && typeof stored === 'object' && !Array.isArray(stored) &&
            typeof stored.visit_token === 'string' && stored.visit_token.length > 0 &&
            stored.visit_token.length <= 512 && Number.isFinite(expiresMs(stored.expires_at)) &&
            expiresMs(stored.expires_at) > Date.now());
        // Attribution expires with its visit; a restored tab is not a new mailer scan.
        var savedCampaign = cachedSessionLive ? cleanCampaign(stored.campaign) : {};
        var explicitCampaign = Object.keys(incoming).length > 0;
        var campaignChanged = explicitCampaign && JSON.stringify(incoming) !== JSON.stringify(savedCampaign);
        var campaign = explicitCampaign ? incoming : savedCampaign;
        if (cachedSessionLive && !campaignChanged) {
            token = stored.visit_token;
            tokenExpiry = expiresMs(stored.expires_at);
            visitId = typeof stored.visit_id === 'string' ? stored.visit_id : '';
        }

        var referrerHost = '';
        try { referrerHost = new URL(document.referrer).hostname.slice(0, 253); } catch (_) { /* No referrer. */ }
        var arrival = {navigation_type: navigationType(), navigation_cause: 'unknown', initiator: 'unknown'};
        var sourcePath = safePath(document.referrer, false);
        if (document.referrer && sourcePath) arrival.source_path = sourcePath;
        if (arrival.navigation_type === 'back_forward') arrival.navigation_cause = 'history';
        try {
            var hint = JSON.parse(window.sessionStorage.getItem(NAVIGATION_KEY) || 'null');
            window.sessionStorage.removeItem(NAVIGATION_KEY);
            if (arrival.navigation_type === 'navigate' && cachedSessionLive && !campaignChanged &&
                    hint && hint.visit_id === visitId && visitId &&
                    Number.isFinite(hint.created_at) && Date.now() - hint.created_at >= 0 &&
                    Date.now() - hint.created_at <= 15000 && hint.target_path === currentPath() &&
                    typeof hint.source_path === 'string' &&
                    safePath(hint.source_path, false) === hint.source_path &&
                    ['link_click', 'video_end'].indexOf(hint.navigation_cause) >= 0) {
                arrival.source_path = hint.source_path;
                arrival.navigation_cause = hint.navigation_cause;
                arrival.initiator = hint.navigation_cause === 'link_click' ? 'manual' : 'automatic';
            }
        } catch (_) { /* Navigation still works without tab storage. */ }
        // Retries and token renewal reuse this exact page-open identity/context.
        var openContext = context(arrival);

        function requestJson(path, data) {
            // Same-origin only. A browser never supplies an IP or any server/admin secret.
            var controller = typeof AbortController === 'function' ? new AbortController() : null;
            var timeout = controller ? window.setTimeout(function () { controller.abort(); }, 8000) : null;
            return Promise.resolve().then(function () {
                return window.fetch(path, {
                    method: 'POST',
                    credentials: 'same-origin',
                    headers: {'Content-Type': 'application/json'},
                    body: JSON.stringify(data),
                    cache: 'no-store',
                    keepalive: true,
                    signal: controller ? controller.signal : undefined
                });
            }).finally(function () { if (timeout !== null) window.clearTimeout(timeout); });
        }

        function rememberVisit(data) {
            token = data.visit_token;
            tokenExpiry = expiresMs(data.expires_at);
            visitId = data.visit_id;
            try {
                window.sessionStorage.setItem(STORAGE_KEY, JSON.stringify({
                    visit_token: token,
                    visit_id: data.visit_id,
                    expires_at: data.expires_at,
                    campaign: campaign
                }));
            } catch (_) { /* No persistent browser storage is required. */ }
            syncFormFields();
        }

        function initialise(forceNew) {
            if (initPromise) return initPromise;
            if (forceNew || tokenExpiry <= Date.now()) {
                if (token) campaign = explicitCampaign ? incoming : {};
                token = null;
                tokenExpiry = 0;
            }
            var body = {event_id: pageViewId, page: page, campaign: campaign,
                referrer_host: referrerHost, context: openContext};
            if (token) body.visit_token = token;
            var attempt = 0;
            async function send() {
                attempt += 1;
                try {
                    var response = await requestJson('/_cj/analytics/visit', body);
                    if (response.status === 204) { disable(); return false; }
                    if (response.status === 401 && body.visit_token && attempt < 2) {
                        token = null;
                        tokenExpiry = 0;
                        delete body.visit_token;
                        // Server rejection also invalidates attribution inherited from that visit.
                        campaign = explicitCampaign ? incoming : {};
                        body.campaign = campaign;
                        try { window.sessionStorage.removeItem(STORAGE_KEY); } catch (_) {}
                        return send();
                    }
                    if (!response.ok) {
                        if (response.status < 500 && response.status !== 429) disable();
                        var error = new Error('Telemetry unavailable');
                        error.retryable = response.status >= 500;
                        throw error;
                    }
                    var data = await response.json();
                    if (!data || typeof data.visit_token !== 'string' || data.visit_token.length > 512 ||
                            !Number.isFinite(expiresMs(data.expires_at)) || expiresMs(data.expires_at) <= Date.now()) {
                        throw new Error('Invalid telemetry response');
                    }
                    rememberVisit(data);
                    return true;
                } catch (error) {
                    if (attempt < 2 && error.retryable !== false && !leaving) {
                        return new Promise(function (resolve) { window.setTimeout(resolve, 1000); }).then(send);
                    }
                    return false;
                }
            }
            initPromise = send().finally(function () { initPromise = null; });
            return initPromise;
        }

        function scheduleRetry() {
            if (retryScheduled || leaving || disabled) return;
            retryScheduled = true;
            window.setTimeout(function () {
                retryScheduled = false;
                flush();
            }, 1000);
        }

        function flush() {
            if (disabled || flushing || !token || !pending.length || initPromise) return;
            if (tokenExpiry <= Date.now()) {
                if (!renewing) {
                    renewing = true;
                    initialise(true).then(function (ok) {
                        renewing = false;
                        if (ok) flush();
                    });
                }
                return;
            }
            flushing = true;
            var item = pending[0];
            var body = Object.assign({}, item.body, {visit_token: token});
            item.attempts += 1;
            requestJson('/_cj/analytics/event', body).then(function (response) {
                if ((response.status === 401 || response.status === 410) && !item.renewed && !leaving) {
                    item.renewed = true;
                    return initialise(true).then(function () {});
                }
                if (response.ok || (response.status < 500 && response.status !== 429) || item.attempts >= 2) {
                    if (pending[0] === item) pending.shift();
                } else {
                    scheduleRetry();
                }
            }).catch(function () {
                if (item.attempts >= 2) {
                    if (pending[0] === item) pending.shift();
                } else {
                    scheduleRetry();
                }
            }).finally(function () {
                flushing = false;
                if (!retryScheduled) flush();
            });
        }

        function enqueue(type, metrics, extraContext) {
            if (disabled) return;
            if (pending.length >= MAX_PENDING) {
                var expendable = pending.findIndex(function (item) {
                    return ['video_progress', 'page_heartbeat'].indexOf(item.body.event_type) >= 0;
                });
                if (expendable >= 0) pending.splice(expendable, 1);
                else return;
            }
            var body = Object.assign({
                event_id: uuid(),
                event_type: type,
                page: page,
                context: context(extraContext)
            }, metrics || {});
            if (type.indexOf('video_') === 0) body.video_id = videoId;
            pending.push({attempts: 0, body: body});
            flush();
        }

        function sendPendingOnExit() {
            // Duplicate in-flight deliveries reuse event IDs; the server deduplicates them.
            // The bounded queue fits within the browser's keepalive request budget.
            if (disabled || !token || tokenExpiry <= Date.now()) return;
            pending.slice().forEach(function (item) {
                requestJson('/_cj/analytics/event', Object.assign({}, item.body, {visit_token: token})).catch(function () {});
            });
        }

        function listen(target, name, action, capture) {
            if (!target || typeof target.addEventListener !== 'function') return;
            target.addEventListener(name, function (event) {
                try { action(event || {}); } catch (_) { /* Optional telemetry never blocks a user action. */ }
            }, Boolean(capture));
        }

        function disable() {
            disabled = true;
            token = null;
            pending.length = 0;
            if (heartbeatTimer !== null) window.clearTimeout(heartbeatTimer);
            heartbeatTimer = null;
            syncFormFields();
        }

        function scheduleHeartbeat() {
            if (heartbeatTimer !== null) window.clearTimeout(heartbeatTimer);
            heartbeatTimer = null;
            if (disabled || leaving || !visible) return;
            heartbeatTimer = window.setTimeout(function () {
                heartbeatTimer = null;
                if (disabled || leaving || !visible) return;
                enqueue('page_heartbeat');
                scheduleHeartbeat();
            }, 15000);
        }

        function rememberNavigation(target, cause) {
            if (!visitId || !token || tokenExpiry <= Date.now()) return;
            try {
                window.sessionStorage.setItem(NAVIGATION_KEY, JSON.stringify({
                    source_path: currentPath(), target_path: target,
                    navigation_cause: cause, created_at: Date.now(), visit_id: visitId
                }));
            } catch (_) {}
        }

        function recordNavigation(target, cause, carriesToNextPage) {
            var cleanTarget = safePath(target, true);
            if (!cleanTarget || ['link_click', 'video_end'].indexOf(cause) < 0) return;
            enqueue('navigation', null, {
                source_path: currentPath(), target_path: cleanTarget,
                navigation_cause: cause, initiator: cause === 'link_click' ? 'manual' : 'automatic'
            });
            if (carriesToNextPage) rememberNavigation(cleanTarget, cause);
        }

        function attachNavigation() {
            listen(document, 'click', function (event) {
                if (event.isTrusted !== true || (event.button !== undefined && event.button !== 0)) return;
                var target = event.target;
                if (target && target.nodeType === 3) target = target.parentElement;
                var link = target && typeof target.closest === 'function' ? target.closest('a[href]') : null;
                if (!link || !link.getAttribute) return;
                var href = link.getAttribute('href');
                var destination = safePath(href, true);
                if (!href || !destination || link.hasAttribute && link.hasAttribute('download')) return;
                var newContext = event.ctrlKey || event.metaKey || event.shiftKey || event.altKey ||
                    (link.getAttribute('target') && link.getAttribute('target').toLowerCase() !== '_self');
                var destinationUrl = new URL(href, window.location.href);
                var currentUrl = new URL(window.location.href);
                var sameDocument = destinationUrl.pathname === page &&
                    destinationUrl.search === currentUrl.search && destinationUrl.hash !== '';
                // This is a recorded link choice, not proof that the destination loaded.
                recordNavigation(destination, 'link_click', !event.defaultPrevented && !newContext && !sameDocument);
                if (sameDocument && !newContext) lastManualAnchor = {path: destination, at: clock()};
            });
            var lastPath = currentPath();
            listen(window, 'hashchange', function () {
                var next = currentPath();
                if (next === lastPath) return;
                var explicit = lastManualAnchor && lastManualAnchor.path === next &&
                    clock() - lastManualAnchor.at <= 2000;
                if (!explicit) enqueue('navigation', null, {
                    source_path: lastPath, target_path: next,
                    navigation_cause: 'unknown', initiator: 'unknown'
                });
                lastPath = next;
                lastManualAnchor = null;
            });
        }

        function syncFormFields() {
            formStates.forEach(function (state) {
                try {
                    state.fields.cj_analytics_visit_token.value = token || '';
                    state.fields.cj_analytics_page_view_id.value = pageViewId;
                    state.fields.cj_analytics_submission_id.value = state.submissionId;
                } catch (_) {}
            });
        }

        function formInViewport(form) {
            if (!visible || suspended || form.hidden || typeof form.getBoundingClientRect !== 'function') return false;
            if (typeof window.getComputedStyle === 'function') {
                var style = window.getComputedStyle(form);
                if (style.display === 'none' || style.visibility === 'hidden' || style.visibility === 'collapse') return false;
            }
            var rect = form.getBoundingClientRect();
            var height = window.innerHeight || (document.documentElement && document.documentElement.clientHeight) || 0;
            var width = window.innerWidth || (document.documentElement && document.documentElement.clientWidth) || 0;
            return width > 0 && height > 0 && rect.width > 0 && rect.height > 0 &&
                rect.bottom > 0 && rect.right > 0 && rect.top < height && rect.left < width;
        }

        function checkFormImpressions() {
            formStates.forEach(function (state) {
                if (!state.impression && formInViewport(state.form)) {
                    state.impression = true;
                    enqueue('form_impression', null, {form_id: 'contact', initiator: 'unknown'});
                }
            });
        }

        function attachForms() {
            var forms = document.querySelectorAll('form[action="/send_email"], form[data-cj-demo-form]');
            Array.prototype.forEach.call(forms, function (form) {
                // Limit the bridge to this site's contact endpoint, never arbitrary forms.
                if (safePath(form.getAttribute('action'), true) !== '/send_email' ||
                        typeof document.createElement !== 'function') return;
                var state = {form: form, fields: {}, submissionId: uuid(), impression: false, started: false};
                ['cj_analytics_visit_token', 'cj_analytics_page_view_id', 'cj_analytics_submission_id'].forEach(function (name) {
                    var field = form.querySelector('input[name="' + name + '"]');
                    if (!field) {
                        field = document.createElement('input');
                        field.type = 'hidden';
                        field.name = name;
                        form.appendChild(field);
                    }
                    state.fields[name] = field;
                });
                formStates.push(state);
                function started(event) {
                    if (suspended || state.started || event.isTrusted !== true || !event.target) return;
                    var tagName = String(event.target.tagName || '').toLowerCase();
                    var type = String(event.target.type || '').toLowerCase();
                    if (['input', 'textarea', 'select'].indexOf(tagName) < 0 ||
                            ['hidden', 'submit', 'reset', 'button', 'file', 'password'].indexOf(type) >= 0) return;
                    state.started = true;
                    // Never read names, field values, keystrokes, email or message contents.
                    enqueue('form_started', null, {form_id: 'contact', initiator: 'manual'});
                }
                listen(form, 'input', started, true);
                listen(form, 'change', started, true);
                listen(form, 'submit', function (event) {
                    if (suspended) return;
                    state.submissionId = uuid();
                    syncFormFields();
                    enqueue('form_submit_attempt', null, {form_id: 'contact', target_path: '/send_email',
                        navigation_cause: 'form_submit', initiator: event.isTrusted === true ? 'manual' : 'unknown'});
                    sendPendingOnExit();
                }, true);
            });
            syncFormFields();
            if (!formStates.length) return;
            var observing = false;
            if (typeof window.IntersectionObserver === 'function') {
                try {
                    var observer = new window.IntersectionObserver(function () {
                        try { checkFormImpressions(); } catch (_) {}
                    }, {threshold: [0, 0.01]});
                    formStates.forEach(function (state) { observer.observe(state.form); });
                    observing = true;
                } catch (_) { /* Bounding boxes still work on older browsers. */ }
            }
            if (!observing) {
                var checkScheduled = false;
                listen(window, 'scroll', function () {
                    if (checkScheduled) return;
                    checkScheduled = true;
                    window.setTimeout(function () {
                        checkScheduled = false;
                        try { checkFormImpressions(); } catch (_) {}
                    }, 150);
                });
            }
            listen(window, 'resize', checkFormImpressions);
            checkFormImpressions();
        }

        function attachLifecycle() {
            listen(document, 'visibilitychange', function () {
                tick();
                var nextVisible = document.visibilityState === 'visible';
                if (nextVisible === visible) return;
                visible = nextVisible;
                // Browsers may announce visibility before pageshow on a cached
                // document. The restore event starts its next observed residency.
                if (suspended) return;
                enqueue(visible ? 'page_visible' : 'page_hidden');
                if (!visible) { flushPlayback(); sendPendingOnExit(); }
                else { checkFormImpressions(); flush(); }
                scheduleHeartbeat();
            });
            listen(window, 'pagehide', function () {
                if (suspended) return;
                tick();
                flushPlayback();
                enqueue('page_exit');
                leaving = true;
                suspended = true;
                scheduleHeartbeat();
                sendPendingOnExit();
            });
            listen(window, 'pageshow', function (event) {
                if (!event.persisted || !suspended) return;
                tick(); // Skip the time the document was in the back/forward cache.
                leaving = false;
                suspended = false;
                visible = document.visibilityState === 'visible';
                enqueue('page_restored', null, {navigation_type: 'restore', navigation_cause: 'history', initiator: 'unknown'});
                checkFormImpressions();
                scheduleHeartbeat();
                flush();
            });
            scheduleHeartbeat();
        }

        function recordPlayRequest(interaction, event) {
            if (!videoId || !event || event.isTrusted !== true ||
                    ['play_button', 'replay_button'].indexOf(interaction) < 0) return;
            pendingPlayRequest = {interaction: interaction, at: clock()};
            enqueue('video_play_requested', readPlayback(), {initiator: 'manual', interaction: interaction});
        }

        function playbackInitiator() {
            var result = {initiator: 'unknown', interaction: 'unknown'};
            if (pendingPlayRequest && clock() - pendingPlayRequest.at <= 30000) {
                result = {initiator: 'manual', interaction: pendingPlayRequest.interaction};
            }
            pendingPlayRequest = null;
            return result;
        }

        function metric(value, allowZero) {
            return typeof value === 'number' && Number.isFinite(value) &&
                value >= (allowZero ? 0 : Number.MIN_VALUE) && value <= MAX_SECONDS ?
                Math.round(value * 1000) / 1000 : null;
        }

        function attachPlayer(player) {
            if (!player || typeof player.addEventListener !== 'function') return;
            var started = false;
            var ended = false;
            var paused = false;
            var seeking = false;
            var lastProgressAt = Date.now();
            var lastProgressSignature = '';
            var reached = 0;
            var milestones = [25, 50, 75, 90];

            function snapshot() {
                var position = null;
                var duration = null;
                var played = null;
                try { position = metric(player.currentTime, true); } catch (_) {}
                try { duration = metric(player.duration, false); } catch (_) {}
                try {
                    var ranges = player.played;
                    if (ranges && Number.isInteger(ranges.length) && ranges.length >= 0 && ranges.length <= 1000 &&
                            typeof ranges.start === 'function' && typeof ranges.end === 'function') {
                        var total = 0;
                        for (var i = 0; i < ranges.length; i += 1) {
                            var start = metric(ranges.start(i), true);
                            var finish = metric(ranges.end(i), true);
                            if (start === null || finish === null || finish < start) throw new Error('Invalid played range');
                            total += finish - start;
                        }
                        played = metric(duration === null ? total : Math.min(total, duration), true);
                    }
                } catch (_) { played = null; }
                return {position_seconds: position, duration_seconds: duration, played_seconds: played};
            }
            readPlayback = snapshot;

            function progress(force) {
                if (!started || ended || seeking) return;
                var metrics = snapshot();
                var signature = JSON.stringify(metrics);
                if (signature === lastProgressSignature) return;
                var coverage = metrics.duration_seconds && metrics.played_seconds !== null ?
                    100 * metrics.played_seconds / metrics.duration_seconds : null;
                var next = reached;
                while (next < milestones.length && coverage !== null && coverage >= milestones[next]) next += 1;
                if (!force && next === reached && Date.now() - lastProgressAt < 15000) return;
                reached = next;
                lastProgressAt = Date.now();
                lastProgressSignature = signature;
                enqueue('video_progress', metrics);
            }

            function on(name, action) {
                player.addEventListener(name, function () {
                    try { action(); } catch (_) { /* Telemetry must never interrupt the player. */ }
                });
            }
            function recordStart() {
                if (!started) {
                    started = true;
                    lastProgressAt = Date.now();
                    enqueue('video_started', snapshot(), playbackInitiator());
                } else if (paused || ended) {
                    enqueue('video_resumed', snapshot(), playbackInitiator());
                }
                paused = false;
                ended = false;
            }
            on('playing', recordStart);
            on('timeupdate', function () { progress(false); });
            on('pause', function () {
                progress(true);
                if (started && !ended && !paused && player.ended !== true) {
                    paused = true;
                    enqueue('video_paused', snapshot(), {initiator: 'unknown', interaction: 'unknown'});
                }
            });
            on('seeking', function () { seeking = true; });
            on('seeked', function () {
                if (seeking && started) enqueue('video_seeked', snapshot(), {initiator: 'unknown', interaction: 'unknown'});
                seeking = false;
            });
            on('ended', function () {
                if (ended) return;
                ended = true;
                enqueue('video_ended', snapshot());
                sendPendingOnExit();
            });
            flushPlayback = function () { try { progress(true); } catch (_) {} };
            // A slow script download may attach after the player emitted its first playing event.
            try {
                if (player.paused === false && player.ended !== true) recordStart();
            } catch (_) { /* Wait for a player event if the SDK state is not ready. */ }
        }

        var initialized = initialise(false);
        window.codejetAnalytics = {
            recordPlayRequest: function (interaction, event) {
                try { recordPlayRequest(interaction, event); } catch (_) {}
            },
            // The application must call this explicitly before a video-end redirect.
            // Current pages reveal an end card; they do not redirect automatically.
            recordAutomaticNavigation: function (target) {
                try { recordNavigation(target, 'video_end', true); } catch (_) {}
            }
        };
        // An unusually slow analytics download may follow an actual poster click.
        var early = window.codejetEarlyPlayRequests;
        if (Array.isArray(early)) early.slice(-4).forEach(function (interaction) {
            // Only the demo's trusted-click bridge writes this bounded in-memory queue.
            recordPlayRequest(interaction, {isTrusted: true});
        });
        window.codejetEarlyPlayRequests = [];
        if ((page === '/demo' || page === '/retail-analytics-software') && videoId) attachPlayer(window.codejetDemoPlayer);
        attachNavigation();
        attachForms();
        attachLifecycle();
        initialized.then(function (ok) { if (ok) flush(); });
    } catch (_) {
        // Analytics is optional; the page and Cloudflare player remain usable.
    }
}());
