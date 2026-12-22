/**
 * Прогрев кэша клипов не оставляет открытых ожиданий жестов.
 *
 * Прогрев зовёт playAnimationFromUrl и не ждёт конца жеста. Каждое такое
 * ожидание держит подписку на 'finished' микшера и сторож-таймер. Брошенные,
 * они попадали в очередь таймеров записи и в базу подписчиков, по которой
 * генератор решает, ждёт ли виджет клип, — запись висела или ползла.
 *
 * `warmAnimationCache` живёт в странице без импортов, поэтому берём её прямо
 * из `inject-renderer.js`, как `frame-size` и `frame-spikes`.
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { describe, expect, it, vi } from 'vitest';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const source = fs.readFileSync(path.join(__dirname, '../../src/headless/inject-renderer.js'), 'utf8');

function liftWarm() {
    const start = source.indexOf('    async function warmAnimationCache(');
    expect(start, 'в inject-renderer.js нет warmAnimationCache').toBeGreaterThan(-1);
    const end = source.indexOf('\n    }\n', start);
    expect(end).toBeGreaterThan(start);
    const body = source.slice(start, end + '\n    }'.length);
    return new Function('reportProgress', 'waitFor', 'realSleep', `${body}\nreturn warmAnimationCache;`)(
        () => {},
        async (predicate) => {
            for (let i = 0; i < 100 && !predicate(); i++) await Promise.resolve();
            if (!predicate()) throw new Error('не дождались');
        },
        async () => {},
    );
}

/** Управление показом с тем же контрактом, что PlaybackControl виджета. */
function playbackStub(calls) {
    const cancellers = new Set();
    return {
        stopped: false,
        onStop(cancel) {
            cancellers.add(cancel);
            return () => cancellers.delete(cancel);
        },
        stop() {
            calls.push('stop');
            this.stopped = true;
            for (const cancel of [...cancellers]) { cancellers.delete(cancel); cancel(); }
        },
        begin() {
            calls.push('begin');
            this.stopped = false;
        },
    };
}

/** Виджет, у которого каждый жест открывает ожидание, как в prod-v1.0.66+. */
function widgetStub({ withPlayback = true } = {}) {
    const calls = [];
    const listeners = new Set();
    const widget = {
        currentVrm: {},
        animationCache: new Map(),
        playback: withPlayback ? playbackStub(calls) : undefined,
        listeners,
        calls,
        returnToRestPose: () => calls.push('rest'),
        playAnimationFromUrl(url) {
            widget.animationCache.set(url, {});
            return new Promise((resolve) => {
                const finish = () => { listeners.delete(finish); resolve(); };
                listeners.add(finish);
                widget.playback?.onStop(finish);
            });
        },
    };
    return widget;
}

const warmAnimationCache = liftWarm();
const urls = new Map([['a', 'blob:a'], ['b', 'blob:b'], ['c', 'blob:c']]);

describe('прогрев кэша клипов', () => {
    it('разбирает все клипы', async () => {
        const widget = widgetStub();
        await warmAnimationCache(widget, urls);
        expect(widget.animationCache.size).toBe(3);
    });

    it('закрывает ожидания, которые открыл: подписок на конец жеста не остаётся', async () => {
        const widget = widgetStub();
        await warmAnimationCache(widget, urls);
        expect(widget.listeners.size).toBe(0);
    });

    it('показ после прогрева не остановлен: остановка снята новым началом', async () => {
        const widget = widgetStub();
        await warmAnimationCache(widget, urls);
        expect(widget.calls.slice(-2)).toEqual(['stop', 'begin']);
        expect(widget.playback.stopped).toBe(false);
    });

    it('повтор жеста с другой ссылкой на тот же файл не ждёт таймаут', async () => {
        // prod-v1.0.81+: временная ссылка на каждый жест, blob-ссылка общая.
        const widget = widgetStub();
        const played = [];
        const play = widget.playAnimationFromUrl;
        widget.playAnimationFromUrl = (url) => { played.push(url); return play(url); };
        const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
        try {
            await warmAnimationCache(widget, new Map([
                ['https://s3/a?sig=1', 'blob:a'],
                ['https://s3/b?sig=2', 'blob:b'],
                ['https://s3/a?sig=3', 'blob:a'],
            ]));
            expect(played).toEqual(['blob:a', 'blob:b']);
            expect(warn).not.toHaveBeenCalled();
        } finally {
            warn.mockRestore();
        }
    });

    it('клип, уже лежащий в кэше под ключом виджета, не прогревается заново', async () => {
        const widget = widgetStub();
        const remote = new Map([['blob:a', 'files/a.vrma'], ['blob:b', 'files/b.vrma']]);
        widget.downloadManager = { remoteFor: (blobUrl) => remote.get(blobUrl) || blobUrl };
        widget.playAnimationFromUrl = (url) => {
            widget.animationCache.set(widget.downloadManager.remoteFor(url), {});
            return Promise.resolve();
        };
        widget.animationCache.set('files/a.vrma', {});
        const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
        try {
            await warmAnimationCache(widget, new Map([['x', 'blob:a'], ['y', 'blob:b']]));
            expect([...widget.animationCache.keys()]).toEqual(['files/a.vrma', 'files/b.vrma']);
            expect(warn).not.toHaveBeenCalled();
        } finally {
            warn.mockRestore();
        }
    });

    it('виджет без управления показом (старые сборки) прогревается как раньше', async () => {
        const widget = widgetStub({ withPlayback: false });
        await warmAnimationCache(widget, urls);
        expect(widget.animationCache.size).toBe(3);
        expect(widget.calls).toEqual(['rest']);
    });
});
