/**
 * Tests for LoadingManager "latestOnly" fetch mode.
 *
 * Run: node tests/latestOnly.test.cjs
 *
 * This file is self-contained — it re-implements the minimal LoadingManager
 * logic (matching src/LoadingManager.js) with mocked dependencies so it can
 * be executed directly by Node.js without a build step.
 */

// ── Minimal mock infrastructure ────────────────────────────────────────────

let _now = 0;
const TUtil = {
    now: () => ++_now,
    isDefined: v => v !== undefined && v !== null,
    getLoadTargetName: name => `load-${name}`,
};

const TargetUtil = {
    markFetchAction(tmodel) {
        const key = tmodel.key;
        if (typeof tmodel.targets[key] === 'object') {
            tmodel.targets[key].fetchAction = true;
        }
    },
    shouldActivateNextTarget() {},
    activateSingleTarget() {},
};

let scheduleCalls = [];
const getRunScheduler = () => ({
    schedule(delay, tag) { scheduleCalls.push(tag); },
});

// ── LoadingManager (mirrors src/LoadingManager.js) ────────────────────────

class LoadingManager {
    constructor() {
        this.cacheMap = {};
        this.tmodelKeyMap = {};
        this.fetchingAPIMap = {};
        this.fetchingImageMap = {};
        this.fetchSeq = 0;
        // Collect AJAX calls for test assertions
        this._ajaxCalls = [];
    }

    clear() {
        this.tmodelKeyMap = {};
        this.fetchingAPIMap = {};
        this.fetchingImageMap = {};
        this.fetchSeq = 0;
        this._ajaxCalls = [];
    }

    fetchCommon(fetchId, cacheId, tmodel, fetchMap, fetchFn, latestOnly) {
        TargetUtil.markFetchAction(tmodel);

        if (!this.isFetched(cacheId)) {
            if (!fetchMap[fetchId]) {
                fetchMap[fetchId] = {
                    fetchId, cacheId,
                    startTime: TUtil.now(),
                    targets: [{ tmodel, targetName: tmodel.key }],
                    fetchMap
                };
                fetchFn();
            }
        } else if (!fetchMap[fetchId]) {
            fetchMap[fetchId] = {
                fetchId, cacheId,
                startTime: TUtil.now(),
                targets: [{ tmodel, targetName: tmodel.key }],
                fetchMap
            };
        }

        this.addToTModelKeyMap(tmodel, tmodel.key, fetchId, cacheId, latestOnly);
        return fetchId;
    }

    fetch(tmodel, urlOrConfig, query, cacheId) {
        if (urlOrConfig && typeof urlOrConfig === 'object' && !Array.isArray(urlOrConfig)) {
            const { url, cacheId: cfgCacheId, latestOnly, ...cfgQuery } = urlOrConfig;
            this.fetchOne(tmodel, url, cfgQuery, cfgCacheId ?? cacheId, latestOnly);
            return;
        }
        const urls = Array.isArray(urlOrConfig) ? urlOrConfig : [urlOrConfig];
        urls.forEach(singleUrl => {
            this.fetchOne(tmodel, singleUrl, query, cacheId);
        });
    }

    fetchOne(tmodel, url, query, cacheId, latestOnly) {
        const fetchId = this.getFetchKey(tmodel, url, query);
        this.fetchCommon(fetchId, cacheId, tmodel, this.fetchingAPIMap, () => {
            this.ajaxAPI(url, query, this.fetchingAPIMap[fetchId]);
        }, latestOnly);
    }

    getFetchKey(tmodel, url, query) {
        const base = query
            ? `${tmodel.oid}_${url}_${tmodel.getTargetCycle(tmodel.key)}_${JSON.stringify(query)}`
            : `${tmodel.oid}_${url}_${tmodel.getTargetCycle(tmodel.key)}`;
        return `${base}_${++this.fetchSeq}`;
    }

    getTModelKey(tmodel, targetName) {
        return `test_${tmodel.oid}_${targetName}`;
    }

    addToTModelKeyMap(tmodel, targetName, fetchId, cacheId, latestOnly) {
        const key = this.getTModelKey(tmodel, targetName);
        const loadTargetName = TUtil.getLoadTargetName(targetName);

        // latestOnly: invalidate all prior in-flight fetches for this target
        if (latestOnly && this.tmodelKeyMap[key]) {
            delete this.tmodelKeyMap[key];
        }

        const loadingComplete = this.isLoadingComplete(tmodel, targetName);

        if (loadingComplete || !this.tmodelKeyMap[key] || !tmodel.val(loadTargetName)) {
            this.tmodelKeyMap[key] ??= {
                fetchMap: {}, entryCount: 0, resultCount: 0,
                errorCount: 0, activeIndex: 0, accessIndex: 0
            };
            tmodel.val(loadTargetName, []);
        }

        if (!this.tmodelKeyMap[key].fetchMap[fetchId]) {
            this.tmodelKeyMap[key].fetchMap[fetchId] = { fetchId };
        }

        this.tmodelKeyMap[key].fetchMap[fetchId].order = this.tmodelKeyMap[key].entryCount;
        this.tmodelKeyMap[key].entryCount++;
        tmodel.val(loadTargetName).push(undefined);

        if (cacheId && this.isFetched(cacheId)) {
            this.fetchingAPIMap[fetchId].startTime = TUtil.now();
            this.handleSuccess(this.fetchingAPIMap[fetchId], this.cacheMap[cacheId].result);
        }
    }

    isLoading(tmodel, targetName) {
        const key = this.getTModelKey(tmodel, targetName);
        return this.tmodelKeyMap[key];
    }

    isLoadingSuccessful(tmodel, targetName) {
        const key = this.getTModelKey(tmodel, targetName);
        return this.tmodelKeyMap[key] &&
            this.tmodelKeyMap[key].resultCount === this.tmodelKeyMap[key].entryCount;
    }

    isLoadingComplete(tmodel, targetName) {
        const key = this.getTModelKey(tmodel, targetName);
        return this.tmodelKeyMap[key]
            ? this.tmodelKeyMap[key].resultCount === this.tmodelKeyMap[key].entryCount
            && this.tmodelKeyMap[key].activeIndex === this.tmodelKeyMap[key].entryCount
            && this.tmodelKeyMap[key].resultCount === tmodel.getTargetCycles(targetName)
            : false;
    }

    isFetched(cacheId) {
        return this.cacheMap[cacheId]?.success ?? false;
    }

    calculateTargetStatus(tmodel, key) {
        const cycle = tmodel.getTargetCycle(key);
        const cycles = tmodel.getTargetCycles(key);
        if (tmodel.isTargetInLoop(key) || cycle < cycles - 1) {
            return 'active';
        } else if (!this.isLoadingSuccessful(tmodel, key)) {
            return 'fetching';
        } else {
            return 'done';
        }
    }

    handleSuccess(fetchStatus, result) {
        const fetchTime = TUtil.now();
        const { fetchId, cacheId, startTime, targets, fetchMap } = fetchStatus;
        const res = { fetchingPeriod: fetchTime - startTime, success: true, result };

        targets.forEach(({ tmodel, targetName }) => {
            const key = this.getTModelKey(tmodel, targetName);
            const tmodelEntry = this.tmodelKeyMap[key];
            const loadTargetName = TUtil.getLoadTargetName(targetName);

            if (!tmodelEntry || !tmodelEntry.fetchMap[fetchId]) {
                return;
            }

            const fetchEntry = tmodelEntry.fetchMap[fetchId];
            this.callOnSuccessHandler(tmodel, targetName, { ...res, order: fetchEntry.order });

            let targetResults = tmodel.val(loadTargetName);
            if (targetResults) {
                if (!TUtil.isDefined(targetResults[fetchEntry.order])) {
                    tmodelEntry.resultCount++;
                }
                targetResults[fetchEntry.order] = res.result;
            }

            tmodel.val(targetName, res.result);

            const newStatus = this.calculateTargetStatus(tmodel, targetName);
            tmodel.setTargetStatus(targetName, newStatus);
            tmodel.setLastUpdate(targetName);
            TargetUtil.shouldActivateNextTarget(tmodel, targetName);
        });

        delete fetchMap[fetchId];

        if (cacheId) {
            this.cacheMap[cacheId] = res;
        }
        getRunScheduler().schedule(0, `api_success_${fetchId}`);
    }

    handleError(fetchStatus, error) {
        const fetchTime = TUtil.now();
        const { fetchId, cacheId, startTime, targets, fetchMap } = fetchStatus;

        targets.forEach(({ tmodel, targetName }) => {
            const key = this.getTModelKey(tmodel, targetName);
            const tmodelEntry = this.tmodelKeyMap[key];
            const loadTargetName = TUtil.getLoadTargetName(targetName);

            if (!tmodelEntry || !tmodelEntry.fetchMap[fetchId]) {
                return;
            }

            const fetchEntry = tmodelEntry.fetchMap[fetchId];

            const res = {
                fetchingPeriod: fetchTime - startTime,
                success: false,
                order: fetchEntry.order,
                error
            };

            let targetResults = tmodel.val(loadTargetName);
            if (targetResults) {
                if (!TUtil.isDefined(targetResults[fetchEntry.order])) {
                    tmodelEntry.resultCount++;
                }
                targetResults[fetchEntry.order] = res;
            }

            tmodel.val(targetName, res);
            tmodelEntry.errorCount++;
            this.callOnErrorHandler(tmodel, targetName);

            const newStatus = this.calculateTargetStatus(tmodel, targetName);
            tmodel.setTargetStatus(targetName, newStatus);
            tmodel.setLastUpdate(targetName);
            TargetUtil.shouldActivateNextTarget(tmodel, targetName);
        });

        delete fetchMap[fetchId];

        if (cacheId) {
            delete this.cacheMap[cacheId];
        }
        getRunScheduler().schedule(0, `api_error_${fetchId}`);
    }

    callOnSuccessHandler(tmodel, targetName, res) {
        const onSuccess = tmodel.targets[targetName]?.onSuccess;
        if (onSuccess) {
            if (typeof onSuccess === 'function') {
                onSuccess.call(tmodel, res);
            }
        }
    }

    callOnErrorHandler(tmodel, targetName) {
        const onError = tmodel.targets[targetName]?.onError;
        if (onError) {
            if (typeof onError === 'function') {
                onError.call(tmodel, tmodel.val(targetName));
            }
        }
    }

    ajaxAPI(url, query, fetchStatus) {
        this._ajaxCalls.push({ url, query, fetchStatus });
    }
}

// ── Test helpers ───────────────────────────────────────────────────────────

function createTModel(oid, targetName) {
    const store = {};
    const statusMap = {};
    const lastUpdateMap = {};
    return {
        oid,
        key: targetName,
        targets: { [targetName]: { fetchAction: false } },
        val(name, value) {
            if (arguments.length === 2) {
                store[name] = value;
            }
            return store[name];
        },
        getTargetCycle() { return 0; },
        getTargetCycles() { return 1; },
        isTargetInLoop() { return false; },
        setTargetStatus(name, status) { statusMap[name] = status; },
        getTargetStatus(name) { return statusMap[name]; },
        setLastUpdate(name) { lastUpdateMap[name] = TUtil.now(); },
        getLastUpdate(name) { return lastUpdateMap[name]; },
        _store: store,
        _statusMap: statusMap,
    };
}

let passed = 0;
let failed = 0;

function assert(condition, message) {
    if (condition) {
        passed++;
    } else {
        failed++;
        console.error(`  FAIL: ${message}`);
    }
}

function assertEqual(actual, expected, message) {
    if (actual === expected) {
        passed++;
    } else {
        failed++;
        console.error(`  FAIL: ${message} — expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)}`);
    }
}

function test(name, fn) {
    console.log(`\n  ${name}`);
    try {
        fn();
    } catch (e) {
        failed++;
        console.error(`  ERROR: ${e.message}`);
        console.error(e.stack);
    }
}

// ── Tests ──────────────────────────────────────────────────────────────────

console.log('\n=== LoadingManager latestOnly tests ===');

test('Backward compatibility: without latestOnly, all results stored in order', () => {
    const loader = new LoadingManager();
    const tm = createTModel('m1', 'fetch');

    // First fetch (no latestOnly)
    loader.fetch(tm, '/api/v1');
    const fetch1 = loader._ajaxCalls[0];

    // Second fetch (no latestOnly)
    tm.key = 'fetch';
    loader.fetch(tm, '/api/v2');
    const fetch2 = loader._ajaxCalls[1];

    // First fetch resolves
    loader.handleSuccess(fetch1.fetchStatus, { data: 'first' });
    // Second fetch resolves
    loader.handleSuccess(fetch2.fetchStatus, { data: 'second' });

    const results = tm.val('load-fetch');
    assertEqual(results.length, 2, 'should have 2 result slots');
    assertEqual(results[0].data, 'first', 'first result stored at index 0');
    assertEqual(results[1].data, 'second', 'second result stored at index 1');
    assert(loader.isLoadingSuccessful(tm, 'fetch'), 'loading should be successful');
});

test('Backward compatibility: without latestOnly, all onSuccess callbacks fire', () => {
    const loader = new LoadingManager();
    let successCount = 0;
    const tm = createTModel('m2', 'fetch');
    tm.targets.fetch.onSuccess = () => { successCount++; };

    loader.fetch(tm, '/api/v1');
    const fetch1 = loader._ajaxCalls[0];

    tm.key = 'fetch';
    loader.fetch(tm, '/api/v2');
    const fetch2 = loader._ajaxCalls[1];

    loader.handleSuccess(fetch1.fetchStatus, { data: 'first' });
    loader.handleSuccess(fetch2.fetchStatus, { data: 'second' });

    assertEqual(successCount, 2, 'both onSuccess callbacks should fire');
});

test('latestOnly: only latest result is stored, old results discarded', () => {
    const loader = new LoadingManager();
    const tm = createTModel('m3', 'fetch');

    // First fetch with latestOnly
    loader.fetch(tm, { url: '/api/search', latestOnly: true, q: 'a' });
    const fetch1 = loader._ajaxCalls[0];

    // Second fetch with latestOnly (simulates typing "ab")
    tm.key = 'fetch';
    loader.fetch(tm, { url: '/api/search', latestOnly: true, q: 'ab' });
    const fetch2 = loader._ajaxCalls[1];

    // Third fetch with latestOnly (simulates typing "abc")
    tm.key = 'fetch';
    loader.fetch(tm, { url: '/api/search', latestOnly: true, q: 'abc' });
    const fetch3 = loader._ajaxCalls[2];

    // Old fetches resolve AFTER new ones
    loader.handleSuccess(fetch1.fetchStatus, { data: 'a' });
    loader.handleSuccess(fetch2.fetchStatus, { data: 'ab' });
    loader.handleSuccess(fetch3.fetchStatus, { data: 'abc' });

    // Only the latest result should be in the tmodel value
    assertEqual(tm.val('fetch')?.data, 'abc', 'only latest result in tmodel value');

    // Loading state should show successful (1 entry, 1 result)
    assert(loader.isLoadingSuccessful(tm, 'fetch'), 'loading should be successful');

    const entry = loader.isLoading(tm, 'fetch');
    assertEqual(entry.entryCount, 1, 'should have exactly 1 entry');
    assertEqual(entry.resultCount, 1, 'should have exactly 1 result');
});

test('latestOnly: old onSuccess does NOT fire', () => {
    const loader = new LoadingManager();
    let successResults = [];
    const tm = createTModel('m4', 'fetch');
    tm.targets.fetch.onSuccess = (res) => { successResults.push(res.result); };

    // Fetch 1
    loader.fetch(tm, { url: '/api/search', latestOnly: true, q: 'a' });
    const fetch1 = loader._ajaxCalls[0];

    // Fetch 2 (supersedes fetch 1)
    tm.key = 'fetch';
    loader.fetch(tm, { url: '/api/search', latestOnly: true, q: 'ab' });
    const fetch2 = loader._ajaxCalls[1];

    // Fetch 1 resolves first (out of order)
    loader.handleSuccess(fetch1.fetchStatus, { data: 'stale' });
    assertEqual(successResults.length, 0, 'old onSuccess should NOT fire');

    // Fetch 2 resolves
    loader.handleSuccess(fetch2.fetchStatus, { data: 'fresh' });
    assertEqual(successResults.length, 1, 'latest onSuccess fires once');
    assertEqual(successResults[0].data, 'fresh', 'latest result in callback');
});

test('latestOnly: old onError does NOT fire when superseded', () => {
    const loader = new LoadingManager();
    let errorCount = 0;
    const tm = createTModel('m5', 'fetch');
    tm.targets.fetch.onError = () => { errorCount++; };

    // Fetch 1
    loader.fetch(tm, { url: '/api/search', latestOnly: true, q: 'a' });
    const fetch1 = loader._ajaxCalls[0];

    // Fetch 2 supersedes fetch 1
    tm.key = 'fetch';
    loader.fetch(tm, { url: '/api/search', latestOnly: true, q: 'ab' });
    const fetch2 = loader._ajaxCalls[1];

    // Fetch 1 fails
    loader.handleError(fetch1.fetchStatus, 'timeout');
    assertEqual(errorCount, 0, 'superseded fetch onError should NOT fire');

    // Fetch 2 succeeds
    loader.handleSuccess(fetch2.fetchStatus, { data: 'ok' });
    assert(loader.isLoadingSuccessful(tm, 'fetch'), 'loading successful after latest succeeds');
});

test('latestOnly: latest fetch error DOES fire onError', () => {
    const loader = new LoadingManager();
    let errorCount = 0;
    const tm = createTModel('m6', 'fetch');
    tm.targets.fetch.onError = () => { errorCount++; };

    // Fetch 1
    loader.fetch(tm, { url: '/api/search', latestOnly: true, q: 'a' });
    const fetch1 = loader._ajaxCalls[0];

    // Fetch 2 supersedes fetch 1
    tm.key = 'fetch';
    loader.fetch(tm, { url: '/api/search', latestOnly: true, q: 'ab' });
    const fetch2 = loader._ajaxCalls[1];

    // Fetch 1 resolves (discarded)
    loader.handleSuccess(fetch1.fetchStatus, { data: 'stale' });

    // Fetch 2 fails
    loader.handleError(fetch2.fetchStatus, 'server error');
    assertEqual(errorCount, 1, 'latest fetch onError should fire');
});

test('latestOnly: loading state stays "fetching" until latest completes', () => {
    const loader = new LoadingManager();
    const tm = createTModel('m7', 'fetch');

    // Fetch 1
    loader.fetch(tm, { url: '/api/search', latestOnly: true, q: 'a' });
    const fetch1 = loader._ajaxCalls[0];

    // While fetch 1 is in-flight, status should be fetching
    assertEqual(loader.calculateTargetStatus(tm, 'fetch'), 'fetching', 'status is fetching while in-flight');

    // Fetch 2 supersedes fetch 1
    tm.key = 'fetch';
    loader.fetch(tm, { url: '/api/search', latestOnly: true, q: 'ab' });
    const fetch2 = loader._ajaxCalls[1];

    // Status should STILL be fetching (new fetch in-flight)
    assertEqual(loader.calculateTargetStatus(tm, 'fetch'), 'fetching', 'status stays fetching after supersede');

    // Old fetch resolves — should NOT change status
    loader.handleSuccess(fetch1.fetchStatus, { data: 'stale' });
    assertEqual(loader.calculateTargetStatus(tm, 'fetch'), 'fetching', 'status stays fetching after stale resolve');
    assert(!loader.isLoadingSuccessful(tm, 'fetch'), 'not successful yet');

    // Latest fetch resolves
    loader.handleSuccess(fetch2.fetchStatus, { data: 'fresh' });
    assertEqual(loader.calculateTargetStatus(tm, 'fetch'), 'done', 'status is done after latest resolves');
    assert(loader.isLoadingSuccessful(tm, 'fetch'), 'loading successful');
});

test('latestOnly: rapid typing (5 keystrokes) — only last result wins', () => {
    const loader = new LoadingManager();
    let successCount = 0;
    const tm = createTModel('m8', 'fetch');
    tm.targets.fetch.onSuccess = () => { successCount++; };

    const fetches = [];
    for (let i = 0; i < 5; i++) {
        tm.key = 'fetch';
        loader.fetch(tm, { url: '/api/search', latestOnly: true, q: 'query' + i });
        fetches.push(loader._ajaxCalls[i]);
    }

    // All old fetches resolve in reverse order (slowest first)
    for (let i = 0; i < 4; i++) {
        loader.handleSuccess(fetches[i].fetchStatus, { data: 'result' + i });
    }
    assertEqual(successCount, 0, 'no onSuccess for superseded fetches');

    // Latest fetch resolves
    loader.handleSuccess(fetches[4].fetchStatus, { data: 'final' });
    assertEqual(successCount, 1, 'only one onSuccess for the latest');
    assertEqual(tm.val('fetch')?.data, 'final', 'only final result stored');

    const entry = loader.isLoading(tm, 'fetch');
    assertEqual(entry.entryCount, 1, '1 entry total');
    assertEqual(entry.resultCount, 1, '1 result total');
});

test('latestOnly: repeated click — first discarded, second succeeds', () => {
    const loader = new LoadingManager();
    const tm = createTModel('m9', 'fetch');

    // First click
    loader.fetch(tm, { url: '/api/action', latestOnly: true });
    const fetch1 = loader._ajaxCalls[0];

    // Second click (before first completes)
    tm.key = 'fetch';
    loader.fetch(tm, { url: '/api/action', latestOnly: true });
    const fetch2 = loader._ajaxCalls[1];

    // First completes (discarded)
    loader.handleSuccess(fetch1.fetchStatus, { id: 1 });
    assert(!loader.isLoadingSuccessful(tm, 'fetch'), 'not done yet — latest still pending');

    // Second completes (accepted)
    loader.handleSuccess(fetch2.fetchStatus, { id: 2 });
    assert(loader.isLoadingSuccessful(tm, 'fetch'), 'done after latest completes');
    assertEqual(tm.val('fetch')?.id, 2, 'second click result used');
});

test('latestOnly: failure then success — first error discarded, second success wins', () => {
    const loader = new LoadingManager();
    let successCount = 0;
    let errorCount = 0;
    const tm = createTModel('m10', 'fetch');
    tm.targets.fetch.onSuccess = () => { successCount++; };
    tm.targets.fetch.onError = () => { errorCount++; };

    // Fetch 1
    loader.fetch(tm, { url: '/api/search', latestOnly: true, q: 'a' });
    const fetch1 = loader._ajaxCalls[0];

    // Fetch 2 supersedes
    tm.key = 'fetch';
    loader.fetch(tm, { url: '/api/search', latestOnly: true, q: 'ab' });
    const fetch2 = loader._ajaxCalls[1];

    // Fetch 1 fails (superseded — should be discarded)
    loader.handleError(fetch1.fetchStatus, 'network error');
    assertEqual(errorCount, 0, 'superseded error not reported');
    assert(!loader.isLoadingSuccessful(tm, 'fetch'), 'still loading');

    // Fetch 2 succeeds
    loader.handleSuccess(fetch2.fetchStatus, { data: 'recovered' });
    assertEqual(successCount, 1, 'latest success reported');
    assertEqual(tm.val('fetch')?.data, 'recovered', 'recovered result stored');
    assert(loader.isLoadingSuccessful(tm, 'fetch'), 'loading complete');
});

test('latestOnly: result array only contains latest entry', () => {
    const loader = new LoadingManager();
    const tm = createTModel('m11', 'fetch');

    // 3 rapid fetches
    loader.fetch(tm, { url: '/api/1', latestOnly: true });
    const f1 = loader._ajaxCalls[0];

    tm.key = 'fetch';
    loader.fetch(tm, { url: '/api/2', latestOnly: true });
    const f2 = loader._ajaxCalls[1];

    tm.key = 'fetch';
    loader.fetch(tm, { url: '/api/3', latestOnly: true });
    const f3 = loader._ajaxCalls[2];

    // Only the latest result array should exist
    const results = tm.val('load-fetch');
    assertEqual(results.length, 1, 'only 1 slot in results array (reset on each latestOnly)');

    // Resolve all
    loader.handleSuccess(f1.fetchStatus, 'old1');
    loader.handleSuccess(f2.fetchStatus, 'old2');
    loader.handleSuccess(f3.fetchStatus, 'new');

    assertEqual(results.length, 1, 'still 1 slot');
    assertEqual(results[0], 'new', 'only new result in array');
});

test('latestOnly: global fetchMap cleanup still happens for superseded fetches', () => {
    const loader = new LoadingManager();
    const tm = createTModel('m12', 'fetch');

    loader.fetch(tm, { url: '/api/1', latestOnly: true });
    const f1 = loader._ajaxCalls[0];
    const f1Id = f1.fetchStatus.fetchId;

    tm.key = 'fetch';
    loader.fetch(tm, { url: '/api/2', latestOnly: true });
    const f2 = loader._ajaxCalls[1];

    // f1 is still in fetchingAPIMap before resolving
    assert(loader.fetchingAPIMap[f1Id] !== undefined, 'f1 in fetchingAPIMap before resolve');

    // f1 resolves (superseded)
    loader.handleSuccess(f1.fetchStatus, 'stale');

    // f1 should be cleaned up from global map
    assertEqual(loader.fetchingAPIMap[f1Id], undefined, 'f1 cleaned from fetchingAPIMap');
});

test('latestOnly: tmodel value not overwritten by stale result', () => {
    const loader = new LoadingManager();
    const tm = createTModel('m13', 'fetch');

    loader.fetch(tm, { url: '/api/1', latestOnly: true });
    const f1 = loader._ajaxCalls[0];

    tm.key = 'fetch';
    loader.fetch(tm, { url: '/api/2', latestOnly: true });
    const f2 = loader._ajaxCalls[1];

    // Latest resolves first
    loader.handleSuccess(f2.fetchStatus, { data: 'new' });
    assertEqual(tm.val('fetch')?.data, 'new', 'latest result set');

    // Stale resolves after — should NOT overwrite
    loader.handleSuccess(f1.fetchStatus, { data: 'stale' });
    assertEqual(tm.val('fetch')?.data, 'new', 'stale result did NOT overwrite');
});

test('latestOnly: mixed — first without, second with latestOnly', () => {
    const loader = new LoadingManager();
    let successCount = 0;
    const tm = createTModel('m14', 'fetch');
    tm.targets.fetch.onSuccess = () => { successCount++; };

    // First fetch WITHOUT latestOnly
    loader.fetch(tm, '/api/1');
    const f1 = loader._ajaxCalls[0];

    // Second fetch WITH latestOnly
    tm.key = 'fetch';
    loader.fetch(tm, { url: '/api/2', latestOnly: true });
    const f2 = loader._ajaxCalls[1];

    // First resolves — superseded by latestOnly reset
    loader.handleSuccess(f1.fetchStatus, { data: 'old' });
    assertEqual(successCount, 0, 'first fetch callback suppressed by latestOnly reset');

    // Second resolves
    loader.handleSuccess(f2.fetchStatus, { data: 'new' });
    assertEqual(successCount, 1, 'second fetch callback fires');
});

test('latestOnly: setLastUpdate only called for latest fetch', () => {
    const loader = new LoadingManager();
    const tm = createTModel('m15', 'fetch');

    // Seed an initial lastUpdate so we have a baseline to compare
    tm.setLastUpdate('fetch');
    const beforeUpdate = tm.getLastUpdate('fetch');

    loader.fetch(tm, { url: '/api/1', latestOnly: true });
    const f1 = loader._ajaxCalls[0];

    tm.key = 'fetch';
    loader.fetch(tm, { url: '/api/2', latestOnly: true });
    const f2 = loader._ajaxCalls[1];

    // Stale resolves — should NOT advance lastUpdate
    loader.handleSuccess(f1.fetchStatus, 'old');
    const afterStale = tm.getLastUpdate('fetch');
    assertEqual(afterStale, beforeUpdate, 'setLastUpdate NOT called for stale fetch');

    // Latest resolves — should advance lastUpdate
    loader.handleSuccess(f2.fetchStatus, 'new');
    const afterLatest = tm.getLastUpdate('fetch');
    assert(afterLatest > afterStale, 'setLastUpdate called for latest fetch');
});

// ── Summary ────────────────────────────────────────────────────────────────

console.log(`\n${'='.repeat(50)}`);
console.log(`  ${passed} passed, ${failed} failed`);
console.log(`${'='.repeat(50)}\n`);

process.exit(failed > 0 ? 1 : 0);
