/**
 * Tests for the opt-in "take-latest" fetch mode in LoadingManager.
 *
 * When a fetch target is declared with `latest: true`, only the most recent
 * request for a given (tmodel, targetName) should be adopted. Any older,
 * still-in-flight request that completes afterwards must be dropped:
 *   - it must NOT fire onSuccess / onError,
 *   - it must NOT overwrite the target value,
 *   - it must NOT clear / flip the loading state.
 *
 * The default (no `latest` flag) behavior must stay unchanged: requests
 * accumulate and every completion is honored.
 *
 * The loader is exercised in isolation. App.js is mocked so importing the
 * module graph does not trigger its top-level runApp() (which needs a browser
 * document/window). $Dom.ajax is mocked so each fetch's success/error callback
 * can be resolved manually, in any order.
 */

jest.mock('../App.js', () => ({
    getRunScheduler: () => ({ schedule: () => {} }),
    getLoader: () => undefined,
    getLocationManager: () => undefined,
    getManager: () => undefined,
    getTargetManager: () => undefined,
    getAnimationManager: () => undefined,
    getPager: () => undefined,
    getEvents: () => undefined,
    getVisibles: () => [],
    getResizeLastUpdate: () => 0,
    getScreenWidth: () => 0,
    getScreenHeight: () => 0,
    getTModelById: () => undefined,
    getDomTModelById: () => undefined,
    isRunning: () => false,
    tRoot: () => undefined,
    fetch: () => {},
    fetchImage: () => {},
    tApp: undefined,
    App: { tmodelIdMap: {}, oids: {}, getOid: () => ({ oid: 'x', num: 0 }) }
}));

jest.mock('../$Dom.js', () => ({ $Dom: { ajax: jest.fn() } }));

import { LoadingManager } from '../LoadingManager.js';
import { TargetUtil } from '../TargetUtil.js';
import { $Dom } from '../$Dom.js';

let oidSeq = 0;

// Minimal tmodel stand-in exposing only what LoadingManager touches.
function makeTModel({ latest = false } = {}) {
    const store = new Map();
    return {
        oid: 'm' + (++oidSeq),
        key: 'fetch',
        targets: {
            fetch: { latest, onSuccess: jest.fn(), onError: jest.fn() }
        },
        val(k, v) {
            if (arguments.length > 1) {
                store.set(k, v);
                return v;
            }
            return store.get(k);
        },
        getTargetCycle: () => 0,
        getTargetCycles: () => 1,
        isTargetInLoop: () => false,
        setTargetStatus: jest.fn(),
        setLastUpdate: jest.fn(),
        setTargetMethodName: jest.fn()
    };
}

// Returns the option object passed to the i-th $Dom.ajax call (has success/error).
function ajaxCall(i) {
    return $Dom.ajax.mock.calls[i][0];
}

let loader;

beforeAll(() => {
    global.document = { URL: 'http://test/' };
    global.window = global.window || {};
    // Isolate the loader from the rest of the framework's activation pipeline.
    jest.spyOn(TargetUtil, 'shouldActivateNextTarget').mockImplementation(() => {});
    jest.spyOn(TargetUtil, 'markFetchAction').mockImplementation(() => {});
});

beforeEach(() => {
    loader = new LoadingManager();
    $Dom.ajax.mockClear();
});

describe('LoadingManager take-latest (latest: true)', () => {
    test('fast input, out-of-order: an older response that lands after a newer one is dropped', () => {
        const t = makeTModel({ latest: true });

        loader.fetch(t, 'url1');
        loader.fetch(t, 'url2');

        expect($Dom.ajax).toHaveBeenCalledTimes(2);

        const first = ajaxCall(0);
        const second = ajaxCall(1);
        const r1 = { id: 1 };
        const r2 = { id: 2 };

        // Old request (url1) resolves first -> must be ignored.
        first.success(r1);
        expect(t.targets.fetch.onSuccess).not.toHaveBeenCalled();
        expect(t.val('fetch')).toBeUndefined();
        expect(loader.isLoadingSuccessful(t, 'fetch')).toBe(false);

        // Newest request (url2) resolves -> adopted.
        second.success(r2);
        expect(t.targets.fetch.onSuccess).toHaveBeenCalledTimes(1);
        expect(t.val('fetch')).toBe(r2);
        expect(loader.isLoadingSuccessful(t, 'fetch')).toBe(true);
    });

    test('repeated clicks, newest resolves first: subsequent stale responses are ignored', () => {
        const t = makeTModel({ latest: true });

        loader.fetch(t, 'u1');
        loader.fetch(t, 'u2');
        loader.fetch(t, 'u3');

        expect($Dom.ajax).toHaveBeenCalledTimes(3);

        const r3 = { id: 3 };

        // Newest (u3) lands first and is adopted.
        ajaxCall(2).success(r3);
        expect(t.targets.fetch.onSuccess).toHaveBeenCalledTimes(1);
        expect(t.val('fetch')).toBe(r3);
        expect(loader.isLoadingSuccessful(t, 'fetch')).toBe(true);

        // Stragglers (u2, u1) arrive late and must not change anything.
        ajaxCall(1).success({ id: 2 });
        ajaxCall(0).success({ id: 1 });
        expect(t.targets.fetch.onSuccess).toHaveBeenCalledTimes(1);
        expect(t.val('fetch')).toBe(r3);
    });

    test('superseded request that fails does not fire onError or clear loading', () => {
        const t = makeTModel({ latest: true });

        loader.fetch(t, 'url1');
        loader.fetch(t, 'url2');

        const first = ajaxCall(0);
        const second = ajaxCall(1);

        // The superseded old request fails -> must be swallowed.
        first.error('boom');
        expect(t.targets.fetch.onError).not.toHaveBeenCalled();
        expect(loader.isLoadingSuccessful(t, 'fetch')).toBe(false);

        // The newest request still succeeds and is adopted.
        const r2 = { id: 2 };
        second.success(r2);
        expect(t.targets.fetch.onSuccess).toHaveBeenCalledTimes(1);
        expect(t.targets.fetch.onError).not.toHaveBeenCalled();
        expect(t.val('fetch')).toBe(r2);
        expect(loader.isLoadingSuccessful(t, 'fetch')).toBe(true);
    });

    test('sequential retry: a real failure fires onError, then a fresh fetch succeeds cleanly', () => {
        const t = makeTModel({ latest: true });

        // First attempt fails for real (nothing supersedes it).
        loader.fetch(t, 'url1');
        ajaxCall(0).error('boom');
        expect(t.targets.fetch.onError).toHaveBeenCalledTimes(1);
        expect(t.targets.fetch.onSuccess).not.toHaveBeenCalled();
        // A genuine (non-superseded) failure is recorded in the slot, not silently
        // dropped -- dropping only happens for *superseded* requests (see case above).
        expect(t.val('fetch').success).toBe(false);

        // Retry supersedes the failed attempt (fresh entry, error count reset).
        loader.fetch(t, 'url2');
        const r2 = { id: 2 };
        ajaxCall(1).success(r2);

        expect(t.targets.fetch.onSuccess).toHaveBeenCalledTimes(1);
        expect(t.val('fetch')).toBe(r2);
        expect(loader.isLoadingSuccessful(t, 'fetch')).toBe(true);
    });
});

describe('LoadingManager default mode (no latest flag)', () => {
    test('requests accumulate: every completion is honored (opt-in feature does not change default)', () => {
        const t = makeTModel({ latest: false });

        loader.fetch(t, 'url1');
        loader.fetch(t, 'url2');

        expect($Dom.ajax).toHaveBeenCalledTimes(2);

        ajaxCall(0).success({ id: 1 });
        ajaxCall(1).success({ id: 2 });

        // Both results are adopted -> onSuccess fired twice, loading complete.
        expect(t.targets.fetch.onSuccess).toHaveBeenCalledTimes(2);
        expect(loader.isLoadingSuccessful(t, 'fetch')).toBe(true);
    });
});
