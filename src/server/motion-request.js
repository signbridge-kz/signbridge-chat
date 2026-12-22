/**
 * Движение аватара (VRMA) рядом с видео: что принять в запросе, что отдать на
 * скачивание и как забрать запись со страницы.
 *
 * Зачем вообще: человек правит проблемный участок длинного видео в Blender и
 * рендерит его сам, а для этого ему нужна поза аватара КАДР В КАДР с готовым
 * роликом. Страница снимает её в `inject-renderer.js`, а `vrma.js` упаковывает
 * в файл. Здесь — только склейка с сервером, вынесенная из index.js затем, что
 * тот при импорте поднимает express и puppeteer и в юнит-тесте не живёт.
 */
import fs from 'fs';
import path from 'path';

/** Единственное значение поля `motion`, которое что-то включает. */
export const MOTION_VRMA = 'vrma';

/** Единственное значение `?format=`, кроме отсутствия параметра. */
export const FORMAT_VRMA = 'vrma';

/** Тип файла по контракту: VRMA — это glTF-контейнер (GLB). */
export const MOTION_CONTENT_TYPE = 'model/gltf-binary';

/**
 * Поле `motion` из тела запроса.
 *
 * Нет поля или null — выключено. `"vrma"` — включено. Всё остальное — ошибка
 * запроса, а не «выключено»: клиент, написавший `motion: true`, ждёт файл, и
 * молча остаться без него хуже, чем получить 400 сразу.
 */
export function parseMotion(value) {
    if (value === undefined || value === null) return { ok: true, motion: null };
    if (value === MOTION_VRMA) return { ok: true, motion: MOTION_VRMA };
    return { ok: false, error: 'invalid_motion' };
}

/** Есть ли у задачи файл движения — и в записи, и на диске (его мог снести LRU). */
export function taskHasMotion(task, exists = fs.existsSync) {
    return Boolean(task && task.motionPath && exists(task.motionPath));
}

/**
 * Что отвечать на `GET /api/v1/video/download/:taskId?format=…`.
 *
 * Возвращает `{ kind: 'video' }` (прежнее поведение, параметр не указан),
 * `{ kind: 'motion', path, filename }` или `{ kind: 'error', status, body }`.
 *
 * Порядок проверок важен клиенту: неизвестный формат — 400 всегда; нет
 * задачи или она ещё не готова — прежний 404 «File not ready or expired»
 * (портал по нему отличает «нет задачи» от «нет движения»); а вот готовая
 * задача без движения — 404 `motion_not_found`.
 */
export function chooseDownload(task, taskId, format, exists = fs.existsSync) {
    if (format === undefined) return { kind: 'video' };
    if (format !== FORMAT_VRMA) {
        return { kind: 'error', status: 400, body: { error: 'invalid_format' } };
    }
    if (!task || !task.finalFilePath) {
        return { kind: 'error', status: 404, body: { error: 'File not ready or expired' } };
    }
    if (!taskHasMotion(task, exists)) {
        return { kind: 'error', status: 404, body: { error: 'motion_not_found' } };
    }
    return { kind: 'motion', path: task.motionPath, filename: `${taskId}.vrma` };
}

/**
 * Забрать запись движения со страницы и положить файлом.
 *
 * Сбой на любом шаге (страница не отдала запись, не сошлись размеры, не
 * упаковалось, не записалось) НИКОГДА не роняет видео: предупреждение в лог и
 * `null` — задача завершится без движения, как без флага.
 *
 * Упаковщик приходит параметром, а не импортом: вызывающий берёт его из
 * `./vrma.js`, и этот модуль (с разбором запроса и выбором ответа) проверяется
 * без файла-формата.
 *
 * @param page      страница puppeteer, на которой только что прошёл рендер
 * @param filePath  куда писать .vrma
 * @param packer    `{ motionFromPayload, buildVrma }` из `./vrma.js`
 * @returns {{ path: string, bytes: number, frames: number } | null}
 */
export async function exportMotion(page, filePath, { motionFromPayload, buildVrma }) {
    // Пишем во временный файл и только целиком переименовываем в `filePath`.
    // В CLI (`--motion=anim.vrma`) по этому пути может лежать файл прошлого
    // прогона: сбой этого прогона не должен его стирать, а недописанный файл —
    // выдавать себя за готовый.
    const partPath = `${filePath}.part`;
    try {
        const payload = await page.evaluate(() => window.takeHeadlessMotion?.() ?? null);
        if (!payload) {
            console.warn('[Server] Движение: страница не отдала запись — задача без движения');
            return null;
        }
        const motion = motionFromPayload(payload);
        const file = buildVrma(motion);
        await fs.promises.writeFile(partPath, file);
        await fs.promises.rename(partPath, filePath);
        console.log(
            `[Server] Движение: ${path.basename(filePath)}, ` +
            `${(file.length / 1048576).toFixed(1)} МБ, кадров ${motion.frameCount}`,
        );
        return { path: filePath, bytes: file.length, frames: motion.frameCount };
    } catch (err) {
        console.warn(`[Server] Движение не собралось, задача без него: ${err && err.message}`);
        // Убираем только свой недописанный файл; чужой `filePath` не трогаем.
        await fs.promises.unlink(partPath).catch(() => {});
        return null;
    }
}
