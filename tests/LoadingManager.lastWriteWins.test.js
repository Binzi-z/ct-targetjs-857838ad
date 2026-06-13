/**
 * Tests for LoadingManager "last write wins" async fetch semantics.
 *
 * Covers: epoch-based staleness detection, XHR abort, deduplication,
 * transition modes (skip/wait/parallel), animation pause/resume integration,
 * deep completion checks, and loading state cleanup.
 */

// --- Mocks ---

class MockXHR {
    constructor() {
        this.readyState = 0;
        this.status = 0;
        this.responseText = '';
        this.aborted = false;
        this.onreadystatechange = null;
        this._url = '';
        this._method = '';
        MockXHR.instances.push(this);
    }
    open(method, url) {
        this._method = method;
        this._url = url;
    }
    setRequestHeader() {}
    send() {
        this.readyState = 1;
    }
    abort() {
        this.aborted = true;
        this.readyState = 4;
        this.status = 0;
        if (this.onreadystatechange) {
            this.onreadystatechange();
        }
    }
    respond(status, responseText) {
        this.readyState = 4;
        this.status = status;
        this.responseText = responseText;
        if (this.onreadystatechange) {
            this.onreadystatechange();
        }
    }
}
MockXHR.instances = [];

// Mock $Dom.ajax to use MockXHR
jest.mock('../src/$Dom.js', () => ({
    $Dom: {
        ajax: jest.fn((query) => {
            const xhr = new MockXHR();
            xhr.open(query.type || 'GET', query.url);
            xhr.onreadystatechange = function () {
                if (xhr.readyState === 4) {
                    if (xhr.status === 200) {
                        const response = query.dataType === 'json'
                            ? JSON.parse(xhr.responseText)
                            : xhr.responseText;
                        query.success(response);
                    } else {
                        query.error(xhr.status);
                    }
                }
            };
            xhr.send();
            return xhr;
        })
    }
}));

// Mock App.js
const mockSchedule = jest.fn();
const mockPauseTModel = jest.fn();

jest.mock('../src/App.js', () => ({
    getRunScheduler: () => ({ schedule: mockSchedule }),
    getAnimationManager: () => ({ pauseTModel: mockPauseTModel })
}));

// Mock TUtil
jest.mock('../src/TUtil.js', () => ({
    TUtil: {
        now: () => Date.now(),
        isDefined: (v) => v !== undefined && v !== null,
        getLoadTargetName: (name) => `load-${name}`
    }
}));

// Mock TargetUtil
jest.mock('../src/TargetUtil.js', () => ({
    TargetUtil: {
        markFetchAction: jest.fn(),
        isTargetTreeComplete: jest.fn(() => true),
        resetTargetChildState: jest.fn(),
        shouldActivateNextTarget: jest.fn(),
        activateSingleTarget: jest.fn()
    }
}));

// Import after mocks
import { LoadingManager } from '../src/LoadingManager.js';
import { TargetUtil } from '../src/TargetUtil.js';

// --- Test Helpers ---

function createMockTModel(oid) {
    const store = {};
    const statuses = {};
    return {
        oid,
        key: 'searchResults',
        targets: { searchResults: {} },
        fetchActionTargetList: [],
        val(name, value) {
            if (arguments.length === 2) {
                store[name] = value;
            }
            return store[name];
        },
        getTargetCycle: () => 0,
        getTargetCycles: () => 1,
        isTargetInLoop: () => false,
        getTargetStatus(name) {
            return statuses[name] || '';
        },
        setTargetStatus(name, status) {
            statuses[name] = status;
        },
        setLastUpdate: jest.fn(),
        targetValues: {},
        animatingMap: new Map(),
        cancelAnimation: jest.fn()
    };
}

// --- Tests ---

describe('LoadingManager: Last Write Wins', () => {
    let loader;

    beforeEach(() => {
        MockXHR.instances = [];
        mockSchedule.mockClear();
        mockPauseTModel.mockClear();
        TargetUtil.markFetchAction.mockClear();
        TargetUtil.isTargetTreeComplete.mockClear();
        TargetUtil.resetTargetChildState.mockClear();
        TargetUtil.shouldActivateNextTarget.mockClear();

        loader = new LoadingManager();
    });

    // Test 1: Rapid consecutive fetches (skip mode) — old XHR aborted, only latest result applied
    test('rapid consecutive fetches: old XHR aborted, only latest result applied', () => {
        const tmodel = createMockTModel('search1');

        // First fetch: search for 'a'
        loader.fetchOne(tmodel, '/api/search', { q: 'a' });
        const xhrA = MockXHR.instances[0];
        expect(xhrA).toBeDefined();

        // Second fetch: search for 'ab' (before 'a' responds)
        loader.fetchOne(tmodel, '/api/search', { q: 'ab' });
        const xhrAB = MockXHR.instances[1];
        expect(xhrAB).toBeDefined();

        // Old XHR should have been aborted
        expect(xhrA.aborted).toBe(true);

        // New XHR responds
        xhrAB.respond(200, JSON.stringify({ results: ['ab-result'] }));

        // Result should be from the latest fetch
        expect(tmodel.val('searchResults')).toEqual({ results: ['ab-result'] });
    });

    // Test 2: Stale response via epoch guard — even if callback fires, stale result discarded
    test('stale response via epoch guard: discarded even if callback fires', () => {
        const tmodel = createMockTModel('search2');

        loader.fetchOne(tmodel, '/api/search', { q: 'old' });
        const xhrOld = MockXHR.instances[0];

        loader.fetchOne(tmodel, '/api/search', { q: 'new' });
        const xhrNew = MockXHR.instances[1];

        // Old XHR was aborted, but simulate the abort callback firing with status 0
        // (already fired during abort in MockXHR). Let's verify the epoch was incremented.
        const tmodelKey = loader.getTModelKey(tmodel, 'searchResults');
        expect(loader.fetchEpochMap[tmodelKey]).toBe(2);

        // New fetch responds successfully
        xhrNew.respond(200, JSON.stringify({ data: 'new-data' }));
        expect(tmodel.val('searchResults')).toEqual({ data: 'new-data' });

        // Simulate a stale response arriving (e.g., from a cached callback)
        // by directly calling handleSuccess with the old epoch
        const oldFetchStatus = {
            fetchId: 'old-fetch',
            targets: [{ tmodel, targetName: 'searchResults' }],
            epoch: 1,
            tmodelKey: tmodelKey,
            startTime: Date.now() - 1000,
            fetchMap: {}
        };
        // Add the fetchId to tmodelKeyMap so the entry check passes
        const key = loader.getTModelKey(tmodel, 'searchResults');
        loader.tmodelKeyMap[key] = loader.tmodelKeyMap[key] || { fetchMap: {}, entryCount: 0, resultCount: 0, errorCount: 0 };
        loader.tmodelKeyMap[key].fetchMap['old-fetch'] = { fetchId: 'old-fetch', order: 99 };

        const valueBefore = tmodel.val('searchResults');
        loader.handleSuccess(oldFetchStatus, { data: 'STALE-data' });

        // Value should NOT have changed — stale result was discarded
        expect(tmodel.val('searchResults')).toEqual(valueBefore);
    });

    // Test 3: Dedup — clicking same entry twice creates only 1 XHR
    test('dedup: identical in-flight fetch is not duplicated', () => {
        const tmodel = createMockTModel('search3');

        loader.fetchOne(tmodel, '/api/item', { id: 42 });
        const xhrCount1 = MockXHR.instances.length;
        expect(xhrCount1).toBe(1);

        // Second call with same URL+query — should piggyback
        loader.fetchOne(tmodel, '/api/item', { id: 42 });
        const xhrCount2 = MockXHR.instances.length;
        expect(xhrCount2).toBe(1); // No new XHR created
    });

    // Test 4: Failure then retry — first fetch epoch-stale, retry succeeds
    test('failure then retry: retry result applied after first fetch superseded', () => {
        const tmodel = createMockTModel('search4');

        // First fetch
        loader.fetchOne(tmodel, '/api/search', { q: 'test' });
        const xhr1 = MockXHR.instances[0];

        // Retry (supersedes first)
        loader.fetchOne(tmodel, '/api/search', { q: 'test-retry' });
        const xhr2 = MockXHR.instances[1];

        // First XHR was aborted
        expect(xhr1.aborted).toBe(true);

        // Second fetch succeeds
        xhr2.respond(200, JSON.stringify({ results: ['retry-result'] }));
        expect(tmodel.val('searchResults')).toEqual({ results: ['retry-result'] });
    });

    // Test 5: Pagination — switching pages supersedes old page fetch
    test('pagination: switching pages aborts old fetch, new page result wins', () => {
        const tmodel = createMockTModel('search5');

        loader.fetchOne(tmodel, '/api/search', { page: 1 });
        const xhrPage1 = MockXHR.instances[0];

        loader.fetchOne(tmodel, '/api/search', { page: 2 });
        const xhrPage2 = MockXHR.instances[1];

        expect(xhrPage1.aborted).toBe(true);

        xhrPage2.respond(200, JSON.stringify({ results: ['page2-data'] }));
        expect(tmodel.val('searchResults')).toEqual({ results: ['page2-data'] });
    });

    // Test 6: Loading state not stuck — after supersede, status resets
    test('loading state not stuck: status resets from fetching to active after supersede', () => {
        const tmodel = createMockTModel('search6');
        tmodel.setTargetStatus('searchResults', 'fetching');

        loader.fetchOne(tmodel, '/api/search', { q: 'first' });
        expect(tmodel.getTargetStatus('searchResults')).toBe('fetching');

        // Second fetch supersedes — should reset status
        loader.fetchOne(tmodel, '/api/search', { q: 'second' });

        // After supersede, status should be reset to 'active' (not stuck in 'fetching')
        expect(tmodel.getTargetStatus('searchResults')).toBe('active');
    });

    // Test 7: clear() resets all epoch state
    test('clear() resets epoch state so new fetches start fresh', () => {
        const tmodel = createMockTModel('search7');

        loader.fetchOne(tmodel, '/api/search', { q: 'test' });
        const tmodelKey = loader.getTModelKey(tmodel, 'searchResults');
        expect(loader.fetchEpochMap[tmodelKey]).toBe(1);

        loader.clear();

        expect(loader.fetchEpochMap).toEqual({});
        expect(loader.inflightDedupMap).toEqual({});
        expect(loader.fetchingAPIMap).toEqual({});

        // New fetch starts with epoch 1 again
        loader.fetchOne(tmodel, '/api/search', { q: 'after-clear' });
        expect(loader.fetchEpochMap[tmodelKey]).toBe(1);
    });

    // Test 8: Wait mode — old fetch NOT aborted, old result discarded via epoch
    test('wait mode: old XHR not aborted, old result discarded via epoch', () => {
        const tmodel = createMockTModel('search8');

        loader.fetchOne(tmodel, '/api/search', { q: 'first' }, undefined, 'wait');
        const xhrOld = MockXHR.instances[0];

        loader.fetchOne(tmodel, '/api/search', { q: 'second' }, undefined, 'wait');
        const xhrNew = MockXHR.instances[1];

        // In wait mode, old XHR should NOT be aborted
        expect(xhrOld.aborted).toBe(false);

        // Old fetch responds — result should be discarded via epoch check
        xhrOld.respond(200, JSON.stringify({ data: 'old-data' }));

        // pauseTModel should have been called (wait mode supersede callback)
        expect(mockPauseTModel).toHaveBeenCalledWith(tmodel);

        // New fetch responds — result should be applied
        xhrNew.respond(200, JSON.stringify({ data: 'new-data' }));
        expect(tmodel.val('searchResults')).toEqual({ data: 'new-data' });
    });

    // Test 9: Wait mode — animation pause called when old result arrives
    test('wait mode: animation pause triggered on old fetch response', () => {
        const tmodel = createMockTModel('search9');

        loader.fetchOne(tmodel, '/api/search', { q: 'first' }, undefined, 'wait');
        loader.fetchOne(tmodel, '/api/search', { q: 'second' }, undefined, 'wait');

        const xhrOld = MockXHR.instances[0];
        expect(mockPauseTModel).not.toHaveBeenCalled();

        // Old fetch responds — triggers pause via supersede callback
        xhrOld.respond(200, JSON.stringify({ data: 'old' }));
        expect(mockPauseTModel).toHaveBeenCalledTimes(1);
        expect(mockPauseTModel).toHaveBeenCalledWith(tmodel);
    });

    // Test 10: Parallel mode — both fetches run, last-arriving result wins
    test('parallel mode: both fetches run, last-arriving result wins via epoch', () => {
        const tmodel = createMockTModel('search10');

        loader.fetchOne(tmodel, '/api/search', { q: 'first' }, undefined, 'parallel');
        const xhr1 = MockXHR.instances[0];

        loader.fetchOne(tmodel, '/api/search', { q: 'second' }, undefined, 'parallel');
        const xhr2 = MockXHR.instances[1];

        // In parallel mode, neither XHR should be aborted
        expect(xhr1.aborted).toBe(false);
        expect(xhr2.aborted).toBe(false);

        // Second fetch responds first
        xhr2.respond(200, JSON.stringify({ data: 'second-data' }));
        expect(tmodel.val('searchResults')).toEqual({ data: 'second-data' });

        // First fetch responds later — should be discarded (stale epoch)
        const valueBefore = tmodel.val('searchResults');
        xhr1.respond(200, JSON.stringify({ data: 'first-data-STALE' }));

        // Value should not have changed
        expect(tmodel.val('searchResults')).toEqual(valueBefore);
    });

    // Test 11: Deep completion check on supersede — incomplete children cleaned up
    test('deep completion: incomplete child TModels cleaned up on skip supersede', () => {
        const tmodel = createMockTModel('search11');

        loader.fetchOne(tmodel, '/api/search', { q: 'first' });

        // Simulate that the target tree is NOT complete (has incomplete children)
        TargetUtil.isTargetTreeComplete.mockReturnValue(false);

        loader.fetchOne(tmodel, '/api/search', { q: 'second' });

        // Should have called resetTargetChildState due to incomplete tree
        expect(TargetUtil.resetTargetChildState).toHaveBeenCalledWith(tmodel, expect.any(Set));
    });

    // Test 12: Return to old position — epoch prevents stale data from previous visit
    test('return to old position: epoch prevents stale data from previous visit', () => {
        const tmodel = createMockTModel('search12');

        // Simulate first visit: fetch data
        loader.fetchOne(tmodel, '/api/search', { q: 'visit1' });
        const xhrVisit1 = MockXHR.instances[0];
        xhrVisit1.respond(200, JSON.stringify({ data: 'visit1-data' }));
        expect(tmodel.val('searchResults')).toEqual({ data: 'visit1-data' });

        const tmodelKey = loader.getTModelKey(tmodel, 'searchResults');
        expect(loader.fetchEpochMap[tmodelKey]).toBe(1);

        // Simulate navigating away and back — new fetch triggered
        loader.fetchOne(tmodel, '/api/search', { q: 'visit2' });
        const xhrVisit2 = MockXHR.instances[1];

        // Epoch should have incremented
        expect(loader.fetchEpochMap[tmodelKey]).toBe(2);

        // Old visit's late re-fetch (simulated stale callback from browser cache)
        const staleFetchStatus = {
            fetchId: 'stale-visit1',
            targets: [{ tmodel, targetName: 'searchResults' }],
            epoch: 1,
            tmodelKey: tmodelKey,
            startTime: Date.now() - 5000,
            fetchMap: {}
        };
        loader.tmodelKeyMap[tmodelKey].fetchMap['stale-visit1'] = { fetchId: 'stale-visit1', order: 99 };

        loader.handleSuccess(staleFetchStatus, { data: 'STALE-visit1-data' });

        // Value should NOT have been overwritten by stale data
        expect(tmodel.val('searchResults')).toEqual({ data: 'visit1-data' });

        // New visit responds
        xhrVisit2.respond(200, JSON.stringify({ data: 'visit2-data' }));
        expect(tmodel.val('searchResults')).toEqual({ data: 'visit2-data' });
    });
});
