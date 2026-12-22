import './load-env.js'; // must stay first: modules below read config at import time

import { tasksInFlight as countTasksInFlight } from './task-slots.js';
import { gpuUnavailableMessage, probeGpuAccess } from './gpu-access.js';
import { cacheLanguageId, parseLanguageId, renderLanguageId } from './sign-language.js';
import { buildVrma, motionFromPayload } from './vrma.js';
import {
    MOTION_CONTENT_TYPE,
    MOTION_VRMA,
    chooseDownload,
    exportMotion,
    parseMotion,
    taskHasMotion,
} from './motion-request.js';

import express from 'express';
import puppeteer from 'puppeteer';
import { exec, spawn } from 'child_process';
import path from 'path';
import fs from 'fs';
import { promisify } from 'util';
import { fileURLToPath } from 'url';
import crypto from 'crypto';
import os from 'os';
import {
    buildRenderPlan,
    estimateFallbackTimeoutMs,
    estimateRenderTimeoutMs,
    renderPlanToGlossPreview
} from '../headless/render-plan.js';
import { resolveFrameSize, SUBTITLE_STRIP_HEIGHT } from '../headless/frame-size.js';
import { createApiGuard, parseApiKeys } from './api-auth.js';
import { AVATAR_NAME_MAX, UnknownAvatarError, createAvatarCatalog } from './avatar-catalog.js';
import {
    AVATAR_URL,
    MIRROR_ROOT,
    annotateMirrorManifest,
    candidateMatchesCurrent,
    isMirrorReady,
    mirrorEntryUrl,
    mirrorStatus,
    promoteMirror,
    readMirrorManifest,
    rollbackMirror,
    syncMirror
} from './avatar-mirror.js';
import {
    DEFAULT_GATE_GLOSSES,
    DEFAULT_GATE_TIMEOUT_MS,
    clearRejected,
    findRejected,
    gatePlaybackHints,
    judgeGate,
    markRejected,
    readLastGate,
    readRejected,
    writeLastGate,
} from './mirror-gate.js';

const execPromise = promisify(exec);
const __dirname = path.dirname(fileURLToPath(import.meta.url));
const app = express();
const port = Number.parseInt(process.env.PORT, 10) || 3003;

/**
 * How puppeteer reaches this very server. The avatar mirror is served from here,
 * so the render page is same-origin with the API proxy below, and `localhost` is
 * a secure context — which WebCodecs requires.
 */
const SELF_URL = (process.env.SELF_URL || `http://localhost:${port}`).replace(/\/+$/, '');

/**
 * Base URL the mirrored avatar page should use for its API calls. It points at
 * our own proxy (see `/avatar-api`), never straight at the product server.
 */
const AVATAR_PAGE_API_URL = `${SELF_URL}/avatar-api/v1`;

// Снаружи до нас два прокси: nginx на signbridge1 (generator.signbridge.kz) и
// nginx этого проекта (:5173). Оба дописывают X-Forwarded-For. Без этой
// настройки `req.ip` был адресом контейнера nginx, и лимит частоты выходил
// общим на всех клиентов разом. Ровно 2, а не `true`: при `true` Express
// поверил бы и тому, что клиент сам написал в заголовке.
app.set('trust proxy', 2);

// Весь API видео — только по ключу (см. api-auth.js). Включая готовые файлы
// кэша ниже: имя файла там — md5 от глоссов и параметров, его можно вычислить,
// зная текст. CORS больше не включаем: браузерного клиента у генератора нет,
// его единственный клиент — бэкенд портала.
const apiGuard = createApiGuard({ keys: parseApiKeys(process.env.GENERATOR_API_KEYS) });
app.use('/api/v1/video', apiGuard.requireApiKey);

app.use(express.json({ limit: '100kb' }));

// Temporary directory for videos
const TEMP_DIR = path.join(__dirname, '../../temp_videos');
const CACHE_DIR = path.join(__dirname, '../../video_cache');

[TEMP_DIR, CACHE_DIR].forEach(dir => {
    if (!fs.existsSync(dir)) {
        fs.mkdirSync(dir, { recursive: true });
    }
});

app.use('/api/v1/video/cache', express.static(CACHE_DIR));

// ── Avatar mirror ─────────────────────────────────────────────────────
// The mirrored avatar build is served from this box so a render never hits the
// GPU-less product server. Puppeteer opens /avatar/current/embed.html.
app.use('/avatar', express.static(MIRROR_ROOT, {
    setHeaders: (res) => res.set('Cache-Control', 'no-store'),
}));

// Vite bakes root-absolute paths into its modulepreload hints (`/assets/…`),
// even though the real imports next to them are relative. Serving the mirror's
// assets at the root as well keeps those hints working instead of turning every
// render into a handful of 404s that drown out real errors. `current` is a
// directory that gets renamed on promote, so this path always tracks the live
// build; `candidate` is the fallback used while a fresh build is being vetted.
app.use('/assets', express.static(path.join(MIRROR_ROOT, 'current', 'assets')));
app.use('/assets', express.static(path.join(MIRROR_ROOT, 'candidate', 'assets')));

/**
 * Only the render page (same machine) may use the avatar API proxy — it carries
 * our API key, and port 3003 is published in docker-compose.
 */
function loopbackOnly(req, res, next) {
    const address = req.socket.remoteAddress || '';
    const isLoopback = address === '127.0.0.1' || address === '::1' || address === '::ffff:127.0.0.1';
    if (!isLoopback) {
        return res.status(403).json({ error: 'Forbidden: avatar API proxy is loopback-only' });
    }
    next();
}

/**
 * Avatar API proxy.
 *
 * Split by weight, on purpose:
 *   - `/translate/` and the CMS lookups go to the avatar gateway, so glossing,
 *     key validation and per-key metering stay where they belong. That is one
 *     light request per video on the product server.
 *   - `/files/download` (dozens of VRMA files per video) goes straight to the
 *     storage backend, so the heavy traffic never crosses the product server.
 *     Absolute S3 `file_url`s bypass this proxy entirely anyway.
 */
const AVATAR_API_BASE = `${AVATAR_URL}/api/v1`;
const AVATAR_FILES_BASE = (process.env.AVATAR_FILES_URL || process.env.BACKEND_URL || AVATAR_URL).replace(/\/+$/, '') + '/api/v1';
const AVATAR_API_KEY = process.env.AVATAR_API_KEY || '';

function avatarUpstreamFor(subPath) {
    return subPath.startsWith('/files/') ? AVATAR_FILES_BASE : AVATAR_API_BASE;
}

// The widget pings this before translating; answer locally instead of letting it
// hit the avatar's SPA fallback, which returns HTML with a misleading 200.
app.get('/avatar-api/health', loopbackOnly, (req, res) => {
    res.json({ status: 'ok', service: 'avatar-api-proxy' });
});

app.all('/avatar-api/v1/*', loopbackOnly, async (req, res) => {
    const subPath = req.params[0] ? `/${req.params[0]}` : '/';
    const query = new URLSearchParams(req.query).toString();
    const upstream = `${avatarUpstreamFor(subPath)}${subPath}${query ? `?${query}` : ''}`;

    try {
        const headers = { 'X-API-Key': AVATAR_API_KEY };
        const options = { method: req.method, headers };

        if (['POST', 'PUT', 'PATCH'].includes(req.method) && req.body) {
            headers['Content-Type'] = 'application/json';
            options.body = JSON.stringify(req.body);
        }

        const upstreamRes = await fetch(upstream, options);
        const body = Buffer.from(await upstreamRes.arrayBuffer());
        const contentType = upstreamRes.headers.get('content-type');

        res.status(upstreamRes.status);
        if (contentType) res.set('Content-Type', contentType);
        res.send(body);
    } catch (err) {
        console.error(`[AvatarProxy] ${req.method} ${subPath} failed:`, err.message);
        res.status(502).json({ error: 'Avatar upstream unavailable', detail: err.message });
    }
});

const tasks = new Map();

// Кто мы среди воркеров: задача живёт в ПАМЯТИ того процесса, который её
// начал, поэтому опрос статуса должен вернуться туда же. Проще всего сказать
// об этом в самом идентификаторе: nginx читает префикс и выбирает адрес.
// Пусто (один рендерер) — идентификаторы прежние, маршрутизация не нужна.
const WORKER_ID = String(process.env.WORKER_ID || '').trim();

// Соседние воркеры (по одному на видеокарту). Нужны затем, что раздать задачи
// снаружи нечем: запрос на создание живёт миллисекунды, а работа идёт потом,
// внутри воркера, и балансировщик её не видит — четыре запроса подряд уходили
// на одного и того же. Поэтому занятость знает только сам воркер, и занятый
// передаёт задачу свободному соседу.
const WORKER_PEERS = String(process.env.WORKER_PEERS || '')
    .split(',')
    .map((x) => x.trim().replace(/\/+$/, ''))
    .filter(Boolean);

const MAX_CACHE_SIZE = 100 * 1024 * 1024; // 100 MB

// Пауза записи и хвост в конце. Потолок — защита от опечатки: пауза в тысячу
// секунд молча съела бы таймаут рендера и вернула бы ошибку вместо видео.
const MAX_PAUSE_SECONDS = 30;
// Столько же, сколько было зашито в inject-renderer до параметризации, чтобы
// клиенты без tail_seconds получали ровно прежнее видео.
const DEFAULT_TAIL_SECONDS = 2;

// Кадр видео. Ширина — не косметика: в неё упираются разведённые руки, и
// обрезанный жест читается неправильно. См. src/headless/frame-size.js.
const FRAME = resolveFrameSize();

/**
 * Per-gloss playback data from a caller that already did its own glossing
 * (the speech-to-avatar case).
 *
 *   tokens[i].word  — the original word behind gloss i. Hands sign the gloss,
 *                     lips speak the word: "БАРУ" is signed, "барады" is spoken.
 *   speeds[i]       — timeScale multiplier for animation i, so a gesture can be
 *                     stretched or compressed to fit an external timeline.
 *   pauses[i]       — seconds of silence to hold AFTER gloss i, replacing the
 *                     avatar's usual inter-gesture gap. The caller's recording
 *                     has real pauses in it; without them every sentence after
 *                     the first drifts ahead of the speech, and an hour-long
 *                     lecture carries over a hundred of them. Unlike speeds,
 *                     a pause is the length of the RECORDING, so it is not
 *                     divided by the gesture rate.
 *
 * All three are positional and must line up with the sequence the backend
 * returns.
 * The avatar drops tokens entirely on a length mismatch (a desynchronised
 * mouth is worse than a gloss-shaped one), so we check it here and say so
 * instead of letting it fail quietly.
 */
function normalizePlaybackHints(body) {
    const tokens = Array.isArray(body?.tokens)
        ? body.tokens.map(t => ({
            gloss: typeof t?.gloss === 'string' ? t.gloss : '',
            word: typeof t?.word === 'string' ? t.word.trim() : '',
        }))
        : [];

    const speeds = Array.isArray(body?.speeds)
        ? body.speeds.map(v => {
            const n = Number(v);
            // Same bounds setPlaybackSpeed() clamps to in the avatar.
            return Number.isFinite(n) && n > 0 ? Math.max(0.1, Math.min(n, 5)) : 1;
        })
        : [];

    const pauses = Array.isArray(body?.pauses)
        ? body.pauses.map(v => {
            const n = Number(v);
            // Отрицательная и мусорная пауза — это 0: «нет паузы», а не сдвиг
            // назад. Верхняя граница отсекает опечатку в тысячу секунд, которая
            // молча съела бы таймаут рендера.
            return Number.isFinite(n) && n > 0 ? Math.min(n, MAX_PAUSE_SECONDS) : 0;
        })
        : [];

    // Хвост записи после последнего жеста. По умолчанию столько же, сколько
    // было зашито в inject-renderer, — поведение прежних клиентов не меняется.
    const rawTail = Number(body?.tail_seconds);
    const tailSeconds = Number.isFinite(rawTail) && rawTail >= 0
        ? Math.min(rawTail, MAX_PAUSE_SECONDS)
        : DEFAULT_TAIL_SECONDS;

    // Тишина ПЕРЕД первым жестом. Пауз в записи бывает и до первого
    // предложения: лектор молчит, пока включается проектор. Без неё видео
    // начинается с жеста, а речь — через четыре секунды, и весь файл смещён
    // относительно оригинала с первого кадра. Умолчание 0: прежние клиенты
    // получают прежнее видео.
    const rawLead = Number(body?.lead_seconds);
    const leadSeconds = Number.isFinite(rawLead) && rawLead > 0
        ? Math.min(rawLead, MAX_PAUSE_SECONDS)
        : 0;

    // Субтитры: 'glosses' — подпись жестом, 'text' — оригинальным словом.
    // Умолчание — никаких: подпись меняет картинку, и включать её без спроса
    // значило бы отдать другому клиенту не то видео, за которым он пришёл.
    const subtitles = body?.subtitles === 'glosses' || body?.subtitles === 'text'
        ? body.subtitles
        : null;

    return {
        tokens,
        speeds,
        pauses,
        leadSeconds,
        tailSeconds,
        subtitles,
        alreadyGlossed: body?.already_glossed === true,
        // Язык жестов (KSL/RSL). null — у сервиса свой по умолчанию.
        languageId: parseLanguageId(body?.language_id),
    };
}

/**
 * Hash helper for caching.
 *
 * Playback hints are part of the identity of a video: the same glosses with
 * different speeds or different spoken words are a different render, and
 * leaving them out would serve a stale file.
 */
function getCacheKey(config) {
    const str = JSON.stringify({
        glosses: config.glosses,
        // Имя аватара — настоящее, из каталога (avatarCatalog.resolve). До
        // 09.12.2026 тут стояло `avatar || 'Aibek'`, а рисовался аватар CMS по
        // умолчанию, и под ключом Aibek лежат ролики с другим аватаром.
        // avatarKey меняет все прежние ключи разом: такие файлы больше не отдаются.
        avatar: config.avatar,
        avatarKey: 2,
        background: config.background || 'white',
        mode: config.mode || 'normal',
        alreadyGlossed: config.alreadyGlossed === true,
        // Те же глоссы на другом языке — другие жесты. Язык по умолчанию
        // пропускается (undefined), и прежние ключи не меняются.
        languageId: cacheLanguageId(config.languageId),
        tokens: config.tokens?.length ? config.tokens.map(t => t.word) : null,
        speeds: config.speeds?.length ? config.speeds : null,
        // Те же глоссы с другими паузами — другое видео, и отдать прежний файл
        // значит вернуть рассинхрон, за которым клиент и пришёл.
        pauses: config.pauses?.length ? config.pauses : null,
        leadSeconds: config.leadSeconds ?? null,
        tailSeconds: config.tailSeconds ?? null,
        // Кадр другого размера — другое видео. Без этого после смены ширины
        // на старый текст вернулся бы старый, узкий файл из кэша.
        frame: `${FRAME.width}x${FRAME.height}`,
        // Подпись на кадре — часть картинки: то же видео без неё это другой
        // файл, и отдать его из кэша значит отдать не то, о чём просили.
        subtitles: config.subtitles ?? null,
    });
    return crypto.createHash('md5').update(str).digest('hex');
}

/**
 * Where the server-side render plan is built. This is the one light request per
 * video that legitimately belongs on the avatar gateway: it validates our key,
 * meters usage and performs text→gloss on its side.
 */
function resolveRenderPlanApiConfig(languageId = null) {
    const rawApiUrl = process.env.RENDER_PLAN_API_URL || `${AVATAR_URL}/api/v1`;

    return {
        apiUrl: rawApiUrl.replace(/\/+$/, ''),
        apiKey: AVATAR_API_KEY,
        languageId: renderLanguageId(languageId),
        fetchTimeoutMs: Number(process.env.RENDER_PLAN_FETCH_TIMEOUT_MS) || 10000,
    };
}

/**
 * Каталог аватаров — тот же, что видит виджет на странице рендера.
 * См. avatar-catalog.js: зачем имя аватара решается до рендера.
 */
const avatarCatalog = createAvatarCatalog({
    fetchCatalog: async () => {
        const { apiUrl, apiKey, fetchTimeoutMs } = resolveRenderPlanApiConfig();
        const response = await fetch(`${apiUrl}/cms/avatars`, {
            headers: { 'X-API-Key': apiKey },
            signal: AbortSignal.timeout(fetchTimeoutMs),
        });
        if (!response.ok) throw new Error(`cms/avatars → HTTP ${response.status}`);
        return response.json();
    },
});

/**
 * Имя аватара для рендера. На неизвестное имя сама отвечает 400 и
 * возвращает `ok: false`. `name: null` означает, что аватар не указан, а
 * каталога нет: выберет страница, а кэш тогда не трогаем.
 * @returns {Promise<{ ok: true, name: string|null } | { ok: false }>}
 */
async function resolveAvatarOrReply(requested, res) {
    try {
        const { name, source } = await avatarCatalog.resolve(requested);
        if (source !== 'request') {
            console.log(`[Avatars] Аватар ${name ? `«${name}»` : 'на выбор страницы'} (${source})`);
        }
        return { ok: true, name };
    } catch (err) {
        if (err instanceof UnknownAvatarError) {
            res.status(400).json({ error: err.message, avatars: err.known });
        } else {
            console.error('[Avatars] Не удалось выбрать аватар:', err);
            res.status(500).json({ error: 'avatar resolution failed' });
        }
        return { ok: false };
    }
}

function hasRendererGPU() {
    // ЛЮБАЯ карта, а не именно нулевая. Контейнер, привязанный к карте 1 через
    // NVIDIA_VISIBLE_DEVICES, видит устройство /dev/nvidia1 — и прежняя
    // проверка молча уводила его на программный рендер. Замер: тот же ролик
    // 184 с вместо 40, и таймаут считался по «процессорной» формуле.
    // «Положена», а не «доступна»: доступ проверяет generateVideoCore.
    return probeGpuAccess().expected;
}

/**
 * Сколько кадров энкодеру позволено держать в очереди.
 *
 * Было 256 на карте. Это гигабайты кадров 1920×1536, которые лежат в
 * видеопамяти и ждут — вместе с `--enable-zero-copy` (его мы тоже убрали)
 * это класс «кадр ещё ссылается на то, что уже переписали».
 *
 * Замер 06.10.2026 (1920×1536 → H.264 1280×1024, ANGLE/EGL, 400 кадров,
 * по два прогона): очередь 256 даёт 170-187 к/с, очередь 16 — 184-190,
 * очередь 4 — 184-193. То есть глубокая очередь не быстрее, а чуть
 * МЕДЛЕННЕЕ: энкодер и так обгоняет рендер, и копить ему нечего.
 */
function resolveEncoderMaxQueueSize(hasGPU) {
    const fallback = hasGPU ? 16 : 30;
    const rawValue = process.env.RENDER_ENCODER_MAX_QUEUE_SIZE || process.env.ENCODER_MAX_QUEUE_SIZE;
    const parsed = Number.parseInt(rawValue, 10);

    if (!Number.isFinite(parsed)) return fallback;
    return Math.max(1, Math.min(parsed, 256));
}

/**
 * Сверять ли КАЖДЫЙ снятый кадр с холстом (`FRAME_AUDIT=1`).
 *
 * По умолчанию выключено, и это не осторожность, а замер. Проверка читает
 * кадр обратно из видеопамяти дважды, и обратное чтение стоит дороже всей
 * остальной записи: 136-193 кадра в секунду без неё против 32-33 с ней
 * (1920×1536, H.264, ANGLE/EGL, 300 кадров, два прогона). На боксе это
 * видно так же: 1306 кадров за 70 с вместо обычных 0.41 с рендера на
 * секунду видео. Пятикратная цена превращает пятиминутный кусок в рендер
 * длиннее своего же таймаута.
 *
 * Выборочно проверять нельзя: провал попадается раз на 30 000 кадров, и
 * проверка каждого тридцатого ловила бы его раз в девятьсот записей. Либо
 * каждый кадр, либо никакой — поэтому это прибор, который включают на один
 * осознанный долгий прогон, чтобы ответить, рвётся ли снимок, а не постоянно
 * работающий сторож.
 */
function resolveFrameAudit() {
    const raw = String(process.env.FRAME_AUDIT || process.env.RENDER_FRAME_AUDIT || '').trim();
    return raw === '1' || raw.toLowerCase() === 'true';
}

async function prepareRenderPlan(glosses, hasGPU, onProgress = null, mode = 'normal', alreadyGlossed = false, languageId = null) {
    const renderText = Array.isArray(glosses) ? glosses.join(' ') : String(glosses || '');
    let renderPlan = null;
    let renderTimeoutMs = estimateFallbackTimeoutMs(renderText, { hasGPU });

    try {
        if (onProgress) onProgress(8, 'Строим план жестов...');
        const planOptions = { ...resolveRenderPlanApiConfig(languageId), mode, alreadyGlossed };
        renderPlan = await buildRenderPlan(renderText, planOptions);
        renderTimeoutMs = estimateRenderTimeoutMs(renderPlan, { hasGPU });
        console.log(`[Server] Render plan ready: ${JSON.stringify(renderPlan.stats)}, timeout=${Math.round(renderTimeoutMs / 1000)}s`);
    } catch (planErr) {
        console.warn(`[Server] Render plan unavailable, falling back to browser planning: ${planErr.message}`);
        console.log(`[Server] Fallback render timeout: ${Math.round(renderTimeoutMs / 1000)}s`);
    }

    return { renderPlan, renderTimeoutMs };
}

/**
 * Prune cache to stay under limit (LRU)
 */
/** Готовое видео в кеше: mp4 у новых рендеров, webm у снятых раньше. */
function cachedVideo(cacheKey) {
    for (const ext of ['mp4', 'webm']) {
        const candidate = path.join(CACHE_DIR, `${cacheKey}.${ext}`);
        if (fs.existsSync(candidate)) return candidate;
    }
    return null;
}

/**
 * Движение (VRMA) того же рендера в кеше: рядом с видео, под тем же ключом.
 *
 * Ключ не зависит от `motion`: руки двух рендеров одного текста совпадают, но
 * моргание случайно (Math.random в виджете), а губы расходятся на десятые доли
 * веса. Поэтому .vrma кладётся в кеш только вместе со своим видео, а видео без
 * движения убирает старый .vrma ключа — пара в кеше всегда от одного рендера.
 * Вытесняется тем же LRU, что и видео.
 */
function cachedMotion(cacheKey) {
    const candidate = path.join(CACHE_DIR, `${cacheKey}.vrma`);
    return fs.existsSync(candidate) ? candidate : null;
}

async function pruneCache() {
    try {
        const files = await fs.promises.readdir(CACHE_DIR);
        if (files.length === 0) return;

        const fileStats = await Promise.all(
            files.map(async (file) => {
                const filePath = path.join(CACHE_DIR, file);
                const stats = await fs.promises.stat(filePath);
                return { path: filePath, size: stats.size, mtime: stats.mtime };
            })
        );

        fileStats.sort((a, b) => a.mtime - b.mtime);
        let currentSize = fileStats.reduce((sum, f) => sum + f.size, 0);

        for (const file of fileStats) {
            if (currentSize <= MAX_CACHE_SIZE) break;
            await fs.promises.unlink(file.path);
            currentSize -= file.size;
            console.log(`[Cache] Pruned old file to save space. Current size: ${Math.round(currentSize/1024/1024)}MB`);
        }
    } catch (e) { console.error('[Cache] Prune error:', e); }
}



/**
 * Advanced Semaphore for queuing
 */
class Semaphore {
    constructor(max) {
        this.max = max;
        this.active = 0;
        this.waiting = [];
    }
    async acquire(onWait) {
        if (this.active < this.max) {
            this.active++;
            console.log(`[Semaphore] ACQUIRE: Slot taken. Active: ${this.active}, Waiting: ${this.waiting.length}`);
            return Promise.resolve();
        }
        return new Promise(resolve => {
            this.waiting.push({ resolve, onWait });
            console.log(`[Semaphore] QUEUED: Limit reached. Task added to queue. In queue: ${this.waiting.length}`);
            this.notify();
        });
    }
    /** Есть ли свободный слот прямо сейчас. Для передачи задачи соседу. */
    get free() {
        return this.active < this.max && this.waiting.length === 0;
    }

    release() {
        this.active--;
        console.log(`[Semaphore] RELEASE: Slot freed. Active: ${this.active}, Remaining in queue: ${this.waiting.length}`);
        if (this.waiting.length > 0) {
            this.active++;
            const { resolve } = this.waiting.shift();
            console.log(`[Semaphore] NEXT: Resolving next task from queue.`);
            resolve();
            this.notify();
        }
    }

    notify() {
        this.waiting.forEach((item, index) => {
            if (item.onWait) item.onWait(index + 1);
        });
    }
}

// Рендер идёт ПО ОДНОМУ. Карта в боксе одна, и два параллельных рендера её не
// делят, а выстраиваются в очередь внутри драйвера: пропускная способность та
// же, а время каждого удваивается. На пятиминутных кусках лекции это и убивало
// работу — замер 01.10: кусок в 301 с видео при соседе рядом писался 527 с,
// а тот, кому достался ещё и третий конкурент, упёрся в потолок 600 с и умер
// целиком. По одному: тот же кусок — порядка 270 с, и запас до потолка
// двукратный.
const renderSemaphore = new Semaphore(1);

const MUXER_LOCAL_PATH = path.join(__dirname, '../../node_modules/webm-muxer/build/webm-muxer.js');
const MUXER_CDN_URL = 'https://cdn.jsdelivr.net/npm/webm-muxer@5.0.2/build/webm-muxer.js';
// Второй мукс — mp4. Видео отдаём в нём: mp4 открывает что угодно, включая
// телефоны и монтажные программы, а webm половина из них не берёт вовсе.
// Перекодировки это не стоит — H.264 кодирует тот же браузерный энкодер, что
// писал VP8 (на боксе поддержаны avc1.4d0028 и avc1.640028).
const MP4_MUXER_LOCAL_PATH = path.join(__dirname, '../../node_modules/mp4-muxer/build/mp4-muxer.js');
const MP4_MUXER_CDN_URL = 'https://cdn.jsdelivr.net/npm/mp4-muxer@5.2.2/build/mp4-muxer.js';
const INJECT_RENDERER_PATH = path.join(__dirname, '../headless/inject-renderer.js');
const SUBTITLES_PATH = path.join(__dirname, '../headless/subtitles.js');

/**
 * Put our video pipeline inside the avatar's page.
 *
 * `inject-renderer.js` is intentionally import-free so it can be injected as a
 * plain script with no build step. The muxer is served from node_modules when
 * available so a render does not depend on a CDN; the CDN stays as a fallback
 * for setups that have not installed it yet.
 */
async function injectRenderer(page) {
    if (fs.existsSync(MUXER_LOCAL_PATH)) {
        await page.addScriptTag({ path: MUXER_LOCAL_PATH });
    } else {
        console.warn('[Server] webm-muxer not found in node_modules — falling back to CDN. Run `npm install`.');
        await page.addScriptTag({ url: MUXER_CDN_URL });
    }

    if (fs.existsSync(MP4_MUXER_LOCAL_PATH)) {
        await page.addScriptTag({ path: MP4_MUXER_LOCAL_PATH });
    } else {
        console.warn('[Server] mp4-muxer not found in node_modules — falling back to CDN. Run `npm install`.');
        await page.addScriptTag({ url: MP4_MUXER_CDN_URL });
    }

    // Субтитры лежат отдельным файлом, а не внутри рендера: так их можно
    // прогнать и посмотреть глазами, не запуская рендер целиком.
    await page.addScriptTag({ path: SUBTITLES_PATH });
    await page.addScriptTag({ path: INJECT_RENDERER_PATH });
}

/**
 * Core Video Generation Logic
 */
async function generateVideoCore(glosses, avatar, background, userAgent, onProgress = null, planning = {}) {
    let browser;
    try {
        if(onProgress) onProgress(5, 'Прогреваем видеопроцессоры...');

        // Which copy of the mirrored avatar to render with. Always 'current',
        // except for the smoke render that vets a freshly synced 'candidate'.
        const mirrorVariant = planning.mirrorVariant || 'current';
        if (!isMirrorReady(mirrorVariant)) {
            throw new Error(
                `Avatar mirror "${mirrorVariant}" is empty. Run a sync first ` +
                '(npm run avatar:sync, or POST /admin/avatar/sync).'
            );
        }

        // Карта положена, но не открывается — рендер обречён: Chrome без
        // программного растеризатора не создаст WebGL, и виджет 30 с будет
        // ждать то, чего не случится. Падаем сразу и называем, что чинить.
        const gpu = probeGpuAccess();
        if (gpu.expected && !gpu.accessible) {
            throw new Error(gpuUnavailableMessage(gpu.reason));
        }
        const hasGPU = gpu.expected;
        console.log(`[Server] GPU mode: ${hasGPU ? 'NVIDIA (EGL)' : 'ANGLE SwiftShader (CPU)'}`);
        const encoderMaxQueueSize = resolveEncoderMaxQueueSize(hasGPU);
        console.log(`[Server] Encoder queue limit: ${encoderMaxQueueSize}`);
        const preparedPlan = planning.renderPlan || typeof planning.renderTimeoutMs === 'number'
            ? {
                renderPlan: planning.renderPlan || null,
                renderTimeoutMs: typeof planning.renderTimeoutMs === 'number'
                    ? planning.renderTimeoutMs
                    : estimateRenderTimeoutMs(planning.renderPlan, { hasGPU })
            }
            : await prepareRenderPlan(glosses, hasGPU, onProgress, planning.mode || 'normal', planning.alreadyGlossed === true, planning.languageId || null);
        const { renderPlan, renderTimeoutMs } = preparedPlan;

        browser = await puppeteer.launch({
            headless: "new",
            protocolTimeout: renderTimeoutMs + 60000,
            args: [
                '--no-sandbox',
                '--disable-setuid-sandbox',
                '--disable-web-security',
                '--disable-features=IsolateOrigins,site-per-process',
                '--allow-running-insecure-content',
                '--enable-webgl',
                // Use ANGLE+EGL when NVIDIA GPU is available, otherwise ANGLE+SwiftShader.
                ...(hasGPU
                    ? ['--use-gl=angle', '--use-angle=gl-egl']
                    : ['--use-gl=angle', '--use-angle=swiftshader', '--enable-unsafe-swiftshader']),
                // Required for headless GPU rendering
                ...(hasGPU ? ['--enable-gpu', '--disable-gpu-sandbox', '--disable-software-rasterizer', '--ozone-platform=headless'] : []),
                '--enable-gpu-rasterization',
                // `--enable-zero-copy` убран намеренно. Он просит браузер не
                // копировать текстуры, а делиться ими — для рекордера это
                // неправильный размен: экономим копию, рискуем содержимым
                // уже снятого кадра. Замер 06.10.2026: на скорость он не
                // влияет вовсе (184-193 к/с с ним и без него).
                '--ignore-gpu-blocklist',
                `--unsafely-treat-insecure-origin-as-secure=${SELF_URL}`
            ],
            executablePath: process.env.PUPPETEER_EXECUTABLE_PATH || null
        });

        // Браузер наружу: отмена задачи закрывает именно его — `evaluate`
        // тогда падает, рендер прекращается, слот освобождается.
        if (typeof planning.onBrowserReady === 'function') planning.onBrowserReady(browser);

        const page = await browser.newPage();
        
        if (onProgress) {
            await page.exposeFunction('reportProgress', (percent, msg) => {
                onProgress(percent, msg);
            });
        }
        
        await page.setUserAgent('Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/122.0.0.0 Safari/537.36');
        
        console.log(`[Server] Frame: ${FRAME.width}x${FRAME.height}`);
        await page.setViewport({ width: FRAME.width, height: FRAME.height });

        page.on('console', msg => console.log(`[Browser Console] ${msg.type().toUpperCase()}: ${msg.text()}`));
        page.on('pageerror', err => console.error(`[Browser Error] ${err.message}`));
        page.on('requestfailed', request => {
            console.log(`[Browser Blocked] ${request.failure()?.errorText || 'Failed'}: ${request.method()} ${request.url()}`);
        });

        // Render inside the avatar's own embed page (served from our local
        // mirror), then inject our renderer into it. The avatar stays untouched:
        // we only call its public API from the injected script.
        const rendererUrl = `${mirrorEntryUrl(SELF_URL, mirrorVariant)}?${new URLSearchParams({
            apiUrl: AVATAR_PAGE_API_URL,
            apiKey: AVATAR_API_KEY,
            // Язык страницы — запасной путь: при готовом плане рендер берёт язык
            // из плана, а без плана (шлюз не ответил) страница разбирает сама.
            languageId: renderLanguageId(planning.languageId),
            // Просим аватар включить preserveDrawingBuffer: мы снимаем каждый
            // кадр с холста уже после отрисовки, а без флага содержимое буфера
            // в этот момент не определено — в видео пропадали целые меши
            // (пиджак, рукава) на 5% кадров. Обычному просмотру флаг не нужен
            // и стоит памяти, поэтому его просит только запись.
            record: '1',
            // Аватар называем в адресе: виджет сразу грузит его, а не того,
            // кто в CMS отмечен «по умолчанию». Страница потом проверяет,
            // что показан именно он (ensureAvatar).
            ...(avatar ? { avatar } : {}),
        }).toString()}`;

        console.log(`[Server] Navigating to mirrored avatar page: ${mirrorEntryUrl(SELF_URL, mirrorVariant)}`);
        if(onProgress) onProgress(10, 'Материализуем 3D-аватар из матрицы 🕶');
        await page.goto(rendererUrl, { waitUntil: 'networkidle0', timeout: 30000 });

        console.log(`[Server] Injecting muxer and headless renderer...`);
        await injectRenderer(page);

        console.log(`[Server] Waiting for the injected renderer...`);
        await page.waitForFunction(() => window.headlessRendererReady === true, { timeout: 30000 });

        if(onProgress) onProgress(20, 'Анализируем текст и подбираем жесты 🧠');
        console.log(`[Server] Starting recording...`);
        
        let renderTimer;
        let dataUrl;
        try {
            dataUrl = await Promise.race([
                page.evaluate(async (config) => {
                    return await window.startHeadlessRender(config);
                }, {
                    glosses,
                    avatar,
                    background,
                    renderPlan,
                    // The gateway was already called once, server-side. Hand the
                    // response over so the page does not translate a second time.
                    translateResponse: renderPlan?.response || null,
                    languageId: renderPlan?.languageId || null,
                    // Positional per-gloss data: lips speak tokens[i].word while the
                    // hands sign the gloss; speeds[i] scales that gesture.
                    tokens: planning.tokens || [],
                    speeds: planning.speeds || [],
                    // pauses[i] — тишина ПОСЛЕ жеста i, не делится на rate.
                    pauses: planning.pauses || [],
                    // Тишина до первого жеста — тем же механизмом, что хвост.
                    leadSeconds: typeof planning.leadSeconds === 'number' ? planning.leadSeconds : 0,
                    tailSeconds: typeof planning.tailSeconds === 'number'
                        ? planning.tailSeconds
                        : DEFAULT_TAIL_SECONDS,
                    subtitles: planning.subtitles || null,
                    // Снять позу аватара по кадрам (VRMA) — только когда о ней
                    // просили; без флага страница ничего лишнего не делает.
                    motion: planning.motion === MOTION_VRMA ? MOTION_VRMA : null,
                    renderProfile: { hasGPU, encoderMaxQueueSize, frameAudit: resolveFrameAudit() }
                }),
                new Promise((_, reject) => {
                    renderTimer = setTimeout(
                        () => reject(new Error(`Render timeout: exceeded ${Math.round(renderTimeoutMs / 1000)} seconds`)),
                        renderTimeoutMs
                    );
                })
            ]);
        } finally {
            clearTimeout(renderTimer);
        }

        if (!dataUrl || typeof dataUrl !== 'string') {
            throw new Error('Render failed: no data returned from browser');
        }

        if(onProgress) onProgress(80, 'Упаковываем магию в пиксели...');

        const base64Data = dataUrl.split(',')[1];
        const buffer = Buffer.from(base64Data, 'base64');

        // Контейнер выбирает страница (mp4, если браузер умеет H.264), и
        // называет его в самом dataURL. Расширение файла должно совпасть:
        // по нему и плеер, и наш же срез подписи понимают, что внутри.
        const mime = /^data:([^;,]+)/.exec(dataUrl)?.[1] || 'video/webm';
        const ext = mime === 'video/mp4' ? 'mp4' : 'webm';

        const requestId = Date.now() + Math.floor(Math.random() * 1000);
        const videoPath = path.join(TEMP_DIR, `render_${requestId}.${ext}`);

        await fs.promises.writeFile(videoPath, buffer);

        console.log(`[Server] Готово: ${path.basename(videoPath)}, ${Math.round(buffer.length / 1048576)} МБ`);

        // Движение забираем, пока страница жива (браузер закроется в finally).
        // Имя то же, что у видео, — файлы живут и умирают вместе. Сбой тут
        // видео не роняет: exportMotion отвечает null, и задача идёт без движения.
        let motionPath = null;
        if (planning.motion === MOTION_VRMA) {
            const exported = await exportMotion(
                page,
                path.join(TEMP_DIR, `render_${requestId}.vrma`),
                { motionFromPayload, buildVrma },
            );
            motionPath = exported ? exported.path : null;
        }
        return { videoPath, ext, mime, motionPath };

    } finally {
        if (browser) await browser.close();
    }
}

/**
 * v1: Synchronous Backend Endpoint (Retro-compatibility)
 */
app.post('/api/v1/video/generate', async (req, res) => {
    const { glosses, avatar, background, mode } = req.body;
    const hints = normalizePlaybackHints(req.body);

    if (!glosses || (!Array.isArray(glosses) && typeof glosses !== 'string')) {
        return res.status(400).json({ error: 'glosses missing' });
    }
    if (avatar && (typeof avatar !== 'string' || avatar.length > AVATAR_NAME_MAX)) {
        return res.status(400).json({ error: 'invalid avatar' });
    }

    console.log(`[Server v1] Received render request`);
    const userAgent = req.headers['user-agent'] || '';
    const resolved = await resolveAvatarOrReply(avatar, res);
    if (!resolved.ok) return;
    const renderAvatar = resolved.name;

    let acquired = false;
    try {
        // Без имени аватара (каталога нет) кэш не трогаем: неизвестно, кто в ролике.
        const cacheKey = renderAvatar
            ? getCacheKey({ glosses, avatar: renderAvatar, background, mode, ...hints })
            : null;
        // В кеше может лежать и mp4 (новые рендеры), и webm (всё, что сняли до
        // перехода). Ищем оба: старый файл отдать можно, перерисовывать его
        // ради контейнера незачем.
        const cached = cacheKey ? cachedVideo(cacheKey) : null;
        if (cached) {
            console.log(`[Cache v1] Hit for key: ${cacheKey}`);
            return res.download(cached, `animation${path.extname(cached)}`);
        }

        await renderSemaphore.acquire();
        acquired = true;
        const result = await generateVideoCore(glosses, renderAvatar, background, userAgent, null, { mode, ...hints });

        // Save to cache after successful v1 render too
        if (cacheKey) {
            await fs.promises
                .copyFile(result.videoPath, path.join(CACHE_DIR, `${cacheKey}.${result.ext}`))
                .catch(() => {});
            // Движения этот путь не снимает: старый .vrma ключа — от другого
            // рендера, в паре с новым видео он врал бы (см. cachedMotion).
            await fs.promises.unlink(path.join(CACHE_DIR, `${cacheKey}.vrma`)).catch(() => {});
            await pruneCache();
        }

        res.download(result.videoPath, `animation.${result.ext}`, async () => {
            try {
                if (fs.existsSync(result.videoPath)) await fs.promises.unlink(result.videoPath);
            } catch (cleanupErr) {
                console.error('[Server v1] Cleanup error:', cleanupErr);
            }
        });
    } catch (error) {
        console.error('[Server v1] Render error:', error);
        res.status(500).json({ error: error.message });
    } finally {
        if (acquired) renderSemaphore.release();
    }
});


/**
 * Preview gloss availability without launching the video renderer.
 */
app.post('/api/v1/video/preview', async (req, res) => {
    const { glosses, mode } = req.body;
    const hints = normalizePlaybackHints(req.body);

    if (!glosses || (!Array.isArray(glosses) && typeof glosses !== 'string')) {
        return res.status(400).json({ error: 'glosses missing or invalid' });
    }

    try {
        const planOptions = { ...resolveRenderPlanApiConfig(hints.languageId), mode: mode || 'normal', alreadyGlossed: hints.alreadyGlossed };
        const renderPlan = await buildRenderPlan(glosses, planOptions);
        const renderPreview = renderPlanToGlossPreview(renderPlan);

        if (!renderPreview || !Array.isArray(renderPreview.glossTokens)) {
            return res.status(502).json({ error: 'Gloss preview unavailable' });
        }

        res.json({ status: 'ready', ...renderPreview });
    } catch (error) {
        console.error('[Server preview] Gloss preview error:', error);
        res.status(500).json({ error: error.message });
    }
});



/**
 * v2: Asynchronous Task Creation
 */
/**
 * Сколько задач у нас в работе.
 *
 * Считаем по списку задач, а не по семафору: слот захватывается ПОЗЖЕ, уже
 * внутри фоновой работы, и в момент создания следующей задачи семафор ещё
 * показывает «свободно». На четырёх одновременных запросах это и приводило к
 * тому, что все четыре оставались у одного воркера.
 */
function tasksInFlight() {
    return countTasksInFlight(tasks);
}

/** Свободны ли мы прямо сейчас — для себя и для соседей. */
function workerIsFree() {
    // Воркер, у которого отобрали карту, работу брать не должен — он её только
    // уронит. Тогда входящая задача уйдёт соседу, а соседи не отдадут ему свою.
    const gpu = probeGpuAccess();
    if (gpu.expected && !gpu.accessible) return false;
    return renderSemaphore.free && tasksInFlight() < renderSemaphore.max;
}

// Кэш «номер воркера → адрес». Нужен, чтобы ответить на опрос чужой задачи:
// адрес соседа мы знаем, а какой у него номер — спрашиваем и запоминаем.
const peerAddressById = new Map();
let peerMapRefreshedAt = 0;

async function refreshPeerMap(maxAgeMs = 60000) {
    if (Date.now() - peerMapRefreshedAt < maxAgeMs && peerAddressById.size > 0) return;
    await Promise.all(
        WORKER_PEERS.map(async (base) => {
            try {
                const resp = await fetch(`${base}/internal/slots`, { signal: AbortSignal.timeout(1500) });
                if (!resp.ok) return;
                const data = await resp.json();
                if (data?.worker) peerAddressById.set(data.worker, base);
            } catch {
                /* сосед не ответил — в следующий раз */
            }
        }),
    );
    peerMapRefreshedAt = Date.now();
}

/** Адрес воркера, которому принадлежит задача, или null (наша/неизвестно). */
async function ownerOf(taskId) {
    const prefix = String(taskId || '').split('-')[0];
    if (!prefix || !/^w\d+$/.test(prefix) || prefix === WORKER_ID) return null;
    await refreshPeerMap();
    return peerAddressById.get(prefix) || null;
}

/**
 * Переслать ответ соседа как свой — поток в поток.
 *
 * Нужно затем, что задача живёт в памяти того, кто её начал, а опрос может
 * прийти к любому: адреса контейнеров меняются при пересборке, и полагаться
 * на маршрутизацию снаружи оказалось нельзя — после одной пересборки все
 * опросы задач w0 стали отвечать «task not found», хотя задача была жива.
 */
async function pipeFromOwner(req, res, url) {
    const upstream = await fetch(url, {
        // Сосед — тот же генератор и пускает только с ключом.
        headers: { accept: req.get('accept') || '*/*', ...apiGuard.peerHeaders() },
        signal: AbortSignal.timeout(1200000),
    });
    res.status(upstream.status);
    for (const name of ['content-type', 'content-length', 'content-disposition', 'cache-control']) {
        const value = upstream.headers.get(name);
        if (value) res.setHeader(name, value);
    }
    if (!upstream.body) return res.end();
    const reader = upstream.body.getReader();
    req.on('close', () => reader.cancel().catch(() => {}));
    for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        res.write(Buffer.from(value));
    }
    res.end();
}

/**
 * Свободен ли этот воркер. Спрашивают только соседи, по внутренней сети;
 * nginx наружу /internal не отдаёт.
 */
app.get('/internal/slots', async (_req, res) => {
    const access = probeGpuAccess();
    res.json({
        worker: WORKER_ID || null,
        free: workerIsFree(),
        active: renderSemaphore.active,
        inFlight: tasksInFlight(),
        queued: renderSemaphore.waiting.length,
        // Занятость карты: по ней сосед решает, стоит ли отдавать работу.
        gpu: await gpuLoad(),
        // false — карта положена, но не открывается (см. gpu-access.js);
        // null — карты нет вовсе, рендер на CPU.
        gpuAccessible: access.expected ? access.accessible : null,
        gpuError: access.reason,
    });
});

/**
 * Найти свободного соседа. Возвращает его адрес или null.
 *
 * Опрашиваем всех разом и берём первого ответившего «свободен»: опрос дешёвый,
 * а последовательный обход добавлял бы к каждому куску секунды ожидания.
 */
/**
 * Загрузка СВОЕЙ видеокарты в процентах.
 *
 * Нужна, потому что карт четыре, а работают на них не только мы: на нулевой
 * живёт глоссер и временами обучает модель. Цикл съёмки на каждом кадре ждёт
 * `gl.finish()`, то есть встаёт в очередь за чужими вычислениями — замер
 * 02.10.2026: один и тот же кусок шёл 90 с на свободной карте и 452 с на той,
 * где считалось обучение. Раньше про это никто не знал: задачу раздавали по
 * числу соединений и по числу чужих задач, а не по занятости карты.
 *
 * Контейнер видит только свои карты (`NVIDIA_VISIBLE_DEVICES`), поэтому первая
 * строка `nvidia-smi` — это и есть та, на которой мы рисуем. Кэш на три
 * секунды: соседи спрашивают часто, а запуск nvidia-smi не бесплатный.
 */
let gpuLoadCache = { at: 0, value: null };

async function gpuLoad() {
    if (Date.now() - gpuLoadCache.at < 3000) return gpuLoadCache.value;
    let value = null;
    try {
        const { stdout } = await execPromise(
            'nvidia-smi --query-gpu=utilization.gpu --format=csv,noheader,nounits',
            { timeout: 2000 },
        );
        const first = Number.parseInt(String(stdout).trim().split('\n')[0], 10);
        if (Number.isFinite(first)) value = first;
    } catch {
        /* нет nvidia-smi (CPU-рендер) — считаем, что про карту ничего не знаем */
    }
    gpuLoadCache = { at: Date.now(), value };
    return value;
}

/** Выше этого считаем, что на карте работает кто-то ещё. */
const GPU_BUSY_PERCENT = 45;
/** Насколько сосед должен быть свободнее, чтобы отдавать ему работу. */
const GPU_BETTER_BY = 20;

async function findFreePeer(maxGpuLoad = null) {
    if (WORKER_PEERS.length === 0) return null;
    const probes = WORKER_PEERS.map(async (base) => {
        try {
            const resp = await fetch(`${base}/internal/slots`, {
                signal: AbortSignal.timeout(1500),
            });
            if (!resp.ok) return null;
            const data = await resp.json();
            return data?.free ? { base, gpu: typeof data.gpu === 'number' ? data.gpu : null } : null;
        } catch {
            return null;
        }
    });
    const results = (await Promise.all(probes)).filter(Boolean);
    if (results.length === 0) return null;
    // Среди свободных берём того, у кого карта свободнее: «свободен» у соседа
    // значит «нет моих задач», а карту у него может занимать обучение.
    // Отдаём работу из-за занятой карты только тому, у кого она заметно
    // свободнее: иначе кусок будет кочевать по кругу между равными соседями.
    const eligible = maxGpuLoad === null
        ? results
        : results.filter((peer) => peer.gpu !== null && peer.gpu <= maxGpuLoad);
    if (eligible.length === 0) return null;
    const known = eligible.filter((peer) => peer.gpu !== null);
    if (known.length > 0) {
        known.sort((a, b) => a.gpu - b.gpu);
        const best = known[0].gpu;
        // Между одинаково свободными — случайный: иначе все занятые воркеры
        // разом отдадут работу одному и тому же, и он встанет с очередью.
        const tied = known.filter((peer) => peer.gpu <= best + 5);
        return tied[Math.floor(Math.random() * tied.length)].base;
    }
    return eligible[Math.floor(Math.random() * eligible.length)].base;
}

app.post('/api/v1/video/generate-async', async (req, res) => {
    const { glosses, avatar, background, mode } = req.body;
    const hints = normalizePlaybackHints(req.body);

    if (!glosses || (!Array.isArray(glosses) && typeof glosses !== 'string')) {
        return res.status(400).json({ error: 'glosses missing or invalid' });
    }

    // Input validation
    if (avatar && (typeof avatar !== 'string' || avatar.length > AVATAR_NAME_MAX)) {
        return res.status(400).json({ error: 'invalid avatar' });
    }
    if (background && (typeof background !== 'string' || background.length > 50)) {
        return res.status(400).json({ error: 'invalid background' });
    }
    // Движение (VRMA) — только асинхронный путь: синхронный ответ это один файл,
    // и отдать из него второй некуда. Поле лежит в req.body и поэтому едет
    // дальше вместе с задачей — и соседу при передаче, и в task.requestBody.
    const motionRequest = parseMotion(req.body.motion);
    if (!motionRequest.ok) {
        return res.status(400).json({ error: motionRequest.error });
    }
    const motion = motionRequest.motion;

    // Аватар называем по имени до всего остального: ключ кэша, сосед, которому
    // может уйти задача, и страница рендера должны знать одного и того же.
    const resolved = await resolveAvatarOrReply(avatar, res);
    if (!resolved.ok) return;
    const renderAvatar = resolved.name;
    if (renderAvatar) req.body.avatar = renderAvatar;

    // Мы заняты, а сосед свободен — отдаём задачу ему и возвращаем ЕГО номер.
    // Номер несёт префикс воркера, поэтому опрос статуса потом придёт туда же.
    // Заголовок не даёт переданной задаче уехать дальше по кругу.
    if (!workerIsFree() && req.get('X-Render-Handoff') !== '1') {
        const peer = await findFreePeer();
        if (peer) {
            try {
                const forwarded = await fetch(`${peer}/api/v1/video/generate-async`, {
                    method: 'POST',
                    headers: {
                        'content-type': 'application/json',
                        'X-Render-Handoff': '1',
                        ...apiGuard.peerHeaders(),
                    },
                    body: JSON.stringify(req.body),
                    signal: AbortSignal.timeout(15000),
                });
                if (forwarded.ok) {
                    const data = await forwarded.json();
                    console.log(`[Handoff] Задача передана соседу ${peer}: ${data.taskId}`);
                    return res.json(data);
                }
                console.warn(`[Handoff] Сосед ${peer} ответил ${forwarded.status} — берём себе`);
            } catch (err) {
                console.warn(`[Handoff] Сосед ${peer} недоступен (${err.message}) — берём себе`);
            }
        }
    }

    const taskId = WORKER_ID ? `${WORKER_ID}-${crypto.randomUUID()}` : crypto.randomUUID();
    const userAgent = req.headers['user-agent'] || '';

    // Prune old completed/error tasks if over limit
    const MAX_TASKS = 500;
    if (tasks.size >= MAX_TASKS) {
        for (const [id, t] of tasks.entries()) {
            if (t.status === 'error' || t.status === 'completed') {
                cleanupTask(id);
            }
            if (tasks.size < MAX_TASKS) break;
        }
        // Hard cap: reject if still at limit (all processing)
        if (tasks.size >= MAX_TASKS) {
            return res.status(503).json({ error: 'Server busy. Try again later.' });
        }
    }

    // Застолбить место СРАЗУ, до похода за планом рендера.
    //
    // План строится сетевым запросом к шлюзу и занимает секунды. Пока он
    // строился, задачи в списке не было — и следующий запрос видел воркер
    // свободным и тоже оставался здесь. На четырёх одновременных кусках все
    // четыре оседали у одного, а три карты простаивали.
    tasks.set(taskId, {
        status: 'processing',
        progress: 0,
        message: 'Готовим план рендера...',
        downloadUrl: null,
        sseResponse: null,
    });

    const hasGPU = hasRendererGPU();
    let renderPlan;
    let renderTimeoutMs;
    try {
        ({ renderPlan, renderTimeoutMs } = await prepareRenderPlan(glosses, hasGPU, null, mode, hints.alreadyGlossed, hints.languageId));
    } catch (err) {
        // План не построился — место освобождаем, иначе воркер будет считать
        // себя занятым до перезапуска.
        tasks.delete(taskId);
        throw err;
    }

    // tokens/speeds are positional: the avatar ignores tokens outright when the
    // count differs from the sequence, so tell the caller rather than shipping a
    // video whose mouth silently fell back to speaking glosses.
    const sequenceLength = renderPlan?.response?.sequence?.length ?? null;
    const hintWarnings = [];
    if (hints.tokens.length && sequenceLength !== null && hints.tokens.length !== sequenceLength) {
        hintWarnings.push(`tokens: got ${hints.tokens.length} for ${sequenceLength} glosses — ignored, lips will speak the glosses`);
    }
    if (hints.speeds.length && sequenceLength !== null && hints.speeds.length !== sequenceLength) {
        hintWarnings.push(`speeds: got ${hints.speeds.length} for ${sequenceLength} glosses — missing entries default to 1`);
    }
    if (hints.pauses.length && sequenceLength !== null && hints.pauses.length !== sequenceLength) {
        hintWarnings.push(`pauses: got ${hints.pauses.length} for ${sequenceLength} glosses — missing entries fall back to the usual gap`);
    }
    if (hintWarnings.length) console.warn(`[Server] Playback hints mismatch — ${hintWarnings.join('; ')}`);
    const renderPreview = renderPlan ? renderPlanToGlossPreview(renderPlan) : null;

    // Дополняем застолблённую запись тем, что стало известно из плана.
    // requestBody держим затем, что ждущую задачу можно отдать освободившемуся
    // соседу — а для этого нужно, из чего её пересоздать.
    tasks.set(taskId, {
        ...tasks.get(taskId),
        requestBody: req.body,
        // Были ли субтитры — нужно на выдаче: копию без подписи просят у той же
        // задачи, и срезать полосу можно только у того, у кого она есть.
        subtitles: hints.subtitles || null,
        status: 'processing',
        progress: 0,
        message: 'Задача создана...',
        downloadUrl: null,
        sseResponse: null,
        renderPlan,
        renderTimeoutMs,
        renderPreview
    });


    res.json({
        taskId,
        status: 'queued',
        ...(renderPreview || {}),
        ...(hintWarnings.length ? { warnings: hintWarnings } : {}),
    });

    // Background processing
    (async () => {
        const task = tasks.get(taskId);
        let acquired = false;
        
        const onProgress = (pct, msg) => {
            // Процент не убывает. Этапы считают его независимо (страница — по
            // кадрам, сервер — по шагам), и любой их перехлёст на экране
            // выглядит как откат: «80, потом снова 75». Пусть лучше число
            // постоит на месте, чем поедет назад.
            task.progress = Math.max(task.progress ?? 0, pct);
            task.message = msg;
            if (task.sseResponse) {
                task.sseResponse.write(
                    `data: ${JSON.stringify({ progress: task.progress, message: msg })}\n\n`,
                );
            }
        };

        try {
            // --- Caching Layer ---
            // Без имени аватара (каталога нет) кэш не трогаем: неизвестно, кто в ролике.
            const cacheKey = renderAvatar
                ? getCacheKey({ glosses, avatar: renderAvatar, background, mode, ...hints })
                : null;
            // С `motion` попаданием считаем только пару «видео + движение»:
            // одно видео без файла отдало бы готовую задачу без того, что
            // человек ждёт для правки в Blender. Движения в кеше нет (видео
            // клали рендеры без `motion`) — рендерим заново, и обе записи
            // лягут в кеш. Портал просит движение у каждого куска, так что без
            // этого повторный кусок лекции всегда шёл бы на карту.
            const cachePath = cacheKey ? cachedVideo(cacheKey) : null;
            const cachedMotionPath = cacheKey && motion ? cachedMotion(cacheKey) : null;

            if (cachePath && (!motion || cachedMotionPath)) {
                console.log(`[Cache] Hit for key: ${cacheKey}${cachedMotionPath ? ' (с движением)' : ''}`);
                task.finalFilePath = cachePath;
                // Путь в CACHE_DIR: cleanupTask удаляет движение только из TEMP_DIR.
                task.motionPath = cachedMotionPath;
                task.downloadUrl = `/api/v1/video/cache/${path.basename(cachePath)}`;
                task.status = 'completed';
                task.progress = 100;
                task.message = 'Готово (из кэша)!';

                if (task.sseResponse) {

                    task.sseResponse.write(`data: ${JSON.stringify({
                        progress: 100,
                        message: 'Готово (из кэша)!',
                        downloadUrl: task.downloadUrl,
                        ...(taskHasMotion(task) ? { motion: true } : {}),
                    })}\n\n`);
                    task.sseResponse.end();
                }
                return; // Early exit on cache hit
            }


            // --- Queue & Generation ---
            //
            // Пока стоим в очереди, приглядываем за соседями: освободился
            // кто-то раньше нас — отдаём работу ему. Иначе задача прилипала к
            // своему воркеру, и на хвосте одна карта работала, а соседние
            // простаивали. Клиент при этом ничего не замечает: номер задачи
            // прежний, а статус и файл мы проксируем тому, кто считает.
            //
            // Сторожим и второй случай: мы свободны, но на нашей карте считает
            // кто-то чужой (обучение глоссера живёт на нулевой). Тогда работу
            // тоже лучше отдать — соседу со свободной картой тот же кусок
            // достаётся впятеро быстрее.
            /** Отдать задачу соседу. true — отдали, дальше считать не надо. */
            const handOff = async (peer, why) => {
                if (!peer || task.movedTo || task.startedLocally) return false;
                try {
                    const resp = await fetch(`${peer}/api/v1/video/generate-async`, {
                        method: 'POST',
                        headers: {
                            'content-type': 'application/json',
                            'X-Render-Handoff': '1',
                            ...apiGuard.peerHeaders(),
                        },
                        body: JSON.stringify(task.requestBody || {}),
                        signal: AbortSignal.timeout(20000),
                    });
                    if (!resp.ok) return false;
                    const data = await resp.json();
                    task.movedTo = { base: peer, taskId: data.taskId };
                    task.message = 'Передано свободной карте...';
                    console.log(`[Миграция] Задача ${taskId} уехала к ${peer} (${why}): ${data.taskId}`);
                    // Отдав работу, мы выходим из фоновой функции и до её
                    // обычной уборки не доходим — запись оставалась в памяти
                    // до перезапуска. Срок тот же час, что у готовой задачи:
                    // он заведомо переживает чужой рендер, а переадресация
                    // нужна ровно пока клиент опрашивает и качает.
                    setTimeout(() => {
                        if (tasks.has(taskId)) cleanupTask(taskId);
                    }, 3600000);
                    return true;
                } catch (err) {
                    console.warn(`[Миграция] Не вышло отдать ${taskId}: ${err.message}`);
                    return false;
                }
            };

            const ourGpu = await gpuLoad();
            const gpuCrowded = typeof ourGpu === 'number' && ourGpu >= GPU_BUSY_PERCENT;

            // Карта занята чужой работой — спрашиваем соседей СРАЗУ, до того как
            // возьмём слот. Через сторожа ниже это не работает: он просыпается
            // раз в пять секунд, а свободный воркер начинает считать мгновенно
            // и ставит `startedLocally` — отдавать уже поздно. Именно так первая
            // версия этой правки и промолчала: задача честно осталась на карте,
            // где шло обучение, и считалась впятеро дольше.
            if (gpuCrowded && renderSemaphore.free && WORKER_PEERS.length > 0) {
                const peer = await findFreePeer(ourGpu - GPU_BETTER_BY);
                if (await handOff(peer, `карта занята на ${ourGpu}%`)) return;
            }

            let migration = null;
            if (!renderSemaphore.free && WORKER_PEERS.length > 0) {
                migration = setInterval(async () => {
                    if (task.status !== 'processing' || task.movedTo) return;
                    // Пока спрашивали соседей, могли начать считать сами —
                    // тогда отдавать нельзя: получится два рендера одного
                    // куска на двух картах.
                    if (await handOff(await findFreePeer(), 'освободился сосед')) {
                        clearInterval(migration);
                        migration = null;
                    }
                }, 5000);
            }

            await renderSemaphore.acquire((pos) => {
                onProgress(0, `Ждем очереди (вы #${pos} в списке)...`);
            });
            if (migration) { clearInterval(migration); migration = null; }
            // Пока ждали слот, задачу успели отдать соседу — считать не надо.
            if (task.movedTo) {
                renderSemaphore.release();
                return;
            }
            // Пока стояли в очереди, задачу могли отменить — тогда слот
            // отдаём сразу, не запуская браузер.
            if (task.cancelled) {
                renderSemaphore.release();
                return;
            }
            task.startedLocally = true;
            acquired = true;

            const result = await generateVideoCore(glosses, renderAvatar, background, userAgent, onProgress, {
                renderPlan: task.renderPlan,
                renderTimeoutMs: task.renderTimeoutMs,
                mode: mode,
                motion,
                onBrowserReady: (instance) => { task.browser = instance; },
                ...hints
            });

            // Save to Cache for next time
            if (cacheKey) {
                try {
                    await fs.promises.copyFile(result.videoPath, path.join(CACHE_DIR, `${cacheKey}.${result.ext}`));
                    // Пара «видео + движение» в кеше — всегда от одного рендера:
                    // видео без движения убирает старый .vrma этого ключа (его
                    // могло пережить вытесненное видео), иначе губы и моргание
                    // из файла разошлись бы с роликом.
                    const cachedMotionFile = path.join(CACHE_DIR, `${cacheKey}.vrma`);
                    if (result.motionPath) {
                        await fs.promises.copyFile(result.motionPath, cachedMotionFile);
                    } else {
                        await fs.promises.unlink(cachedMotionFile).catch(() => {});
                    }
                    console.log(`[Cache] Saved new entry: ${cacheKey}${result.motionPath ? ' (с движением)' : ''}`);
                    await pruneCache();
                } catch (cacheErr) {
                    console.error('[Cache] Save error:', cacheErr);
                }
            }


            task.finalFilePath = result.videoPath;
            task.otherFilePath = null;
            // Файл движения (если снялся) — рядом с видео в TEMP_DIR; уйдёт
            // вместе с ним (cleanupTask, LRU-уборка).
            task.motionPath = result.motionPath || null;
            task.downloadUrl = `/api/v1/video/cache/${cacheKey}.${result.ext}`;
            task.status = 'completed';

            if (task.sseResponse) {

                task.sseResponse.write(`data: ${JSON.stringify({
                    progress: 100,
                    message: 'Готово!',
                    downloadUrl: task.downloadUrl,
                    ...(taskHasMotion(task) ? { motion: true } : {}),
                })}\n\n`);
                task.sseResponse.end();
            }
            
            // Auto cleanup memory after 1 hour if not downloaded
            setTimeout(() => {
                if(tasks.has(taskId)) {
                    cleanupTask(taskId);
                }
            }, 3600000);
            
        } catch (err) {
            console.error(`[Server v2] Task ${taskId} failed:`, err);
            task.status = 'error';
            // Отменённая задача падает закрытым браузером — человеку про это
            // знать незачем, он сам нажал «остановить».
            task.errorMessage = task.cancelled ? 'Отменено' : err.message;
            if (task.sseResponse) {
                task.sseResponse.write(`data: ${JSON.stringify({ error: err.message, progress: 0 })}\n\n`);
                task.sseResponse.end();
            }
            // Auto cleanup error tasks after 5 minutes
            setTimeout(() => {
                if (tasks.has(taskId)) cleanupTask(taskId);
            }, 300000);
        } finally {
            if (acquired) renderSemaphore.release();
        }
    })();
});



/**
 * v2: SSE Status Endpoint
 */
app.get('/api/v1/video/status/:taskId', async (req, res) => {
    const taskId = req.params.taskId;
    let task = tasks.get(taskId);

    // Задача уехала к соседу (освободился раньше нас) — спрашиваем у него.
    if (task?.movedTo) {
        return pipeFromOwner(req, res, `${task.movedTo.base}/api/v1/video/status/${task.movedTo.taskId}`)
            .catch(() => res.status(502).json({ error: 'owner_unreachable' }));
    }

    if (!task) {
        // Чужая задача: отвечает тот, у кого она есть. Снаружи запрос мог
        // прийти к любому воркеру, и это нормально.
        const owner = await ownerOf(taskId);
        if (owner) {
            return pipeFromOwner(req, res, `${owner}/api/v1/video/status/${taskId}`)
                .catch(() => res.status(502).json({ error: 'owner_unreachable' }));
        }
        return res.status(404).json({ error: 'Task not found' });
    }

    res.setHeader('Content-Type', 'text/event-stream');
    res.setHeader('Cache-Control', 'no-cache');
    res.setHeader('Connection', 'keep-alive');
    res.setHeader('X-Accel-Buffering', 'no'); // Disable Nginx buffering


    task.sseResponse = res;

    // Defeat Vite/Nginx buffers with 2KB of empty padding in a comment
    res.write(`: ${'x'.repeat(2048)}\n\n`);

    // Send immediate current state
    const initialState = { 
        progress: task.progress, 
        message: task.message,
        downloadUrl: task.downloadUrl,
        status: task.status,
        error: task.errorMessage || null,
        worker: WORKER_ID || null,
        // Есть файл движения — скачать можно `download/:taskId?format=vrma`.
        ...(task.status === 'completed' && taskHasMotion(task) ? { motion: true } : {})
    };
    res.write(`data: ${JSON.stringify(initialState)}\n\n`);

    // Keep-alive ping to prevent proxy drops
    const pingInterval = setInterval(() => {
        if (task.status !== 'completed' && task.status !== 'error') {
            res.write(`: ping\n\n`);
        }
    }, 5000);

    // If task already finished, close connection after sending initial state
    if (task.status === 'completed' || task.status === 'error') {
        clearInterval(pingInterval);
        res.end();
        return;
    }

    // Handle client disconnect
    req.on('close', () => {
        clearInterval(pingInterval);
        task.sseResponse = null;
    });
});

async function cleanupTask(taskId) {
    const task = tasks.get(taskId);
    if (!task) return;
    try {
        // IMPORTANT: Never delete files from CACHE_DIR
        if (task.finalFilePath && task.finalFilePath.includes(TEMP_DIR) && fs.existsSync(task.finalFilePath)) {
            await fs.promises.unlink(task.finalFilePath);
        }
        if (task.otherFilePath && task.otherFilePath.includes(TEMP_DIR) && fs.existsSync(task.otherFilePath)) {
            await fs.promises.unlink(task.otherFilePath);
        }
        // Копия без подписи — такой же временный файл.
        if (task.cleanFilePath && task.cleanFilePath.includes(TEMP_DIR) && fs.existsSync(task.cleanFilePath)) {
            await fs.promises.unlink(task.cleanFilePath);
        }
        // Движение живёт и умирает вместе с видео задачи.
        if (task.motionPath && task.motionPath.includes(TEMP_DIR) && fs.existsSync(task.motionPath)) {
            await fs.promises.unlink(task.motionPath);
        }
    } catch(e) { console.error('Cleanup error:', e); }
    tasks.delete(taskId);
}


/**
 * Битрейт копии без подписи. Тот же, с которым пишет энкодер страницы
 * (`videoEncoder.configure` в `src/headless/inject-renderer.js`): копия должна
 * отличаться от оригинала ровно срезанной полосой, а не качеством.
 */
const CLEAN_COPY_BITRATE = '5M';
/**
 * Скорость пережима. `cpu-used 4` вместо умолчания libvpx (0) — вдвое быстрее
 * при той же картинке: замер на боксе, кусок 5.2 с, 6.8 → 4.7 с. Нулевое
 * умолчание здесь не ради качества, а по недосмотру: оно рассчитано на
 * архивное кодирование, а мы режем полосу у уже сжатого видео.
 */
const CLEAN_COPY_SPEED = ['-deadline', 'good', '-cpu-used', '4'];
/** Потоков на один ffmpeg. У VP8 их всё равно делят между token-партициями,
 *  выше восьми прироста нет. */
const CLEAN_COPY_THREADS = '8';
/**
 * На куски какой длины резать перед пережимом и сколько жать разом.
 *
 * Один ffmpeg упирается в несколько ядер и всё: у VP8 потоки делятся между
 * token-партициями. На боксе ядер 112, но Xeon 6238R медленный на поток
 * (2.2 ГГц), и пятиминутный кусок одним процессом жмётся минутами. Замер на
 * настоящем куске лекции (300.9 с, тот же бокс):
 *
 *   один ffmpeg               202 с
 *   сегментами параллельно     64 с
 *
 * Сегменты режутся БЕЗ перекодировки (`-c copy`) по ключевым кадрам — страница
 * ставит их раз в секунду, так что граница всегда есть, — жмутся параллельно и
 * склеиваются тоже без перекодировки; длительность на выходе совпала с
 * исходной (300.933 против 300.933 у цельного пережима).
 *
 * Потолок параллельности не про длину куска, а про то, чтобы не отобрать
 * машину у рендеров: 8 × 8 потоков это 64 ядра из 112.
 */
const CLEAN_COPY_SEGMENT_SECONDS = '40';
const CLEAN_COPY_PARALLEL = 8;

/** Запустить ffmpeg и дождаться. Наружу — последние строки stderr: без них
 *  «ffmpeg exited 1» не говорит ничего. */
function runFfmpeg(args) {
    return new Promise((resolve, reject) => {
        const proc = spawn('ffmpeg', args, { stdio: ['ignore', 'ignore', 'pipe'] });
        // Пережим не должен отбирать процессор у рендеров: кадры им снимает
        // тот же CPU, и подвинуть их ради копии значило бы растянуть очередь.
        try { os.setPriority(proc.pid, 10); } catch { /* не дали — не страшно */ }
        let tail = '';
        proc.stderr.on('data', (chunk) => { tail = (tail + chunk).slice(-2000); });
        proc.on('error', reject);
        proc.on('close', (code) => {
            if (code === 0) resolve();
            else reject(new Error(`ffmpeg exited ${code}: ${tail.trim()}`));
        });
    });
}

/**
 * Копия этого же куска без подписи — та же картинка, у которой срезана верхняя
 * полоса субтитров.
 *
 * Зачем на сервере. Подпись вжигается в кадр, а в монтаж нужен тот же кусок
 * чистым. Отрендерить его заново — это ещё раз та же карта и те же минуты;
 * срезать полосу стоит одного пережима на CPU: замер на куске в 20 с — 3.1 с,
 * то есть пятиминутный отрезок режется примерно за 45 с, мимо очереди
 * рендеров и мимо GPU.
 *
 * Пережим честный: VP8 обрезать без него нельзя. Теряется одно поколение,
 * битрейт берём тот же, что у рендера.
 *
 * Считается ПО ТРЕБОВАНИЮ и один раз на задачу: пока копию не попросили, она
 * ничего не стоит, а два одновременных запроса ждут один и тот же пережим,
 * а не запускают два ffmpeg на один файл.
 */
function cleanCopy(task) {
    if (task.cleanCopyPromise) return task.cleanCopyPromise;
    const source = task.finalFilePath;
    const target = source.replace(/\.(webm|mp4)$/, '.clean.$1');
    const webm = source.endsWith('.webm');
    task.cleanCopyPromise = (async () => {
        if (!fs.existsSync(target)) {
            const started = Date.now();
            await cropOffSubtitles(source, target, webm);
            console.log(`[Clean] ${path.basename(target)} за ${((Date.now() - started) / 1000).toFixed(1)} с`);
        }
        task.cleanFilePath = target;
        return target;
    })().catch((err) => {
        // Следующая попытка начинается заново: половина файла на диске хуже,
        // чем его отсутствие.
        task.cleanCopyPromise = null;
        fs.promises.unlink(target).catch(() => {});
        throw err;
    });
    return task.cleanCopyPromise;
}

/** Аргументы одного пережима: срезать полосу и записать в target. */
function cropArgs(source, target, webm) {
    return [
        '-y', '-i', source,
        '-vf', `crop=iw:ih-${SUBTITLE_STRIP_HEIGHT}:0:${SUBTITLE_STRIP_HEIGHT}`,
        '-c:v', webm ? 'libvpx' : 'libx264',
        ...(webm ? ['-b:v', CLEAN_COPY_BITRATE] : ['-crf', '20']),
        ...CLEAN_COPY_SPEED,
        '-threads', CLEAN_COPY_THREADS,
        '-an', target,
    ];
}

/**
 * Срезать полосу субтитров — сегментами и параллельно.
 *
 * Нарезка и склейка идут БЕЗ перекодировки, пережимается только середина.
 * Если нарезка не удалась или сегмент вышел один (кусок короткий), жмём файл
 * целиком одним проходом: ради десяти секунд видео городить сегменты незачем,
 * а падать из-за них — тем более.
 */
async function cropOffSubtitles(source, target, webm) {
    const work = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'clean-'));
    try {
        const ext = webm ? 'webm' : 'mp4';
        await runFfmpeg([
            '-y', '-i', source, '-c', 'copy', '-f', 'segment',
            '-segment_time', CLEAN_COPY_SEGMENT_SECONDS, '-reset_timestamps', '1',
            path.join(work, `seg%04d.${ext}`),
        ]);
        const segments = (await fs.promises.readdir(work))
            .filter((name) => name.startsWith('seg') && name.endsWith(`.${ext}`) && !name.includes('.out.'))
            .sort();
        if (segments.length < 2) {
            await runFfmpeg(cropArgs(source, target, webm));
            return;
        }
        const outputs = segments.map((name) => path.join(work, name.replace(`.${ext}`, `.out.${ext}`)));
        const queue = segments.map((name, i) => ({ from: path.join(work, name), to: outputs[i] }));
        const worker = async () => {
            for (;;) {
                const job = queue.shift();
                if (!job) return;
                await runFfmpeg(cropArgs(job.from, job.to, webm));
            }
        };
        await Promise.all(
            Array.from({ length: Math.min(CLEAN_COPY_PARALLEL, segments.length) }, () => worker()),
        );
        const list = path.join(work, 'list.txt');
        await fs.promises.writeFile(list, outputs.map((out) => `file '${out}'`).join('\n'));
        await runFfmpeg(['-y', '-f', 'concat', '-safe', '0', '-i', list, '-c', 'copy', target]);
    } finally {
        await fs.promises.rm(work, { recursive: true, force: true }).catch(() => {});
    }
}

/**
 * Отмена задачи.
 *
 * До этого «остановить» на портале значило «перестать ждать»: клиент бросал
 * опрос, а карта продолжала считать кусок, который уже никому не нужен — до
 * конца рендера или до таймаута в двадцать минут. Теперь закрываем браузер
 * задачи: `evaluate` падает, рендер прекращается, слот семафора освобождается
 * и достаётся следующему в очереди.
 */
app.post('/api/v1/video/cancel/:taskId', async (req, res) => {
    const taskId = req.params.taskId;
    const task = tasks.get(taskId);

    if (task?.movedTo) {
        return pipeFromOwner(req, res, `${task.movedTo.base}/api/v1/video/cancel/${task.movedTo.taskId}`)
            .catch(() => res.status(502).json({ error: 'owner_unreachable' }));
    }
    if (!task) {
        const owner = await ownerOf(taskId);
        if (owner) {
            return pipeFromOwner(req, res, `${owner}/api/v1/video/cancel/${taskId}`)
                .catch(() => res.status(502).json({ error: 'owner_unreachable' }));
        }
        return res.status(404).json({ error: 'Task not found' });
    }
    if (task.status === 'completed') {
        return res.json({ status: 'already_done' });
    }

    task.cancelled = true;
    console.log(`[Server] Задача ${taskId} отменена`);
    if (task.browser) {
        try {
            await task.browser.close();
        } catch {
            /* уже закрыт */
        }
    }
    res.json({ status: 'ok' });
});

/**
 * v2: Final Download Endpoint 
 *
 * `?subtitles=0` — тот же кусок без подписи. У задачи без субтитров это просто
 * тот же файл: резать нечего, и отдать его молча честнее, чем 400 за лишний
 * параметр, — клиенту тогда не надо помнить, с подписью он рендерил или нет.
 */
app.get('/api/v1/video/download/:taskId', async (req, res) => {
    const taskId = req.params.taskId;
    const task = tasks.get(taskId);
    // Запрос мог прийти к любому воркеру, а файл лежит у хозяина — запрос
    // уезжает к нему ВМЕСТЕ с параметрами, иначе сосед отдал бы подписанный.
    const query = req.originalUrl.includes('?') ? `?${req.originalUrl.split('?')[1]}` : '';

    if (task?.movedTo) {
        return pipeFromOwner(req, res, `${task.movedTo.base}/api/v1/video/download/${task.movedTo.taskId}${query}`)
            .catch(() => res.status(502).json({ error: 'owner_unreachable' }));
    }

    if (!task) {
        const owner = await ownerOf(taskId);
        if (owner) {
            return pipeFromOwner(req, res, `${owner}/api/v1/video/download/${taskId}${query}`)
                .catch(() => res.status(502).json({ error: 'owner_unreachable' }));
        }
    }

    // `?format=vrma` — не видео, а движение аватара (VRMA); без параметра всё как раньше.
    const choice = chooseDownload(task, taskId, req.query.format);
    if (choice.kind === 'error') {
        return res.status(choice.status).json(choice.body);
    }
    if (choice.kind === 'motion') {
        // Тип задаём сами: по расширению .vrma Express отдал бы octet-stream.
        res.setHeader('Content-Type', MOTION_CONTENT_TYPE);
        return res.download(choice.path, choice.filename);
    }

    if (!task || !task.finalFilePath) {
        return res.status(404).json({ error: 'File not ready or expired' });
    }

    const filename = `animation${path.extname(task.finalFilePath) || '.webm'}`;
    if (req.query.subtitles !== '0' || !task.subtitles) {
        return res.download(task.finalFilePath, filename);
    }

    try {
        const clean = await cleanCopy(task);
        res.download(clean, filename);
    } catch (err) {
        console.error(`[Clean] Срез подписи не вышел для ${taskId}:`, err.message);
        res.status(500).json({ error: 'clean_copy_failed' });
    }
});

/**
 * Avatar mirror management.
 *
 * A sync never goes live on trust: the freshly downloaded build has to pass the
 * gate — a test generation of a portal-like chunk (mirror-gate.js) — before it
 * replaces the one production uses. A broken avatar deploy therefore cannot
 * break video generation — it just leaves the previous mirror in place, is
 * remembered as rejected and reported in /admin/avatar/status.
 */
const GATE_GLOSSES = process.env.AVATAR_SMOKE_GLOSSES || DEFAULT_GATE_GLOSSES;
const GATE_TIMEOUT_MS = Number.parseInt(process.env.AVATAR_GATE_TIMEOUT_MS, 10) || DEFAULT_GATE_TIMEOUT_MS;
let mirrorSyncInFlight = null;

/** Длина ролика по ffprobe, с. */
function probeVideoSeconds(filePath) {
    return new Promise((resolve, reject) => {
        const proc = spawn('ffprobe', [
            '-v', 'error', '-show_entries', 'format=duration',
            '-of', 'default=noprint_wrappers=1:nokey=1', filePath,
        ], { stdio: ['ignore', 'pipe', 'pipe'] });
        let out = '';
        let err = '';
        proc.stdout.on('data', (d) => { out += d; });
        proc.stderr.on('data', (d) => { err += d; });
        proc.on('error', reject);
        proc.on('close', (code) => {
            const seconds = Number.parseFloat(out.trim());
            if (code === 0 && Number.isFinite(seconds)) resolve(seconds);
            else reject(new Error(`ffprobe: ${err.trim() || `код ${code}`}`));
        });
    });
}

/**
 * Тестовая генерация на варианте зеркала. Занимает слот воркера, как задача
 * пользователя: пока она идёт, новые задачи уходят соседям, а не делят карту.
 * @param {'current'|'candidate'} variant
 * @param {object|null} [plan] готовый план (контрольный прогон берёт тот же)
 */
async function gateTestMirror(variant, plan = null) {
    const gpu = probeGpuAccess();
    const run = {
        variant,
        error: null,
        renderMs: 0,
        videoSeconds: 0,
        gestures: 0,
        hasGPU: gpu.expected,
        referenceSeconds: readMirrorManifest('current')?.gate?.videoSeconds ?? null,
    };
    // Шлюз не ответил (prepareRenderPlan тогда молча отдаёт пустой план) —
    // сборка тут ни при чём, судить нечего.
    const skipped = (reason) => ({ ...run, passed: false, skipped: true, reason, warnings: [], at: new Date().toISOString() });
    let renderPlan = plan;
    if (!renderPlan) {
        try {
            ({ renderPlan } = await prepareRenderPlan(GATE_GLOSSES, gpu.expected, null, 'normal', true, null));
        } catch (err) {
            return skipped(`план не построен: ${err.message}`);
        }
    }
    run.gestures = renderPlan?.response?.sequence?.length || 0;
    if (run.gestures === 0) return skipped('план не построен: шлюз не отдал последовательность жестов');
    const { speeds, pauses } = gatePlaybackHints(run.gestures);

    let filePath = null;
    await renderSemaphore.acquire();
    const started = Date.now();
    try {
        const result = await generateVideoCore(GATE_GLOSSES, undefined, 'white', 'avatar-mirror-gate', null, {
            mirrorVariant: variant,
            mode: 'normal',
            renderPlan,
            renderTimeoutMs: GATE_TIMEOUT_MS,
            alreadyGlossed: true,
            speeds,
            pauses,
            tailSeconds: 1,
        });
        filePath = result.videoPath;
        run.renderMs = Date.now() - started;
        run.videoSeconds = await probeVideoSeconds(filePath);
    } catch (err) {
        run.error = err.message;
        run.renderMs = Date.now() - started;
    } finally {
        renderSemaphore.release();
        if (filePath) await fs.promises.unlink(filePath).catch(() => {});
    }
    return { ...run, ...judgeGate(run), renderPlan, at: new Date().toISOString() };
}

/** Итог гейта без плана — для журнала, статуса и манифеста. */
function gateSummary(gate) {
    if (!gate) return null;
    const { renderPlan, ...rest } = gate;
    return rest;
}

/**
 * Download the deployed avatar, put it through the gate, then promote it.
 * @param {object} [options]
 * @param {boolean} [options.force] - promote even when nothing changed; ignores a past rejection
 * @param {boolean} [options.skipSmokeTest] - promote without the gate (manual override)
 */
async function refreshAvatarMirror({ force = false, skipSmokeTest = false } = {}) {
    if (mirrorSyncInFlight) return mirrorSyncInFlight;

    mirrorSyncInFlight = (async () => {
        const log = (msg) => console.log(`[AvatarMirror] ${msg}`);
        const manifest = await syncMirror({ onLog: log });

        if (!force && isMirrorReady('current') && candidateMatchesCurrent()) {
            log('Deployed avatar is unchanged — keeping the current mirror.');
            return { changed: false, promoted: false, manifest: readMirrorManifest('current') };
        }

        const rejected = findRejected(MIRROR_ROOT, manifest);
        if (rejected && !force) {
            const built = manifest.entryLastModified ? ` от ${manifest.entryLastModified}` : '';
            log(`Сборка${built} забракована ${rejected.at}: ${rejected.reason}. Зеркало прежнее.`);
            return { changed: true, promoted: false, rejected, manifest: readMirrorManifest('current') };
        }

        let gate = null;
        if (!skipSmokeTest) {
            log('Гейт: тестовая генерация на новой сборке...');
            gate = await gateTestMirror('candidate');
            const canCompare = isMirrorReady('current');
            if (!gate.passed && !gate.skipped && canCompare) {
                log(`Гейт не пройден: ${gate.reason}. Контрольный прогон на текущей сборке...`);
                const control = await gateTestMirror('current', gate.renderPlan);
                gate.control = { passed: control.passed, reason: control.reason, renderMs: control.renderMs, videoSeconds: control.videoSeconds };
            }
            // Сборку бракуем, только когда виновата она: текущая на том же
            // прогоне проходит. Упало и там (или не с чем сравнить, или шлюз не
            // ответил) — дело в окружении, повторим на следующей проверке.
            const buildAtFault = !gate.passed && !gate.skipped && canCompare && gate.control?.passed === true;
            writeLastGate(MIRROR_ROOT, {
                ...gateSummary(gate),
                rejected: buildAtFault,
                build: { entryLastModified: manifest.entryLastModified || null, syncedAt: manifest.syncedAt },
            });
            if (!gate.passed) {
                if (buildAtFault) {
                    markRejected(MIRROR_ROOT, manifest, gate.reason);
                    log(`Гейт НЕ ПРОЙДЕН: ${gate.reason}. Сборка забракована, зеркало прежнее.`);
                } else if (gate.skipped) {
                    log(`Гейт не прогнан: ${gate.reason}. Зеркало прежнее, повторю позже.`);
                } else if (!canCompare) {
                    log(`Гейт не пройден (${gate.reason}), а сравнить не с чем — зеркала ещё нет. Сборку не бракую, повторю позже.`);
                } else {
                    log(`Гейт не пройден и на текущей сборке (${gate.control?.reason}) — дело в окружении, не в сборке. Зеркало прежнее, повторю позже.`);
                }
                return {
                    changed: true,
                    promoted: false,
                    error: gate.reason,
                    gate: gateSummary(gate),
                    candidate: manifest,
                    manifest: readMirrorManifest('current'),
                };
            }
            for (const warning of gate.warnings) log(`Гейт: предупреждение — ${warning}`);
            log(`Гейт пройден: ${gate.gestures} жестов, ролик ${gate.videoSeconds.toFixed(1)} с за ${(gate.renderMs / 1000).toFixed(1)} с.`);
            annotateMirrorManifest('candidate', {
                gate: { at: gate.at, gestures: gate.gestures, videoSeconds: gate.videoSeconds, renderMs: gate.renderMs, warnings: gate.warnings },
            });
        }

        clearRejected(MIRROR_ROOT, manifest);
        const promoted = promoteMirror();
        log(`Promoted new avatar build (synced ${promoted.syncedAt}).`);
        return { changed: true, promoted: true, gate: gateSummary(gate), manifest: promoted };
    })();

    try {
        return await mirrorSyncInFlight;
    } finally {
        mirrorSyncInFlight = null;
    }
}

/**
 * The admin surface can re-sync and roll the avatar mirror back, so it must not
 * be reachable from the internet. Loopback is always allowed (SSH in,
 * or tunnel the port); anything else needs ADMIN_TOKEN. nginx no longer proxies
 * /admin/ at all, so this is defence in depth rather than the only lock.
 */
const ADMIN_TOKEN = process.env.ADMIN_TOKEN || '';

function adminOnly(req, res, next) {
    const address = req.socket.remoteAddress || '';
    if (address === '127.0.0.1' || address === '::1' || address === '::ffff:127.0.0.1') return next();

    if (ADMIN_TOKEN && req.headers['x-admin-token'] === ADMIN_TOKEN) return next();

    return res.status(403).json({
        error: ADMIN_TOKEN
            ? 'Forbidden: bad or missing X-Admin-Token'
            : 'Forbidden: admin is loopback-only. Set ADMIN_TOKEN to allow remote access.',
    });
}

app.use('/admin', adminOnly);

app.get('/admin/avatar/status', (req, res) => {
    res.json({
        ...mirrorStatus(),
        syncInProgress: Boolean(mirrorSyncInFlight),
        gate: {
            last: readLastGate(MIRROR_ROOT),
            rejected: readRejected(MIRROR_ROOT).map(({ key, ...rest }) => rest),
        },
    });
});

app.post('/admin/avatar/sync', async (req, res) => {
    try {
        const result = await refreshAvatarMirror({
            force: req.body?.force === true,
            skipSmokeTest: req.body?.skipSmokeTest === true,
        });
        res.status(result.error ? 409 : 200).json(result);
    } catch (err) {
        console.error('[AvatarMirror] Sync failed:', err.message);
        res.status(502).json({ error: 'Avatar sync failed', detail: err.message });
    }
});

app.post('/admin/avatar/rollback', (req, res) => {
    try {
        // Откатили — значит, сборка плохая, даже если гейт её пропустил:
        // иначе следующая проверка выката поставила бы её обратно.
        const rolledBack = readMirrorManifest('current');
        const manifest = rollbackMirror();
        if (rolledBack) markRejected(MIRROR_ROOT, rolledBack, 'откат вручную');
        res.json({ manifest });
    } catch (err) {
        res.status(409).json({ error: err.message });
    }
});

// Periodic cleanup: keep TEMP_DIR under the cap (LRU)
//
// Было 500 МБ — меньше, чем одна лекция: кусок на 5 минут весит ~150 МБ, а их
// бывает четырнадцать, и файл третьего куска исчезал раньше, чем оператор
// доходил до него за копией без подписи. Задачу всё равно сносит свой час, так
// что потолок тут — про диск, а не про срок; на боксе его 300 ГБ.
const MAX_TEMP_SIZE = 20 * 1024 * 1024 * 1024; // 20 GB
setInterval(async () => {
    try {
        const files = await fs.promises.readdir(TEMP_DIR);
        if (files.length === 0) return;
        const fileStats = await Promise.all(
            files.map(async (file) => {
                const filePath = path.join(TEMP_DIR, file);
                try {
                    const stats = await fs.promises.stat(filePath);
                    return { path: filePath, name: file, size: stats.size, mtime: stats.mtime };
                } catch(e) { return null; }
            })
        );
        const valid = fileStats.filter(Boolean);
        valid.sort((a, b) => a.mtime - b.mtime); // oldest first
        let totalSize = valid.reduce((sum, f) => sum + f.size, 0);
        for (const file of valid) {
            if (totalSize <= MAX_TEMP_SIZE) break;
            try {
                await fs.promises.unlink(file.path);
                totalSize -= file.size;
                console.log(`[Cleanup] Deleted ${file.name} (LRU). Remaining: ${Math.round(totalSize/1024/1024)}MB`);
            } catch(e) {}
        }
    } catch(e) { console.error('[Cleanup] Error:', e); }
}, 600000); // Every 10 minutes

/**
 * Keep the mirrored avatar fresh.
 *
 * On boot we only sync when there is nothing to render with, so a restart never
 * blocks on the product server. Periodic refreshes are opt-in via
 * AVATAR_SYNC_INTERVAL_MS; both paths go through the smoke test.
 */
async function bootstrapAvatarMirror() {
    if (!isMirrorReady('current')) {
        console.log('[AvatarMirror] No mirror yet — fetching the deployed avatar...');
        try {
            await refreshAvatarMirror({ force: true });
        } catch (err) {
            console.error(`[AvatarMirror] Initial sync failed: ${err.message}`);
            console.error('[AvatarMirror] Video generation stays unavailable until a sync succeeds.');
        }
    } else {
        const manifest = readMirrorManifest('current');
        console.log(`[AvatarMirror] Serving mirror synced at ${manifest?.syncedAt || 'unknown time'} from ${AVATAR_URL}`);
    }

    const intervalMs = Number.parseInt(process.env.AVATAR_SYNC_INTERVAL_MS, 10);
    if (Number.isFinite(intervalMs) && intervalMs >= 60000) {
        // Первая проверка — в случайный момент интервала: воркеры стартуют
        // разом, и без сдвига четыре гейта шли бы одновременно, заняв все слоты.
        const firstInMs = Math.floor(Math.random() * intervalMs);
        console.log(`[AvatarMirror] Auto-sync every ${Math.round(intervalMs / 60000)} min, first in ${Math.round(firstInMs / 1000)} s`);
        const tick = () => {
            refreshAvatarMirror().catch(err =>
                console.error(`[AvatarMirror] Scheduled sync failed: ${err.message}`));
        };
        setTimeout(() => {
            tick();
            setInterval(tick, intervalMs);
        }, firstInMs);
    }
}

app.listen(port, '0.0.0.0', () => {
    console.log(`[Server] Video Renderer API listening at http://0.0.0.0:${port}`);
    console.log(`[Server] Avatar source: ${AVATAR_URL} (mirrored locally, never rendered on)`);
    if (!AVATAR_API_KEY) {
        console.error('[Server] ⚠️  AVATAR_API_KEY is empty — every gesture lookup will return 401 and');
        console.error('[Server]     videos will come out with moving lips and no signing. Set it in .env.');
    }
    if (!apiGuard.configured) {
        console.error('[Server] ⚠️  GENERATOR_API_KEYS is empty — every /api/v1/video request will get 401.');
        console.error('[Server]     Set it in .env (the same value the portal sends as X-API-Key).');
    }
    bootstrapAvatarMirror();
});
