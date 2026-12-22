/**
 * Движение (VRMA) на стороне сервера: что принимаем в запросе, что отдаём на
 * скачивание, как забираем запись со страницы.
 *
 * Упаковщик (`vrma.js`) здесь подставной: проверяем склейку, а не формат файла.
 * index.js при импорте поднимает express и puppeteer, поэтому вся логика
 * вынесена в motion-request.js и проверяется отсюда.
 */
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';

import express from 'express';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const vrma = {
    buildVrma: vi.fn(),
    motionFromPayload: vi.fn(),
};

import {
    MOTION_CONTENT_TYPE,
    chooseDownload,
    exportMotion,
    parseMotion,
    taskHasMotion,
} from '../../src/server/motion-request.js';

describe('поле motion в запросе', () => {
    it('нет поля или null — выключено', () => {
        expect(parseMotion(undefined)).toEqual({ ok: true, motion: null });
        expect(parseMotion(null)).toEqual({ ok: true, motion: null });
    });

    it('"vrma" — включено', () => {
        expect(parseMotion('vrma')).toEqual({ ok: true, motion: 'vrma' });
    });

    it('всё остальное — invalid_motion, а не «выключено»', () => {
        // true и «ненулевое» клиент пишет, когда ждёт файл: молча отказать ему хуже, чем 400.
        for (const bad of [true, false, 1, 0, '', 'VRMA', 'bvh', 'vrma ', ['vrma'], { type: 'vrma' }]) {
            expect(parseMotion(bad), JSON.stringify(bad)).toEqual({ ok: false, error: 'invalid_motion' });
        }
    });
});

describe('есть ли у задачи движение', () => {
    const exists = (set) => (file) => set.has(file);

    it('нужны и путь в записи, и файл на диске', () => {
        expect(taskHasMotion({ motionPath: '/t/a.vrma' }, exists(new Set(['/t/a.vrma'])))).toBe(true);
        // Файл мог снести LRU-уборка, а запись о задаче жива.
        expect(taskHasMotion({ motionPath: '/t/a.vrma' }, exists(new Set()))).toBe(false);
        expect(taskHasMotion({ motionPath: null }, exists(new Set(['/t/a.vrma'])))).toBe(false);
        expect(taskHasMotion({}, exists(new Set()))).toBe(false);
        expect(taskHasMotion(undefined, exists(new Set()))).toBe(false);
    });
});

describe('выбор ответа на download', () => {
    const present = () => true;
    const absent = () => false;
    const done = { finalFilePath: '/t/render_1.mp4', motionPath: '/t/render_1.vrma' };

    it('без format — видео, как раньше (в том числе для готовой задачи с движением)', () => {
        expect(chooseDownload(done, 'w1-x', undefined, present)).toEqual({ kind: 'video' });
        expect(chooseDownload(undefined, 'w1-x', undefined, present)).toEqual({ kind: 'video' });
    });

    it('format=vrma у задачи с движением — файл <taskId>.vrma', () => {
        expect(chooseDownload(done, 'w1-x', 'vrma', present)).toEqual({
            kind: 'motion',
            path: '/t/render_1.vrma',
            filename: 'w1-x.vrma',
        });
    });

    it('format=vrma у готовой задачи без движения — 404 motion_not_found', () => {
        expect(chooseDownload({ finalFilePath: '/t/a.mp4' }, 'x', 'vrma', present)).toEqual({
            kind: 'error', status: 404, body: { error: 'motion_not_found' },
        });
        // Запись есть, файла нет (убрала LRU) — то же самое.
        expect(chooseDownload(done, 'x', 'vrma', absent)).toEqual({
            kind: 'error', status: 404, body: { error: 'motion_not_found' },
        });
    });

    it('нет задачи или она не готова — прежний 404, по нему портал отличает «нет задачи»', () => {
        const notReady = { kind: 'error', status: 404, body: { error: 'File not ready or expired' } };
        expect(chooseDownload(undefined, 'x', 'vrma', present)).toEqual(notReady);
        expect(chooseDownload({ finalFilePath: null }, 'x', 'vrma', present)).toEqual(notReady);
    });

    it('неизвестный format — 400 invalid_format, даже у готовой задачи', () => {
        for (const bad of ['mp4', 'VRMA', '', 'vrma,vrma', ['vrma', 'vrma']]) {
            expect(chooseDownload(done, 'x', bad, present), JSON.stringify(bad)).toEqual({
                kind: 'error', status: 400, body: { error: 'invalid_format' },
            });
        }
    });
});

/** GET через node:http: fetch из happy-dom не ходит на чужой origin. */
function get(url) {
    return new Promise((resolve, reject) => {
        http.get(url, (res) => {
            const chunks = [];
            res.on('data', (chunk) => chunks.push(chunk));
            res.on('end', () => resolve({
                status: res.statusCode,
                headers: res.headers,
                body: Buffer.concat(chunks).toString(),
            }));
        }).on('error', reject);
    });
}

describe('ответ Express на format=vrma', () => {
    // Те же две строки, что в обработчике index.js: тип задаём сами, потому что
    // по расширению .vrma Express отдал бы octet-stream.
    let dir;
    let server;
    let base;

    beforeEach(async () => {
        dir = fs.mkdtempSync(path.join(os.tmpdir(), 'motion-request-'));
        fs.writeFileSync(path.join(dir, 'render_1.vrma'), Buffer.from('glTF-bytes'));
        const task = { finalFilePath: path.join(dir, 'render_1.mp4'), motionPath: path.join(dir, 'render_1.vrma') };
        const app = express();
        app.get('/download/:taskId', (req, res) => {
            const choice = chooseDownload(task, req.params.taskId, req.query.format);
            if (choice.kind === 'error') return res.status(choice.status).json(choice.body);
            if (choice.kind === 'motion') {
                res.setHeader('Content-Type', MOTION_CONTENT_TYPE);
                return res.download(choice.path, choice.filename);
            }
            return res.status(200).send('video');
        });
        await new Promise((resolve) => { server = app.listen(0, '127.0.0.1', resolve); });
        base = `http://127.0.0.1:${server.address().port}`;
    });

    afterEach(async () => {
        await new Promise((resolve) => server.close(resolve));
        fs.rmSync(dir, { recursive: true, force: true });
    });

    it('200, model/gltf-binary, attachment <taskId>.vrma, тело — файл', async () => {
        const resp = await get(`${base}/download/w2-abc?format=vrma`);
        expect(resp.status).toBe(200);
        expect(resp.headers['content-type']).toBe('model/gltf-binary');
        expect(resp.headers['content-disposition']).toBe('attachment; filename="w2-abc.vrma"');
        expect(resp.body).toBe('glTF-bytes');
    });

    it('400 на чужой формат и видео без параметра', async () => {
        const bad = await get(`${base}/download/w2-abc?format=gif`);
        expect(bad.status).toBe(400);
        expect(JSON.parse(bad.body)).toEqual({ error: 'invalid_format' });
        expect((await get(`${base}/download/w2-abc`)).body).toBe('video');
        // Соседний параметр (?subtitles=0) формат не затрагивает.
        expect((await get(`${base}/download/w2-abc?subtitles=0`)).body).toBe('video');
    });
});

describe('забрать запись со страницы', () => {
    let dir;
    let warn;

    beforeEach(() => {
        dir = fs.mkdtempSync(path.join(os.tmpdir(), 'motion-export-'));
        vrma.buildVrma.mockReset();
        vrma.motionFromPayload.mockReset();
        warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
        vi.spyOn(console, 'log').mockImplementation(() => {});
        // page.evaluate принимает функцию страницы; здесь она бежит в happy-dom,
        // где window — тот же объект, что у теста.
        window.takeHeadlessMotion = undefined;
    });

    afterEach(() => {
        vi.restoreAllMocks();
        delete window.takeHeadlessMotion;
        fs.rmSync(dir, { recursive: true, force: true });
    });

    const pageWith = (payload) => ({
        evaluate: vi.fn(async (fn) => {
            window.takeHeadlessMotion = () => payload;
            return fn();
        }),
    });

    it('payload → motionFromPayload → buildVrma → файл; в ответе путь, размер, кадры', async () => {
        const payload = { version: 1, frameCount: 90 };
        const motion = { frameCount: 90 };
        vrma.motionFromPayload.mockReturnValue(motion);
        vrma.buildVrma.mockReturnValue(Buffer.from('GLB!'));
        const target = path.join(dir, 'render_5.vrma');

        const exported = await exportMotion(pageWith(payload), target, vrma);

        expect(exported).toEqual({ path: target, bytes: 4, frames: 90 });
        expect(vrma.motionFromPayload).toHaveBeenCalledWith(payload);
        expect(vrma.buildVrma).toHaveBeenCalledWith(motion);
        expect(fs.readFileSync(target, 'utf8')).toBe('GLB!');
        expect(warn).not.toHaveBeenCalled();
    });

    it('страница не отдала запись (null или нет функции) — null, ничего не собираем', async () => {
        const target = path.join(dir, 'a.vrma');
        expect(await exportMotion(pageWith(null), target, vrma)).toBeNull();
        // Старая страница без takeHeadlessMotion.
        const old = { evaluate: vi.fn(async (fn) => { delete window.takeHeadlessMotion; return fn(); }) };
        expect(await exportMotion(old, target, vrma)).toBeNull();
        expect(vrma.motionFromPayload).not.toHaveBeenCalled();
        expect(fs.existsSync(target)).toBe(false);
    });

    it('сбой разбора, упаковки, записи или самой страницы — предупреждение и null, не исключение', async () => {
        const target = path.join(dir, 'b.vrma');

        vrma.motionFromPayload.mockImplementation(() => { throw new Error('размеры не сходятся'); });
        expect(await exportMotion(pageWith({}), target, vrma)).toBeNull();

        vrma.motionFromPayload.mockReturnValue({ frameCount: 1 });
        vrma.buildVrma.mockImplementation(() => { throw new Error('нет hips'); });
        expect(await exportMotion(pageWith({}), target, vrma)).toBeNull();

        vrma.buildVrma.mockReturnValue(Buffer.from('x'));
        expect(await exportMotion(pageWith({}), path.join(dir, 'нет-такой-папки', 'c.vrma'), vrma)).toBeNull();

        const closed = { evaluate: vi.fn().mockRejectedValue(new Error('Target closed')) };
        expect(await exportMotion(closed, target, vrma)).toBeNull();

        expect(warn).toHaveBeenCalledTimes(4);
        expect(warn.mock.calls[0][0]).toMatch(/размеры не сходятся/);
        expect(fs.existsSync(target)).toBe(false);
        expect(fs.existsSync(`${target}.part`)).toBe(false);
    });

    it('сбой не стирает файл прошлого прогона по тому же пути (CLI --motion)', async () => {
        const target = path.join(dir, 'anim.vrma');
        fs.writeFileSync(target, 'прошлый прогон');

        vrma.motionFromPayload.mockReturnValue({ frameCount: 1 });
        vrma.buildVrma.mockImplementation(() => { throw new Error('нет hips'); });
        expect(await exportMotion(pageWith({}), target, vrma)).toBeNull();

        expect(fs.readFileSync(target, 'utf8')).toBe('прошлый прогон');
        expect(fs.existsSync(`${target}.part`)).toBe(false);
    });
});
