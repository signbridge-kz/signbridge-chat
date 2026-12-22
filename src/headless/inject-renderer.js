/**
 * Headless video renderer — injected into the mirrored avatar page.
 *
 * This file is deliberately dependency-free: no imports, no build step. The
 * render server injects it verbatim with `page.addScriptTag({ path })` into the
 * avatar's own `embed.html` (served from our local mirror), where it drives the
 * already-constructed `window.avatarWidget`.
 *
 * Division of labour:
 *   - the avatar owns *playback* — glosses, glued second clips, per-gloss speed,
 *     lip-sync and the finger-spelling fallback all live in its
 *     `playTranslateResponse()`. We call it instead of reimplementing it, so a
 *     video always looks like what the live widget produces.
 *   - we own *recording* — deterministic virtual time, frame capture, encoding.
 *
 * Contract with the server:
 *   window.headlessRendererReady === true   → script evaluated
 *   window.startHeadlessRender(config)      → resolves to a webm data URL
 *   window.takeHeadlessMotion()             → поза аватара по кадрам (VRMA) или null;
 *                                             только если render шёл с config.motion === 'vrma'
 *   window.reportProgress(percent, message) → optional, exposed by puppeteer
 */
(function () {
    'use strict';

    const FRAMERATE = 30;
    const TICK_MS = 1000 / FRAMERATE;

    /**
     * Recording pauses while the avatar waits on the network. Bounded so a
     * background request that never settles cannot stall a render: per pause and
     * across the whole render.
     */
    const MAX_NETWORK_HOLD_MS = 5000;
    const MAX_TOTAL_NETWORK_HOLD_MS = 60000;

    /**
     * Сколько ждать первого кадра от виджета, прежде чем начать запись.
     *
     * Виджет рисует по rAF, то есть раз в ~16 мс; секунда — это шестьдесят его
     * тиков. Не уложился — значит его цикл не идёт вовсе, и ждать дальше
     * бессмысленно.
     */
    const FIRST_FRAME_WAIT_MS = 1000;

    // Captured before any hijacking so our own waiting is never virtualised.
    const nativeSetTimeout = window.setTimeout.bind(window);
    const nativeDateNow = Date.now.bind(Date);

    function realSleep(ms) {
        return new Promise((resolve) => nativeSetTimeout(resolve, ms));
    }

    async function waitFor(predicate, timeoutMs, label) {
        const deadline = nativeDateNow() + timeoutMs;
        while (!predicate()) {
            if (nativeDateNow() > deadline) {
                throw new Error(`Timed out after ${timeoutMs}ms waiting for ${label}`);
            }
            await realSleep(50);
        }
    }

    function reportProgress(percent, message) {
        if (typeof window.reportProgress === 'function') {
            try {
                window.reportProgress(percent, message);
            } catch (_) {
                /* progress reporting must never break a render */
            }
        }
    }

    // ── Движение (VRMA) ───────────────────────────────────────────────
    //
    // Рядом с видео можно снять ПОЗУ аватара в каждом кадре — для правки в
    // Blender. Склеить её из исходных клипов нельзя: переходы, обводы рук,
    // кроссфейды, паузы, скорости и губы виджет считает на лету, в хранилище
    // их нет. Зато итог каждого кадра лежит в нормализованных костях three-vrm
    // и весах выражений — их и читаем. Формат payload — контракт с
    // src/server/vrma.js (motionFromPayload). Секция без зависимостей от
    // остальной страницы: tests/unit/motion-capture.test.js вынимает её из
    // текста файла и гоняет на поддельном VRM.

    /** Кости humanoid в порядке three-vrm (VRMHumanBoneList). Список зашит, а
     *  не взят у аватара: нужны именно НОРМАЛИЗОВАННЫЕ узлы, и отсутствующую
     *  у модели кость `getNormalizedBoneNode` честно отдаёт как null. */
    const HUMAN_BONE_NAMES = [
        'hips', 'spine', 'chest', 'upperChest', 'neck', 'head', 'leftEye', 'rightEye', 'jaw',
        'leftUpperLeg', 'leftLowerLeg', 'leftFoot', 'leftToes',
        'rightUpperLeg', 'rightLowerLeg', 'rightFoot', 'rightToes',
        'leftShoulder', 'leftUpperArm', 'leftLowerArm', 'leftHand',
        'rightShoulder', 'rightUpperArm', 'rightLowerArm', 'rightHand',
        'leftThumbMetacarpal', 'leftThumbProximal', 'leftThumbDistal',
        'leftIndexProximal', 'leftIndexIntermediate', 'leftIndexDistal',
        'leftMiddleProximal', 'leftMiddleIntermediate', 'leftMiddleDistal',
        'leftRingProximal', 'leftRingIntermediate', 'leftRingDistal',
        'leftLittleProximal', 'leftLittleIntermediate', 'leftLittleDistal',
        'rightThumbMetacarpal', 'rightThumbProximal', 'rightThumbDistal',
        'rightIndexProximal', 'rightIndexIntermediate', 'rightIndexDistal',
        'rightMiddleProximal', 'rightMiddleIntermediate', 'rightMiddleDistal',
        'rightRingProximal', 'rightRingIntermediate', 'rightRingDistal',
        'rightLittleProximal', 'rightLittleIntermediate', 'rightLittleDistal',
    ];

    /** Сколько байт base64 за раз: кратно трём, чтобы куски склеивались без
     *  промежуточных «=», и укладывается в ~32 КБ — `fromCharCode.apply` на
     *  всём буфере (миллионы байт) упёрся бы в предел стека. */
    const BASE64_CHUNK_BYTES = 32766;

    /** Байты → base64. Кодируем кусками: бинарной строки на весь буфер (для
     *  пятиминутного куска это ~8 МБ) в памяти не заводим. */
    function bytesToBase64(bytes) {
        const parts = [];
        for (let at = 0; at < bytes.length; at += BASE64_CHUNK_BYTES) {
            const piece = bytes.subarray(at, Math.min(at + BASE64_CHUNK_BYTES, bytes.length));
            parts.push(btoa(String.fromCharCode.apply(null, piece)));
        }
        return parts.join('');
    }

    /**
     * Растущий буфер кадров: Float32Array, который удваивается, когда кончилось
     * место. Массив обычных чисел на пятиминутный кусок (9000 кадров × 220
     * чисел) весил бы в разы больше и грузил бы сборщик мусора на каждом кадре
     * записи.
     */
    function createFrameColumn(stride, initialFrames) {
        let data = new Float32Array(stride * (initialFrames || 1024));
        let frames = 0;
        return {
            /** Занять место под следующий кадр, вернуть смещение в `data`. */
            reserve() {
                if ((frames + 1) * stride > data.length) {
                    const bigger = new Float32Array(Math.max(data.length * 2, stride));
                    bigger.set(data);
                    data = bigger;
                }
                return stride * frames++;
            },
            /** Буфер читать только ПОСЛЕ reserve(): при росте он подменяется. */
            get data() { return data; },
            get frames() { return frames; },
            /** Записанные кадры как байты (little-endian на всех наших платформах). */
            bytes() { return new Uint8Array(data.buffer, 0, frames * stride * 4); },
        };
    }

    /**
     * Кости для записи: имя, родитель, положение в покое — по контракту.
     *
     * Родитель — ближайший предок ИЗ ЭТОГО ЖЕ списка: у нормализованных узлов
     * three-vrm пропущенные кости (нет upperChest — плечо вешается на chest)
     * уже учтены в `node.parent`, но подниматься по цепочке всё равно надо:
     * между ними могут оказаться служебные узлы. Порядок — hips первым и
     * родитель раньше ребёнка (так читает файл Blender-аддон); внутри этого —
     * порядок VRMHumanBoneList, чтобы файлы разных аватаров были схожи.
     */
    function collectMotionBones(vrm) {
        const humanoid = vrm && vrm.humanoid;
        if (!humanoid || typeof humanoid.getNormalizedBoneNode !== 'function') {
            throw new Error('у аватара нет humanoid.getNormalizedBoneNode');
        }
        const nodeByName = new Map();
        const nameByNode = new Map();
        for (const name of HUMAN_BONE_NAMES) {
            const node = humanoid.getNormalizedBoneNode(name);
            if (node) {
                nodeByName.set(name, node);
                nameByNode.set(node, name);
            }
        }
        if (!nodeByName.has('hips')) throw new Error('у аватара нет кости hips');

        const parentOf = new Map();
        for (const [name, node] of nodeByName) {
            if (name === 'hips') continue;
            let up = node.parent;
            while (up && !nameByNode.has(up)) up = up.parent;
            // Кость без предка из списка в файл не берём: положение в покое у неё
            // считалось бы от чужого узла, и пересчитать его нечем.
            if (up) parentOf.set(name, nameByNode.get(up));
        }

        const order = ['hips'];
        const placed = new Set(order);
        for (let moved = true; moved;) {
            moved = false;
            for (const name of HUMAN_BONE_NAMES) {
                if (placed.has(name) || !parentOf.has(name) || !placed.has(parentOf.get(name))) continue;
                order.push(name);
                placed.add(name);
                moved = true;
            }
        }
        const skipped = nodeByName.size - order.length;
        if (skipped > 0) console.warn(`[Headless] Движение: костей без предка пропущено ${skipped}`);

        const restPose = humanoid.normalizedRestPose || null;
        const bones = order.map((name) => {
            const node = nodeByName.get(name);
            const rest = restPose && restPose[name] && restPose[name].position;
            // Нет таблицы покоя (старая сборка three-vrm) — берём положение узла
            // как есть: запись создаётся ДО проигрывания, пока аватар стоит в покое.
            const position = Array.isArray(rest) && rest.length >= 3
                ? [Number(rest[0]), Number(rest[1]), Number(rest[2])]
                : [node.position.x, node.position.y, node.position.z];
            return { name, parent: name === 'hips' ? null : parentOf.get(name), rest: position };
        });
        return { bones, nodes: order.map((name) => nodeByName.get(name)) };
    }

    /** Имена выражений аватара. Нет менеджера выражений — пусто: движение без
     *  губ и моргания лучше, чем никакого. */
    function collectMotionExpressions(vrm) {
        const manager = vrm && vrm.expressionManager;
        if (!manager || !manager.expressions) return [];
        const names = [];
        const seen = new Set();
        for (const expression of manager.expressions) {
            const name = expression && expression.expressionName;
            if (typeof name === 'string' && name && !seen.has(name)) {
                seen.add(name);
                names.push(name);
            }
        }
        return names;
    }

    /**
     * Запись позы по кадрам. `capture()` зовут РОВНО раз на кадр, который уходит
     * в видео; `payload()` отдаёт то, что ждёт `motionFromPayload` на сервере.
     */
    function createMotionRecorder(vrm, fps, avatarName) {
        // Float32Array пишется в порядке байтов платформы, а файл ждёт little-endian.
        if (new Uint8Array(new Uint32Array([1]).buffer)[0] !== 1) {
            throw new Error('платформа big-endian');
        }
        const { bones, nodes } = collectMotionBones(vrm);
        const expressionNames = collectMotionExpressions(vrm);
        const manager = vrm.expressionManager;
        const rotations = createFrameColumn(bones.length * 4);
        const hips = createFrameColumn(3);
        const weights = createFrameColumn(expressionNames.length);
        const hipsNode = nodes[0];

        return {
            get frames() { return rotations.frames; },
            boneCount: bones.length,
            expressionCount: expressionNames.length,
            capture() {
                const at = rotations.reserve();
                const hipsAt = hips.reserve();
                const weightsAt = weights.reserve();
                const rot = rotations.data;
                for (let i = 0; i < nodes.length; i++) {
                    const q = nodes[i].quaternion;
                    const o = at + i * 4;
                    rot[o] = q.x; rot[o + 1] = q.y; rot[o + 2] = q.z; rot[o + 3] = q.w;
                }
                const hp = hips.data;
                hp[hipsAt] = hipsNode.position.x;
                hp[hipsAt + 1] = hipsNode.position.y;
                hp[hipsAt + 2] = hipsNode.position.z;
                const wd = weights.data;
                for (let i = 0; i < expressionNames.length; i++) {
                    const value = manager.getValue(expressionNames[i]);
                    wd[weightsAt + i] = typeof value === 'number' && Number.isFinite(value) ? value : 0;
                }
            },
            payload() {
                return {
                    version: 1,
                    fps,
                    frameCount: rotations.frames,
                    metaVersion: String((vrm.meta && vrm.meta.metaVersion) ?? '0'),
                    avatar: avatarName || null,
                    bones,
                    rotations: bytesToBase64(rotations.bytes()),
                    hips: bytesToBase64(hips.bytes()),
                    expressions: expressionNames.map((name) => ({ name })),
                    weights: bytesToBase64(weights.bytes()),
                };
            },
        };
    }

    /** Законченная запись, ждущая, пока сервер её заберёт (takeHeadlessMotion). */
    let finishedMotion = null;

    // ── /Движение (VRMA) ──────────────────────────────────────────────

    // ── Avatar readiness ──────────────────────────────────────────────

    /**
     * `window.avatarWidget` is assigned in the widget's constructor, before its
     * async init finishes — so its presence alone means nothing. Wait for the
     * renderer, then for a VRM.
     */
    async function getWidget() {
        await waitFor(
            () => window.avatarWidget && window.avatarWidget.renderer,
            30000,
            'window.avatarWidget to be constructed',
        );
        return window.avatarWidget;
    }

    /**
     * Показать запрошенный аватар, а если не получилось — упасть.
     *
     * Сервер называет аватара и в адресе страницы (`?avatar=`), так что виджет
     * обычно сразу грузит нужного. Здесь — проверка: видео с чужим аватаром
     * хуже ошибки. 09.12.2026 куски одного видео вышли с разными аватарами,
     * когда в CMS сменили аватар по умолчанию, а генератор имени не называл и
     * считал, что по умолчанию всегда Aibek.
     *
     * Без имени (сервер не достал каталог) оставляем того, кого выбрал виджет.
     */
    async function ensureAvatar(widget, requestedAvatar) {
        // Виджет сам грузит аватара при создании. Дожидаемся этой загрузки,
        // чтобы наша смена не гонялась с ней.
        await waitFor(() => widget.currentVrm, 90000, 'the avatar to load');

        const wanted = typeof requestedAvatar === 'string' ? requestedAvatar.trim() : '';
        if (!wanted) {
            console.log(`[Headless] No avatar requested; the widget shows "${widget.currentAvatarName}".`);
            return widget.currentVrm;
        }

        if (widget.currentAvatarName !== wanted) {
            if (typeof widget.setAvatar === 'function') {
                // setAvatar ждёт каталог и отвечает, что в итоге показано.
                const result = await widget.setAvatar(wanted);
                // setAvatar останавливает показ (stop()), а при взведённом флаге
                // остановки playAnimationFromUrl сразу выходит: прогрев не
                // разобрал бы ни одного клипа и ждал бы каждый по 20 с.
                // begin() возвращает показ в состояние свежей страницы.
                const playback = widget.playback;
                if (playback && playback.stopped && typeof playback.begin === 'function') {
                    playback.begin();
                }
                if (!result || !result.ok) {
                    const reason = result && result.error ? `: ${result.error}` : '';
                    throw new Error(`Avatar "${wanted}" failed to load${reason}`);
                }
            } else {
                await widget.loadModelByName(wanted);
            }
        }

        if (!widget.currentVrm || widget.currentAvatarName !== wanted) {
            throw new Error(`Avatar "${wanted}" is not shown (the widget shows "${widget.currentAvatarName}")`);
        }
        return widget.currentVrm;
    }

    // ── Preloading ────────────────────────────────────────────────────

    /**
     * Force every downloaded clip through the widget's own parser *before*
     * recording starts.
     *
     * `playTranslateResponse()` pre-parses too, but it does so after recording
     * has begun — and parsing is CPU work that the network pause below cannot
     * cover, so those frames would show the avatar holding its last pose. Warming
     * first turns that pre-parse into cache hits.
     *
     * The parser (`loadAnimation`) is internal to the avatar bundle and cannot be
     * imported from here, so we trigger it the only way a caller can: start a
     * playback and wait for the widget's own `animationCache` to grow. We never
     * await the playback itself — only the parse — and the visual side effect is
     * irrelevant because it happens before the first captured frame.
     */
    async function warmAnimationCache(widget, preloadedUrls) {
        // Каждый клип — один раз. С prod-v1.0.81 у каждого жеста своя временная
        // ссылка на файл, и повтор жеста в тексте — новый ключ карты при той же
        // blob-ссылке. Повтор уже в кэше, кэш не растёт, и ожидание ниже
        // стояло полный таймаут: 91 повтор в пятиминутном куске — полчаса
        // впустую и падение по таймауту рендера (22.12.2026).
        const blobUrls = [...new Set([...(preloadedUrls || new Map()).values()].filter(Boolean))];
        if (blobUrls.length === 0 || !widget.currentVrm) return;

        // Ключ кэша — тот же, что берёт сам виджет (loadAnimation): постоянный
        // удалённый адрес файла, у старых сборок — сама blob-ссылка.
        const manager = widget.downloadManager;
        const cacheKey = manager && typeof manager.remoteFor === 'function'
            ? (blobUrl) => manager.remoteFor(blobUrl)
            : (blobUrl) => blobUrl;

        reportProgress(30, 'Загружаем 3D-данные из подсознания (S3)...');

        for (const blobUrl of blobUrls) {
            if (widget.animationCache.has(cacheKey(blobUrl))) continue;
            const sizeBefore = widget.animationCache.size;
            try {
                widget.playAnimationFromUrl(blobUrl).catch(() => {});
                await waitFor(
                    () => widget.animationCache.size > sizeBefore,
                    20000,
                    'animation clip to be parsed',
                );
            } catch (error) {
                console.warn('[Headless] Failed to warm an animation clip:', error.message);
            }
        }

        // Put the avatar back to a clean idle pose and let the fade finish in
        // real time, so recording starts from rest rather than mid-gesture.
        try {
            widget.returnToRestPose();
        } catch (_) {
            /* older builds may not expose it — not fatal */
        }
        await realSleep(700);

        // Закрыть ожидания, которые прогрев открыл и бросил.
        //
        // Каждый playAnimationFromUrl ждёт конца своего жеста: подписка на
        // 'finished' микшера и сторож-таймер (виджет с prod-v1.0.66). Прогрев их
        // не ждёт, и они переживали его. Вред двойной: сторож взводился на
        // настоящем setTimeout и потом попадал в очередь записи, а подписки
        // входили в baseFinishedListeners. Когда сторож их снимал (виджет
        // prod-v1.0.70), подписчиков становилось меньше базы, widgetWaiting()
        // переставал видеть ожидание клипа, и holdWhileBusy держал часы по 3 с
        // на каждом событии — 250 с видео не укладывались в таймаут.
        // stop() закрывает все ожидания разом (onStop → снять подписку и
        // сторожа), begin() снимает флаг остановки, иначе показ не начнётся.
        const playback = widget.playback;
        if (playback && typeof playback.stop === 'function' && typeof playback.begin === 'function') {
            playback.stop();
            playback.begin();
        }

        console.log(`[Headless] Animation cache warmed: ${widget.animationCache.size} clips`);
    }

    /**
     * The server normally hands us the translate response it already fetched, so
     * the avatar gateway is called once per video. Only when it is missing do we
     * ask the widget to translate on its own.
     */
    async function resolveSequence(widget, config, text) {
        if (config.translateResponse) {
            const response = config.translateResponse;
            const sequence = Array.isArray(response.sequence) ? response.sequence : [];
            const urls = sequence.length > 0
                ? await widget.downloadManager.preloadSequence(sequence)
                : new Map();
            return { response, urls };
        }

        console.warn('[Headless] No translate response from the server — translating in the page.');
        const result = await widget.downloadManager.translateAndPreload(text);
        return { response: result.response, urls: result.urls };
    }

    // ── Encoding ──────────────────────────────────────────────────────

    function resolveEncoderMaxQueueSize(renderProfile) {
        const fallback = renderProfile && renderProfile.hasGPU ? 256 : 30;
        const configured = Number.parseInt(renderProfile && renderProfile.encoderMaxQueueSize, 10);

        if (!Number.isFinite(configured)) return fallback;
        return Math.max(1, Math.min(configured, 256));
    }

    async function waitForEncoderBackpressure(videoEncoder, maxQueueSize) {
        while (videoEncoder.encodeQueueSize > maxQueueSize) {
            await realSleep(8);
        }
    }

    function applyBackground(widget, background) {
        if (background === 'green') {
            document.body.style.backgroundColor = '#00ff00';
            widget.renderer.setClearColor(0x00ff00, 1);
        } else if (background === 'transparent') {
            document.body.style.backgroundColor = 'transparent';
            widget.renderer.setClearColor(0x000000, 0);
        } else if (background) {
            document.body.style.backgroundColor = background;
            widget.renderer.setClearColor(background, 1);
        }
    }

    /**
     * Сколько секунд видео ОЖИДАЕТСЯ — чтобы проценты значили проценты.
     *
     * Раньше полоса ползла к 75% логарифмически от числа кадров: после
     * четырёх минут видео она садилась на 74% и стояла там до конца, сколько
     * бы ни осталось. Оператор видел «застряло» на нормальном рендере и
     * дважды перезапускал получасовую работу.
     *
     * Считаем по тому, что уже известно: клипы последовательности, их
     * множители скорости, паузы записи, лид и хвост. Точность тут нужна не
     * аптекарская — это шкала, а не план; промах в 10% полосу не портит.
     * Не вышло посчитать (нет последовательности) — возвращаем 0, и полоса
     * работает по-старому.
     */
    function expectedRecordingSeconds(response, config, leadMs, tailMs) {
        const sequence = Array.isArray(response?.sequence) ? response.sequence : [];
        if (sequence.length === 0) return 0;
        const speeds = Array.isArray(config.speeds) ? config.speeds : [];
        const pauses = Array.isArray(config.pauses) ? config.pauses : [];
        // Зазор между жестами у проигрывателя (PAUSE_BETWEEN_ANIMATIONS, мс) —
        // он ускоряется вместе с жестом, а вот пауза записи из pauses[] нет.
        const GAP_SECONDS = 0.15;
        let total = (leadMs + tailMs) / 1000;
        sequence.forEach((item, i) => {
            const rawRate = Number(speeds[i]);
            const rate = Number.isFinite(rawRate) && rawRate > 0 ? rawRate : 1;
            const clip = (Number(item?.duration) || 0) + (Number(item?.duration_2) || 0);
            total += clip / rate;
            const pause = Number(pauses[i]);
            total += Number.isFinite(pause) && pause > 0 ? pause : GAP_SECONDS / rate;
        });
        return total;
    }


    async function renderToVideo(config) {
        const { glosses, avatar, background, renderPlan, renderProfile } = config;

        console.log(`[Headless] Starting render for avatar: ${avatar}, glosses: ${glosses}`);

        const widget = await getWidget();

        // Невостребованная запись прошлого рендера на этой странице не нужна.
        finishedMotion = null;

        // 1. Avatar
        const vrm = await ensureAvatar(widget, avatar);

        // Движение для VRMA. Список костей собираем сейчас, до проигрывания:
        // пока аватар стоит в покое, а не в позе прогрева. Любой сбой — только
        // предупреждение: видео важнее, оно идёт как без флага.
        let motion = null;
        if (config.motion === 'vrma') {
            try {
                motion = createMotionRecorder(vrm, FRAMERATE, widget.currentAvatarName || avatar || null);
                console.log(`[Headless] Движение: записываем позу, костей ${motion.boneCount}, выражений ${motion.expressionCount}`);
            } catch (e) {
                console.warn('[Headless] Движение не записывается, видео идёт без него:', e && e.message);
            }
        }

        // 2. Background
        applyBackground(widget, background);

        const text = Array.isArray(glosses) ? glosses.join(' ') : glosses;
        reportProgress(20, 'Распознаем контекст и ищем шаблоны движений...');

        // 3. Download and parse everything we can before recording begins
        let response = null;
        let preloadedUrls = new Map();
        try {
            const resolved = await resolveSequence(widget, config, text);
            response = resolved.response;
            preloadedUrls = resolved.urls || new Map();
            await warmAnimationCache(widget, preloadedUrls);
        } catch (e) {
            console.error('[Headless] Preload error, will fallback:', e);
        }

        if (!window.WebMMuxer) {
            throw new Error('WebMMuxer not found — the muxer script was not injected');
        }

        const encWidth = window.innerWidth;
        const encHeight = window.innerHeight;

        // Субтитры. Без параметра `subtitles` фабрика отдаёт null, и кадр идёт
        // в кодек ровно как раньше — ни лишнего холста, ни лишней копии.
        const subtitles = window.HeadlessSubtitles
            ? window.HeadlessSubtitles.create({
                mode: config.subtitles,
                glosses,
                tokens: config.tokens,
                width: encWidth,
                height: encHeight,
            })
            : null;

        // Размер ФАЙЛА, а не кадра аватара: с субтитрами кадр выше на полосу
        // подписи, и настроить кодек по виджету значит срезать эту полосу.
        const outWidth = subtitles ? subtitles.width : encWidth;
        const outHeight = subtitles ? subtitles.height : encHeight;
        if (subtitles) {
            console.log(`[Headless] Субтитры: полоса ${subtitles.stripHeight}px сверху, кадр ${outWidth}x${outHeight}`);
        }

        // Контейнер: mp4, если браузер умеет кодировать H.264, иначе прежний
        // webm. Перекодировки нет ни там, ни там — кодирует один и тот же
        // энкодер, меняется кодек и упаковка. mp4 выбран потому, что его берут
        // все плееры и монтажки, а webm половина из них не открывает.
        //
        // Уровень 4.0 (`4d0028`) не прихоть: 3.1 (`42001f`) не тянет кадр
        // 1280×1024 и на боксе отвечает «не поддержан».
        const AVC_CODEC = 'avc1.4d0028';
        const avcConfig = {
            codec: AVC_CODEC,
            width: outWidth,
            height: outHeight,
            bitrate: 5_000_000,
            framerate: FRAMERATE,
        };
        let useMp4 = false;
        if (window.Mp4Muxer && typeof VideoEncoder.isConfigSupported === 'function') {
            try {
                const support = await VideoEncoder.isConfigSupported(avcConfig);
                useMp4 = !!(support && support.supported);
            } catch (e) {
                console.warn('[Headless] H.264 не проверился, пишем webm:', e && e.message);
            }
        }
        console.log(`[Headless] Контейнер: ${useMp4 ? 'mp4 (H.264)' : 'webm (VP8)'}, кадр ${outWidth}x${outHeight}`);

        const muxer = useMp4
            ? new window.Mp4Muxer.Muxer({
                target: new window.Mp4Muxer.ArrayBufferTarget(),
                video: { codec: 'avc', width: outWidth, height: outHeight },
                // Без этого moov пишется в конец файла: такой mp4 не начинает
                // играть, пока не скачан целиком, а мы отдаём его ссылкой.
                fastStart: 'in-memory',
            })
            : new window.WebMMuxer.Muxer({
                target: new window.WebMMuxer.ArrayBufferTarget(),
                video: {
                    codec: 'V_VP8',
                    width: outWidth,
                    height: outHeight,
                    frameRate: FRAMERATE,
                },
            });

        /*
         * БЕСПЛАТНЫЙ сторож пропавших кусков аватара.
         *
         * Сверять картинку попиксельно нельзя: обратное чтение кадра из
         * видеопамяти стоит пятикратной скорости записи (замер — см.
         * `resolveFrameAudit` в src/server/index.js). Но у нас уже есть число,
         * которое ничего не стоит: РАЗМЕР закодированного кадра.
         *
         * Видео межкадровое. Кадр, с которого пропал пиджак, — это огромное
         * изменение, и его P-кадр выходит аномально большим. Следующий кадр,
         * где пиджак вернулся, — такой же большой. Обычное движение так себя
         * не ведёт: оно меняет размер плавно. Поэтому ищем не отдельный
         * выброс, а ДВА ПОДРЯД: это и есть подпись «пропало и вернулось».
         *
         * Ключевые кадры (каждый тридцатый) крупные по определению — их не
         * считаем вовсе.
         *
         * Сторож не чинит кадр, он говорит, на какой секунде смотреть. Этого
         * и не хватало: до сих пор провалы ловились глазами в готовом файле.
         */
        const chunkSizes = [];
        let videoEncoder = new VideoEncoder({
            output: (chunk, meta) => {
                if (chunk.type !== 'key') {
                    chunkSizes.push({
                        second: chunk.timestamp / 1_000_000,
                        bytes: chunk.byteLength,
                    });
                }
                muxer.addVideoChunk(chunk, meta);
            },
            error: (e) => console.error('[Headless] VideoEncoder Error:', e),
        });

        videoEncoder.configure(
            useMp4
                ? { ...avcConfig, avc: { format: 'avc' } }
                : {
                    codec: 'vp8',
                    width: outWidth,
                    height: outHeight,
                    bitrate: 5_000_000,
                    framerate: FRAMERATE,
                }
        );

        // 4. Hijack the environment for deterministic time
        const originalSetTimeout = window.setTimeout;
        const originalClearTimeout = window.clearTimeout;
        const originalRAF = window.requestAnimationFrame;
        const originalDateNow = Date.now;
        const originalPerfNow = performance.now;
        const originalFetch = window.fetch;
        const originalClockDelta = widget.clock ? widget.clock.getDelta : null;
        // Какой жест идёт сейчас, знает только сам аватар, и говорит он об этом
        // наружу — `postToParent`. В рендере родительского окна нет, и событие
        // не уходит никуда; перехватываем на месте. Тем же приёмом, что время и
        // сеть выше: страница чужая, и трогаем мы её только на время записи.
        const originalPostToParent = subtitles ? widget.postToParent : null;

        let virtualTime = 0;
        // Микшер виджета и его родной update: подменяем на время записи и
        // возвращаем в finally — поэтому объявлены вне try.
        let mixerTimeMs = 0;
        let wrappedMixer = null;
        let originalMixerUpdate = null;
        /** Идёт проигрывание: виджет всегда чего-то ждёт — таймера или конца
         *  клипа. Если ждать нечего, он занят асинхронной работой (подгрузка
         *  букв дактиля, разбор анимации), и часы стоят. См. advanceTo. */
        let inPlayback = false;
        let busyHolds = 0;
        /** Подписчиков на 'finished', что висят у микшера ещё до проигрывания:
         *  они постоянные и ни о каком клипе не говорят. */
        let baseFinishedListeners = 0;
        const pendingTimeouts = [];
        let rafIdx = 0;
        let isEncoding = true;
        let frameCount = 0;
        /**
         * Сторож пропавших мешей.
         *
         * На живой лекции один кадр из 30 тысяч выходит без пиджака: голова и
         * кисти на месте, корпуса с рукавами нет. Ровно один кадр, 1/30 с.
         * `gl.finish()` снял 99.7% таких кадров (было 12 из 1025), но не все,
         * и остаточную причину по картинке не отличить: то ли three.js сам не
         * нарисовал меш, то ли снимок взят недорисованным.
         *
         * Число отрисовок за кадр (`renderer.info.render.calls`) отвечает на
         * это прямо: сцена у нас постоянная, и меньше обычного значит, что меш
         * до видеокарты не доехал. Тогда кадр перерисовывается и снимается
         * заново — и в лог идёт, помогло ли. Помогло — виноват был кадр
         * (переснимок чинит); не помогло — меш выкинули раньше, на стороне
         * сцены, и чинить надо там.
         */
        let expectedCalls = 0;
        const callCounts = new Map();
        let shortFrames = 0;
        let recoveredFrames = 0;
        let stubbornFrames = 0;
        let guardOff = false;
        /** Пока сцена догружается, отрисовок законно меньше — не считаем. */
        const GUARD_WARMUP_FRAMES = 30;
        /** Если «мало отрисовок» на каждом втором кадре — это не сбой, а наша
         *  неверная догадка о сцене: выключаем, чтобы не рендерить всё дважды. */
        const GUARD_GIVE_UP_SHARE = 0.25;
        const GUARD_GIVE_UP_AFTER = 300;
        /** Номер кадра three.js на прошлом витке. Счётчик отрисовок живёт до
         *  следующего `render()`, поэтому виток, на котором виджет не рисовал
         *  вовсе, читает ПРОШЛОЕ значение и проходит сторожа как нормальный.
         *  Такие витки в статистику не кладём — иначе сводка «всегда 14»
         *  считает эхо за измерение. */
        let lastRenderFrame = -1;
        let framesWithoutRender = 0;

        /*
         * Второй сторож — ПИКСЕЛЬНЫЙ, на уже снятом кадре.
         *
         * Первый считает отрисовки, то есть команды, которые JS выдал
         * видеокарте. Всё, что ниже — исполнение, резолв мультисэмпла, снимок
         * холста — для него невидимо: кадр с четырнадцатью отрисовками может
         * приехать в энкодер недорисованным, и счётчик скажет «норма». Ровно
         * так и вышло: 102 398 кадров подряд ровно по 14 отрисовок, а пиджак
         * на кадре всё равно пропал.
         *
         * Сравнивать кадр с ПРЕДЫДУЩИМ нельзя. Выброс по порогу «во столько-то
         * раз больше обычного движения» прячет ровно тот случай, ради которого
         * всё затевалось: пиджак занимает четверть кадра, а во время жеста
         * соседние кадры и так расходятся сильно — порог оказывается выше
         * пропажи. Проверено тестом, он на этом и падал.
         *
         * Поэтому сверяем снимок с ХОЛСТОМ, С КОТОРОГО ОН СНЯТ. Между снимком
         * и сверкой никто не рисует, а `preserveDrawingBuffer` у записи включён
         * (widget/index.js, ветка `?record=1`) — значит холст обязан показывать
         * ровно то же самое. Любое расхождение означает, что снимок взят не с
         * того состояния, и это уже не зависит ни от движения, ни от сцены.
         *
         * Если холст не совпал — снимаем ещё раз и оставляем тот снимок,
         * который ближе к холсту. Холст здесь истина: он дорисован, его ждал
         * `finish()`.
         */
        const THUMB = 32;
        // Сторож не должен иметь права уронить запись: холст заводим отдельно
        // и при неудаче просто остаёмся без проверки.
        let thumbCtx = null;
        try {
            thumbCtx = new OffscreenCanvas(THUMB, THUMB).getContext('2d', { willReadFrequently: true });
        } catch (e) {
            console.warn('[Headless] Пиксельный сторож недоступен:', e && e.message);
        }
        /** Уменьшенная копия: 3072 числа, сравнивать дёшево. */
        const thumbOf = (source) => {
            thumbCtx.drawImage(source, 0, 0, THUMB, THUMB);
            return thumbCtx.getImageData(0, 0, THUMB, THUMB).data;
        };
        /** Среднее расхождение двух копий, 0..255 на канал. */
        const thumbDiff = (a, b) => {
            let sum = 0;
            for (let i = 0; i < a.length; i += 4) {
                sum += Math.abs(a[i] - b[i]) + Math.abs(a[i + 1] - b[i + 1]) + Math.abs(a[i + 2] - b[i + 2]);
            }
            return sum / (a.length / 4 * 3);
        };
        /** Допуск на само уменьшение: холст и ImageBitmap приходят в drawImage
         *  разными путями, и фильтрация может дать расхождение в единицы. Любая
         *  настоящая пропажа на порядок больше: пиджак в четверть кадра на
         *  зелёном фоне даёт около 24, рукав — около 6. */
        const TEAR_EPSILON = 2;
        let tornSuspects = 0;
        let tornConfirmed = 0;
        let tornWorstDiff = 0;
        let thumbNoiseSum = 0;
        let thumbNoiseCount = 0;
        /** Проверка идёт только по явному флагу — см. resolveFrameAudit()
         *  в src/server/index.js: обратное чтение кадра стоит пятикратной
         *  скорости записи, и постоянно держать его нельзя. */
        const frameAudit = !!(renderProfile && renderProfile.frameAudit);
        let pixelGuardOff = thumbCtx === null || !frameAudit;
        /** Та же страховка, что у сторожа отрисовок: если «не совпало» на
         *  каждом четвёртом кадре, это наша неверная догадка, а не сбой, и
         *  удваивать работу на всю лекцию нельзя. */
        const PIXEL_GIVE_UP_SHARE = 0.25;
        const PIXEL_GIVE_UP_AFTER = 300;

        // Сколько секунд видео ждём — заполняется, когда известна
        // последовательность (до начала записи). 0 = посчитать не вышло.
        let expectedSeconds = 0;
        // Запись объявлена законченной: отчёты по кадрам больше не шлём.
        let recordingReported = false;
        let pendingNetwork = 0;
        let totalHeldMs = 0;
        const maxEncoderQueueSize = resolveEncoderMaxQueueSize(renderProfile);
        console.log(`[Headless] Encoder backpressure queue limit: ${maxEncoderQueueSize}`);

        try {
            if (subtitles) {
                widget.postToParent = function (message) {
                    try { subtitles.note(message); } catch (e) { /* подпись не стоит кадра */ }
                    return originalPostToParent.call(this, message);
                };
            }

            window.setTimeout = (cb, delay) => {
                const id = ++rafIdx;
                pendingTimeouts.push({ id, cb, fireAt: virtualTime + (delay || 0) });
                return id;
            };
            window.clearTimeout = (id) => {
                const idx = pendingTimeouts.findIndex((t) => t.id === id);
                if (idx >= 0) pendingTimeouts.splice(idx, 1);
            };

            performance.now = () => virtualTime;
            Date.now = () => virtualTime;

            /*
             * ТОЧНОЕ ВРЕМЯ СОБЫТИЙ ВНУТРИ КАДРА.
             *
             * Раньше часы шли только шагами кадра (33.3 мс). Таймер срабатывал
             * на первом кадре ПОСЛЕ своего срока, конец клипа микшер замечал
             * тоже на кадре, а следующее ожидание отсчитывалось уже от этого
             * кадра — то есть каждое ожидание теряло в среднем полкадра, и
             * потери копились. Замер на лекции (10 кусков, 8764 ожидания):
             * +150 с к времени, которое считает логика виджета, ровно по
             * 17 мс на ожидание. На ×4 это +4.5% к длине, на ×1 почти ноль —
             * планировщик s2a не мог это учесть ни одной константой.
             *
             * Теперь между кадрами часы идут от события к событию: ближайший
             * таймер или конец клипа LoopOnce. Микшер доводится ровно до этого
             * момента, событие срабатывает с часами на нём, и вся цепочка
             * await после него (следующий жест, его зазор, губы) доигрывается
             * до того, как часы двинутся дальше. Кадры по-прежнему пишутся
             * ровно раз в 33.3 мс — меняется только КОГДА внутри кадра
             * начинается следующее.
             */
            const LOOP_ONCE = 2200; // THREE.LoopOnce
            /** Защита от цикла setTimeout(0): больше событий на кадр не бывает. */
            const MAX_EVENTS_PER_FRAME = 5000;
            /** Шаг сверх расчёта, чтобы клип точно дошёл до конца, а не до
             *  duration − 1e-15 из-за округления. 1 нс на событие. */
            const FINISH_EPSILON_S = 1e-9;
            mixerTimeMs = virtualTime;

            /** Кадровый update микшера дотягивает его только до кадра: часть
             *  времени он уже прошёл подшагами между событиями. Губы, моргание
             *  и пружины VRM получают полный шаг кадра — им подшаги не нужны. */
            const wrapMixer = () => {
                const mixer = widget.mixer;
                if (!mixer || mixer === wrappedMixer) return;
                if (wrappedMixer && originalMixerUpdate) wrappedMixer.update = originalMixerUpdate;
                wrappedMixer = mixer;
                originalMixerUpdate = mixer.update;
                mixerTimeMs = virtualTime;
                mixer.update = function (deltaSeconds) {
                    if (!deltaSeconds) return originalMixerUpdate.call(mixer, 0);
                    const remaining = Math.max(0, virtualTime - mixerTimeMs) / 1000;
                    mixerTimeMs = virtualTime;
                    return originalMixerUpdate.call(mixer, remaining);
                };
            };
            wrapMixer();

            /** Когда (в мс виртуального времени) ближайший клип LoopOnce дойдёт
             *  до конца. Infinity — таких нет. */
            const nextClipEnd = () => {
                const mixer = wrappedMixer;
                if (!mixer || !Array.isArray(mixer._actions)) return Infinity;
                let best = Infinity;
                const active = mixer._nActiveActions || 0;
                for (let i = 0; i < active; i++) {
                    const action = mixer._actions[i];
                    if (!action || !action.enabled || action.paused) continue;
                    if (action.loop !== LOOP_ONCE || action._startTime !== null) continue;
                    if (action._timeScaleInterpolant) continue; // warp — время нелинейно, ловим кадром
                    const scale = action._effectiveTimeScale;
                    if (!(scale > 0)) continue;
                    const clip = action.getClip ? action.getClip() : action._clip;
                    const left = (clip.duration - action.time) / scale;
                    if (!(left >= 0)) continue;
                    best = Math.min(best, mixerTimeMs + left * 1000);
                }
                return best;
            };

            const stepMixerTo = (atMs) => {
                if (!wrappedMixer || !originalMixerUpdate) return;
                const dt = (atMs - mixerTimeMs) / 1000;
                if (dt <= 0) return;
                mixerTimeMs = atMs;
                originalMixerUpdate.call(wrappedMixer, dt + FINISH_EPSILON_S);
            };

            // Граница задачи — дождаться, пока доиграют все промисы, заведённые
            // событием. MessageChannel, а не setTimeout(0): тот подменён нами же,
            // а настоящий после пяти вложений спит по 4 мс.
            const channel = new MessageChannel();
            const channelQueue = [];
            channel.port1.onmessage = () => { const next = channelQueue.shift(); if (next) next(); };
            const macrotask = () => new Promise((resolve) => {
                channelQueue.push(resolve);
                channel.port2.postMessage(0);
            });
            const settle = async () => { await macrotask(); await macrotask(); };

            /** Ближайшее событие в мс виртуального времени: таймер или конец
             *  клипа LoopOnce. Infinity — событий нет. */
            const nextEventAt = () => {
                let nextTimer = Infinity;
                for (const t of pendingTimeouts) if (t.fireAt < nextTimer) nextTimer = t.fireAt;
                return Math.min(nextTimer, nextClipEnd());
            };

            /** Дольше одной занятости часы не держим: зависнуть хуже, чем
             *  потерять кадр. */
            const BUSY_HOLD_LIMIT_MS = 3000;
            /**
             * Ждёт ли виджет сейчас чего-то из проигрывания: своего ожидания
             * (зазор, губы, пауза речи — всё через playback.sleep) или конца
             * клипа (подписчик на 'finished' у микшера). Спрашиваем ИМЕННО его, а
             * не «есть ли вообще таймеры»: посторонний таймер страницы держал
             * часы идущими, пока виджет качал буквы, — минус 20 мс на слово.
             */
            const widgetWaiting = () => {
                const waits = widget.playback && widget.playback._waits;
                if (waits && waits.size > 0) return true;
                // Считаем только подписчиков сверх постоянных: у микшера их висит
                // два ещё до первого жеста, и «есть подписчик» значило бы «ждёт
                // клип» всегда — первый жест стартовал кадром позже (+33.3 мс).
                const listeners = wrappedMixer && wrappedMixer._listeners && wrappedMixer._listeners.finished;
                if (listeners && listeners.length > baseFinishedListeners) return true;
                // Старый виджет без реестра ожиданий — прежняя, грубая мерка.
                if (!waits) return nextEventAt() !== Infinity;
                return false;
            };
            /**
             * Виджет посреди проигрывания, но не ждёт ни своего таймера, ни
             * клипа: значит, он занят — качает буквы дактиля, читает тело
             * ответа, разбирает анимацию, грузит модуль. Часы в это время
             * стоят. Без этого на каждом дактилированном слове они убегали на
             * две трети кадра (замер: 19–21 мс на слово), а запрос, начатый
             * посреди проигрывания, сетевое удержание в начале витка ловило уже
             * ПОСЛЕ того, как кадр прошёл (ровно +33.3 мс на последовательность).
             * Ждём, пока появится, чего ждать.
             */
            const holdWhileBusy = async () => {
                if (!inPlayback) return;
                const started = originalPerfNow.call(performance);
                const limit = Math.max(BUSY_HOLD_LIMIT_MS, MAX_NETWORK_HOLD_MS);
                let held = false;
                while (
                    inPlayback &&
                    !widgetWaiting() &&
                    originalPerfNow.call(performance) - started < limit
                ) {
                    held = true;
                    // В полёте запрос — спим по-настоящему, а не крутим цикл.
                    if (pendingNetwork > 0) await realSleep(2);
                    else await macrotask();
                }
                if (held) busyHolds++;
            };

            /**
             * Довести часы до frameTime, отработав по пути все события в их
             * собственный момент. Возвращает обновлённый счётчик удержаний сети.
             */
            const advanceTo = async (frameTime, heldTotal) => {
                for (let events = 0; events < MAX_EVENTS_PER_FRAME; events++) {
                    await holdWhileBusy();
                    const at = Math.max(virtualTime, nextEventAt());
                    if (!(at <= frameTime)) break;

                    stepMixerTo(at);
                    virtualTime = at;
                    const ripe = [];
                    for (let i = pendingTimeouts.length - 1; i >= 0; i--) {
                        if (pendingTimeouts[i].fireAt <= at) ripe.push(pendingTimeouts.splice(i, 1)[0]);
                    }
                    ripe.sort((a, b) => a.fireAt - b.fireAt || a.id - b.id);
                    ripe.forEach((t) => t.cb());
                    await settle();

                    // Событие могло начать загрузку (буквы дактиля) — время
                    // стоит, пока она идёт, как и на границе кадра.
                    let held = 0;
                    while (pendingNetwork > 0 && held < MAX_NETWORK_HOLD_MS && heldTotal < MAX_TOTAL_NETWORK_HOLD_MS) {
                        await realSleep(16);
                        held += 16;
                        heldTotal += 16;
                    }
                    if (held > 0) await settle();
                }
                return heldTotal;
            };
            if (widget.clock) {
                widget.clock.getDelta = () => TICK_MS / 1000;
            }

            let rafCb = null;
            window.requestAnimationFrame = (cb) => {
                rafCb = cb;
                return ++rafIdx;
            };

            // Count in-flight requests so the loop below can hold still while the
            // avatar is waiting on one — the widget resolves finger-spelling
            // letters mid-sequence, and those round trips would otherwise be
            // recorded as the avatar holding a pose.
            window.fetch = (...args) => {
                pendingNetwork++;
                let settled;
                try {
                    settled = originalFetch.apply(window, args);
                } catch (err) {
                    pendingNetwork--;
                    throw err;
                }
                return settled.finally(() => { pendingNetwork--; });
            };

            // Первые кадры писались ЧЁРНЫМИ, и вот почему.
            //
            // Свой кадр виджет рисует из собственного rAF-колбэка. Он
            // зарегистрировал его ДО перехвата, поэтому наш `rafCb` пуст, пока
            // виджет не дойдёт до следующего тика и не перерегистрируется уже
            // через нашу подмену. Все витки цикла до этого момента ничего не
            // рисуют — а снимают.
            //
            // Снять в такой момент нечего: холст виджета создан без
            // `preserveDrawingBuffer` (см. widget/index.js; в студийном
            // рендерере он включён явно как раз потому, что та снимает кадры),
            // и буфер, прочитанный вне только что отрисованного кадра, отдаёт
            // чёрное. Отсюда чёрная заставка в начале каждого видео.
            //
            // Ждём реального тика виджета, чтобы цикл стартовал с живым
            // колбэком. Ждём ОГРАНИЧЕННО: не дождались — идём как раньше,
            // чёрный кадр лучше зависшего рендера.
            let waitedForFirstFrame = 0;
            while (rafCb === null && waitedForFirstFrame < FIRST_FRAME_WAIT_MS) {
                await realSleep(16);
                waitedForFirstFrame += 16;
            }
            if (rafCb === null) {
                console.warn(
                    `[Headless] Widget did not re-register rAF in ${FIRST_FRAME_WAIT_MS} ms —` +
                    ' the first frames may come out black',
                );
            } else {
                console.log(`[Headless] First frame ready after ${waitedForFirstFrame} ms`);
            }

            // Background deterministic loop
            //
            // Кадр k — состояние сцены РОВНО в k·TICK от начала записи, и в
            // файле он стоит на k·TICK. Раньше первый виток сначала сдвигал
            // часы, и кадр k показывал момент (k+1)·TICK: весь аватар шёл на
            // кадр раньше речи. Поэтому первый виток часы не двигает.
            //
            // Цикл живёт, пока идёт запись, и только. Конец записи — таймер
            // хвоста (`isEncoding = false`), после него кадры не пишутся, и
            // ждать остальные таймеры страницы незачем. Раньше цикл ждал, пока
            // опустеет вся очередь таймеров, а виджет с prod-v1.0.66 держит в
            // ней вечные: сторож жеста (`checkGesture`) от прогрева кэша
            // (warmAnimationCache) перевзводит себя, когда действие уже
            // остановлено. Запись не кончалась, задача висела на 80% до
            // таймаута 1200 с — 09.12.2026 так падали все куски портала.
            let firstTick = true;
            const encodingPromise = (async () => {
                while (isEncoding) {
                    // Freeze virtual time (and therefore the video) while a
                    // request is outstanding. Bounded, so a stuck background
                    // request degrades to the old behaviour instead of hanging.
                    let heldMs = 0;
                    while (
                        pendingNetwork > 0 &&
                        heldMs < MAX_NETWORK_HOLD_MS &&
                        totalHeldMs < MAX_TOTAL_NETWORK_HOLD_MS
                    ) {
                        await realSleep(16);
                        heldMs += 16;
                        totalHeldMs += 16;
                    }

                    if (isEncoding) {
                        await waitForEncoderBackpressure(videoEncoder, maxEncoderQueueSize);
                    }

                    // События внутри кадра — в ИХ момент, а не на границе кадра.
                    // См. advanceTo: без этого каждое ожидание теряло в среднем
                    // полкадра, и на лекции это набегало в минуты.
                    const frameTime = firstTick ? virtualTime : virtualTime + TICK_MS;
                    firstTick = false;
                    totalHeldMs = await advanceTo(frameTime, totalHeldMs);
                    virtualTime = frameTime;
                    wrapMixer();

                    if (rafCb) {
                        const cb = rafCb;
                        rafCb = null;
                        cb(virtualTime);
                    }

                    if (isEncoding) {
                        // Поза кадра — СЕЙЧАС. Виджет только что сделал свой
                        // тик (mixer → выражения → vrm.update → render), и до
                        // ближайшего await ни кости, ни веса никто не тронет;
                        // ниже идут await'ы (снимок холста), на которых
                        // постороннее продолжение виджета могло бы успеть
                        // сбросить позу, а картинка уже нарисована. Условие то
                        // же, что у кадра ниже (`isEncoding`), и кадр, снятый
                        // тут, уходит в кодек с этим же номером: один вызов на
                        // один кадр видео, ни лишних, ни пропущенных.
                        if (motion) {
                            try {
                                motion.capture();
                            } catch (e) {
                                motion = null;
                                console.warn('[Headless] Движение: снять позу не вышло, запись выключена:', e && e.message);
                            }
                        }

                        // Меш мог не доехать до кадра — проверяем по числу
                        // отрисовок и, если их меньше обычного, рисуем ещё раз.
                        const renderInfo = widget.renderer.info && widget.renderer.info.render;
                        // Виток без отрисовки читал бы счётчик прошлого кадра.
                        const drewThisTick = !renderInfo || renderInfo.frame !== lastRenderFrame;
                        if (renderInfo) lastRenderFrame = renderInfo.frame;
                        if (!drewThisTick) framesWithoutRender++;
                        if (!guardOff && drewThisTick && renderInfo) {
                            const calls = renderInfo.calls;
                            callCounts.set(calls, (callCounts.get(calls) || 0) + 1);
                            if (frameCount < GUARD_WARMUP_FRAMES) {
                                if (calls > expectedCalls) expectedCalls = calls;
                            } else if (calls > expectedCalls) {
                                expectedCalls = calls;
                            } else if (calls < expectedCalls) {
                                shortFrames++;
                                let after = calls;
                                try {
                                    widget.renderer.render(widget.scene, widget.camera);
                                    after = renderInfo.calls;
                                } catch (e) {
                                    console.warn('[Headless] Перерисовать кадр не вышло:', e && e.message);
                                }
                                if (after >= expectedCalls) recoveredFrames++;
                                else stubbornFrames++;
                                if (shortFrames <= 10) {
                                    console.warn(
                                        `[Headless] Кадр ${frameCount} (${(frameCount / FRAMERATE).toFixed(2)} с): отрисовок ${calls} вместо ${expectedCalls}, после перерисовки ${after}`
                                    );
                                }
                                if (
                                    frameCount >= GUARD_GIVE_UP_AFTER &&
                                    shortFrames > frameCount * GUARD_GIVE_UP_SHARE
                                ) {
                                    guardOff = true;
                                    console.warn(`[Headless] Сторож отрисовок выключен: коротких кадров ${shortFrames} из ${frameCount} — это норма сцены, а не сбой`);
                                }
                            }
                        }

                        // Ждём, пока драйвер РЕАЛЬНО дорисует кадр.
                        //
                        // `renderer.render()` только ставит команды в очередь, а
                        // снимок холста берёт то, что нарисовано на этот момент.
                        // Меши рисуются по порядку, поэтому в кадр попадали
                        // первые, а пиджак и рукава пропадали целиком — на
                        // живой лекции это мелькало на 1–5% кадров.
                        //
                        // `finish()` блокирует до конца отрисовки. Замер на
                        // ролике в 34 с: провалов было 12 из 1025 кадров, стало
                        // 0 из 1027, а время записи не выросло (30 с).
                        widget.renderer.getContext().finish();
                        let bitmap = await createImageBitmap(widget.renderer.domElement);

                        // Снимок мог застать холст на середине — сверяем
                        // кадр с холстом, с которого он снят.
                        if (!pixelGuardOff) {
                            try {
                                const shot = thumbOf(bitmap);
                                const canvasNow = thumbOf(widget.renderer.domElement);
                                const drift = thumbDiff(shot, canvasNow);
                                thumbNoiseSum += drift;
                                thumbNoiseCount++;
                                if (drift > TEAR_EPSILON) {
                                    tornSuspects++;
                                    if (drift > tornWorstDiff) tornWorstDiff = drift;
                                    const again = await createImageBitmap(widget.renderer.domElement);
                                    // Оставляем тот снимок, который ближе к
                                    // холсту: холст дорисован, его ждал finish().
                                    if (thumbDiff(thumbOf(again), canvasNow) < drift) {
                                        tornConfirmed++;
                                        bitmap.close();
                                        bitmap = again;
                                        if (tornConfirmed <= 10) {
                                            console.warn(
                                                `[Headless] Кадр ${frameCount} (${(frameCount / FRAMERATE).toFixed(2)} с) снят не с того состояния: расхождение с холстом ${drift.toFixed(1)}, пересняли`
                                            );
                                        }
                                    } else {
                                        again.close();
                                    }
                                    if (
                                        frameCount >= PIXEL_GIVE_UP_AFTER &&
                                        tornSuspects > frameCount * PIXEL_GIVE_UP_SHARE
                                    ) {
                                        pixelGuardOff = true;
                                        console.warn(`[Headless] Пиксельный сторож выключен: не совпало ${tornSuspects} из ${frameCount} — так расходится само уменьшение, а не кадр`);
                                    }
                                }
                            } catch (e) {
                                // Нет OffscreenCanvas или чтение не удалось —
                                // запись важнее проверки.
                                pixelGuardOff = true;
                                console.warn('[Headless] Пиксельный сторож выключен:', e && e.message);
                            }
                        }

                        // Пересъёмка сторожей тоже двигает счётчик кадров
                        // three.js — равняемся на состояние ПОСЛЕ них, иначе
                        // следующий виток без отрисовки прошёл бы как рисующий.
                        if (renderInfo) lastRenderFrame = renderInfo.frame;

                        let source = bitmap;
                        if (subtitles) {
                            try { source = subtitles.compose(bitmap); } catch (e) { source = bitmap; }
                        }
                        // Длительность кадра обязательна: без неё mp4-muxer
                        // ставит последнему кадру ноль, и файл выходит на кадр
                        // короче записанного (замер: 7103 кадра при 7104).
                        const frame = new VideoFrame(source, {
                            timestamp: (frameCount * 1_000_000) / FRAMERATE,
                            duration: 1_000_000 / FRAMERATE,
                        });
                        videoEncoder.encode(frame, { keyFrame: frameCount % 30 === 0 });
                        frame.close();
                        bitmap.close();
                        frameCount++;

                        if (frameCount % 60 === 0 && !recordingReported) {
                            const done = frameCount / FRAMERATE;
                            if (expectedSeconds > 0) {
                                // Доля записанного, зажатая в полосу 50→75.
                                const share = Math.min(1, done / expectedSeconds);
                                reportProgress(
                                    Math.round(50 + 25 * share),
                                    `Синтезируем движения: ${done.toFixed(0)} с из ${expectedSeconds.toFixed(0)} ⚡`,
                                );
                            } else {
                                // Последовательности нет — прежняя логарифмическая
                                // шкала: врёт, зато никогда не упирается в 100%.
                                const renderPct = 50 + 25 * (1 - 1 / (1 + frameCount / 300));
                                reportProgress(Math.round(renderPct), `Синтезируем движения: кадр ${frameCount} ⚡`);
                            }
                        }
                    }

                    await realSleep(0);
                }
            })();

            console.log('[Headless] Deterministic recording started');
            reportProgress(50, 'Оживляем аватар в турбо-режиме (30 FPS)...');

            // 5. Hand playback to the avatar. It owns glosses, glued clips,
            //    per-gloss speed, lip-sync and finger-spelling; we only record.
            //
            //    speeds[i] scales gesture i (and, with it, its lip timing and the
            //    pause after it). tokens[i].word is the original word behind the
            //    gloss, so the hands sign "БАРУ" while the lips say "барады".
            //    Both are positional; the avatar ignores tokens if the count does
            //    not match the sequence, which the server checks and reports.
            const languageId = (renderPlan && renderPlan.languageId) || config.languageId || undefined;
            //
            //    pauses[i] — тишина записи ПОСЛЕ жеста i, в секундах. Заменяет
            //    обычный зазор и НЕ делится на rate: это длительность речи, а
            //    не анимации. Без неё всё после первой паузы уезжает вперёд
            //    относительно оригинала, ради синхронизации с которым и
            //    зовут этот рендер.
            const speeds = Array.isArray(config.speeds) ? config.speeds : [];
            const tokens = Array.isArray(config.tokens) ? config.tokens : [];
            const pauses = Array.isArray(config.pauses) ? config.pauses : [];

            // Тишина ДО первого жеста. Пауза в записи бывает и до первого
            // предложения — лектор молчит, пока включается проектор, — и без
            // неё видео начинается с жеста, а речь в оригинале через четыре
            // секунды: файл смещён с первого кадра, и ручной подгонкой в
            // монтаже это чинить бессмысленно, когда число известно точно.
            //
            // Ждём по ВИРТУАЛЬНОМУ времени, тем же механизмом, что хвост:
            // кадры всё это время пишутся, и аватар в них стоит в позе покоя —
            // ровно то, что происходит в записи, пока никто не говорит.
            const leadMs = Number.isFinite(Number(config.leadSeconds))
                ? Math.max(0, Number(config.leadSeconds) * 1000)
                : 0;
            const tailMsForEstimate = Number.isFinite(Number(config.tailSeconds))
                ? Math.max(0, Number(config.tailSeconds) * 1000)
                : 2000;
            expectedSeconds = expectedRecordingSeconds(response, config, leadMs, tailMsForEstimate);
            console.log(`[Headless] Ожидаемая длительность записи: ${expectedSeconds.toFixed(1)} с`);
            if (leadMs > 0) {
                await new Promise((resolve) => {
                    pendingTimeouts.push({
                        id: ++rafIdx,
                        fireAt: virtualTime + leadMs,
                        cb: resolve,
                    });
                });
            }

            if (response) {
                wrapMixer();
                {
                    const listeners = wrappedMixer && wrappedMixer._listeners && wrappedMixer._listeners.finished;
                    baseFinishedListeners = listeners ? listeners.length : 0;
                }
                inPlayback = true;
                const playbackStartedAt = virtualTime;
                try {
                    await widget.playTranslateResponse(response, preloadedUrls, languageId, speeds, tokens, { pauses });
                } finally {
                    inPlayback = false;
                }
                // Точная длина последовательности, без округления до кадра:
                // по ней сверяют модель времени s2a (длина файла кратна 33 мс).
                console.log(`[Headless] Последовательность: ${((virtualTime - playbackStartedAt) / 1000).toFixed(4)} с`);
                if (busyHolds > 0) console.log(`[Headless] Часы придержаны на асинхронной работе виджета: ${busyHolds} раз`);
            } else {
                console.warn('[Headless] Nothing to play from the API — speaking the raw text.');
                await widget.processTextSelection(text);
            }

            // 6. Stop recording
            // Дальше идёт только хвост записи, и отчёты о кадрах больше не
            // нужны: цикл ещё крутится, и его «50..75%» перебивали бы уже
            // объявленные 80 — на экране это выглядело как откат процента.
            recordingReported = true;
            reportProgress(80, 'Финальные вычисления нейросети...');

            // Хвост записи после последнего жеста: руки опускаются за
            // REST_POSE_FADE_DURATION (0.5 с), остальное — запас. Раньше здесь
            // стояли зашитые 2000 мс, и на нарезке лекции кусками каждый кусок
            // забирал их целиком независимо от того, сколько тишины в записи
            // после него на самом деле. Значение по умолчанию прежнее, так что
            // клиенты без tail_seconds получают тот же файл.
            //
            // Кадров в файле — ceil((lead + последовательность + хвост) / кадр):
            // кадр k показывает момент k·кадр, и пишутся все кадры раньше конца
            // хвоста. На этом правиле s2a ставит стыки склейки на сетку кадров
            // (`alignToFrames` в frontend/lib/video-chunks.ts) — менять вместе.
            const tailMs =Number.isFinite(Number(config.tailSeconds))
                ? Math.max(0, Number(config.tailSeconds) * 1000)
                : 2000;
            pendingTimeouts.push({
                id: ++rafIdx,
                fireAt: virtualTime + tailMs,
                cb: () => { isEncoding = false; },
            });

            await encodingPromise;

            await videoEncoder.flush();
            videoEncoder.close();
            muxer.finalize();
        } finally {
            // Stop the encoding loop in case of error
            isEncoding = false;
            pendingTimeouts.length = 0;
            // Always restore native APIs
            if (originalPostToParent) widget.postToParent = originalPostToParent;
            window.setTimeout = originalSetTimeout;
            window.clearTimeout = originalClearTimeout;
            if (wrappedMixer && originalMixerUpdate) wrappedMixer.update = originalMixerUpdate;
            window.requestAnimationFrame = originalRAF;
            window.fetch = originalFetch;
            Date.now = originalDateNow;
            performance.now = originalPerfNow;
            if (widget.clock && originalClockDelta) widget.clock.getDelta = originalClockDelta;
            try { if (videoEncoder.state !== 'closed') videoEncoder.close(); } catch (e) { /* already closed */ }
            try { muxer.finalize(); } catch (e) { /* already finalized */ }
        }

        if (totalHeldMs > 0) {
            console.log(`[Headless] Paused ${totalHeldMs}ms of recording while waiting on the network`);
        }

        // Запись принимаем, только если кадров в ней РОВНО столько же, сколько
        // в видео: кадр k движения обязан быть кадром k видео, и «почти
        // совпало» хуже, чем отсутствие файла.
        if (motion) {
            if (motion.frames === frameCount) {
                finishedMotion = motion;
            } else {
                console.warn(`[Headless] Движение: кадров ${motion.frames}, а в видео ${frameCount} — движение отброшено`);
            }
            motion = null;
        }

        const buffer = muxer.target.buffer;
        const blob = new Blob([buffer], { type: useMp4 ? 'video/mp4' : 'video/webm' });

        /**
         * Найти подозрительные кадры по размеру.
         *
         * Опорное значение — МЕДИАНА, а не среднее: один гигантский кадр
         * утащил бы среднее за собой и спрятал сам себя. Подозрение — пара
         * соседних кадров, каждый больше медианы в `factor` раз; одиночный
         * всплеск это обычная смена жеста, а вот «скакнуло и тут же скакнуло
         * обратно» объясняется только тем, что картинка на кадр изменилась и
         * вернулась.
         */
        const findFrameSpikes = (sizes, factor) => {
            if (sizes.length < 10) return [];
            const sorted = sizes.map((x) => x.bytes).sort((a, b) => a - b);
            const median = sorted[Math.floor(sorted.length / 2)] || 1;
            const limit = median * factor;
            const spikes = [];
            for (let i = 1; i < sizes.length; i++) {
                if (sizes[i - 1].bytes > limit && sizes[i].bytes > limit) {
                    // Один провал даёт одну пару; подряд идущие пары — это
                    // всё ещё он, а не несколько разных.
                    const previous = spikes[spikes.length - 1];
                    if (previous && sizes[i - 1].second - previous.second < 0.2) continue;
                    spikes.push({
                        second: sizes[i - 1].second,
                        ratio: sizes[i - 1].bytes / median,
                    });
                }
            }
            return spikes;
        };

        const recordingFinished = new Promise((resolve) => {
            const reader = new FileReader();
            reader.onloadend = () => resolve(reader.result);
            reader.readAsDataURL(blob);
        });

        console.log(`[Headless] Deterministic recording finished. Total frames: ${frameCount}`);
        {
            const spread = [...callCounts.entries()].sort((a, b) => a[0] - b[0])
                .map(([calls, times]) => `${calls}×${times}`).join(', ');
            console.log(
                `[Headless] Отрисовок за кадр: ${spread || 'нет данных'}; обычно ${expectedCalls}. ` +
                `Коротких кадров ${shortFrames} (${frameCount ? (shortFrames * 100 / frameCount).toFixed(3) : '0'}%), ` +
                `переснимок помог ${recoveredFrames}, не помог ${stubbornFrames}` +
                (framesWithoutRender ? `, витков без отрисовки ${framesWithoutRender}` : '') +
                (guardOff ? ' — сторож был выключен по ходу записи' : '')
            );
            const noise = thumbNoiseCount ? thumbNoiseSum / thumbNoiseCount : 0;
            // Во сколько раз кадр должен обогнать медиану, чтобы считаться
            // выбросом. Восемь — чтобы обычная смена жеста (она даёт двойной
            // и тройной размер) не попадала, а пропажа большого меша попадала
            // наверняка.
            const SPIKE_FACTOR = 8;
            const spikes = findFrameSpikes(chunkSizes, SPIKE_FACTOR);
            if (spikes.length === 0) {
                console.log(`[Headless] Подозрительных кадров нет (проверено ${chunkSizes.length} по размеру)`);
            } else {
                console.warn(
                    `[Headless] ПОДОЗРИТЕЛЬНЫЕ КАДРЫ (${spikes.length}): ` +
                    spikes.slice(0, 20).map((x) => `${x.second.toFixed(2)} с (×${x.ratio.toFixed(1)})`).join(', ') +
                    (spikes.length > 20 ? ' …' : '') +
                    ' — смотреть эти секунды в готовом файле'
                );
            }
            if (!frameAudit) console.log('[Headless] Снимок против холста: не проверялось (FRAME_AUDIT выключен)');
            else console.log(
                `[Headless] Снимок против холста: не совпало ${tornSuspects} из ${thumbNoiseCount}` +
                ` (${thumbNoiseCount ? (tornSuspects * 100 / thumbNoiseCount).toFixed(3) : '0'}%), ` +
                `пересняли ${tornConfirmed}, худшее расхождение ${tornWorstDiff.toFixed(1)}, фоновое ${noise.toFixed(2)}` +
                (pixelGuardOff ? ' — пиксельный сторож был выключен' : '')
            );
        }
        reportProgress(90, 'Упаковываем нейро-магию в контейнер...');

        if (frameCount === 0) {
            throw new Error('Render produced no frames');
        }

        return await recordingFinished;
    }

    window.startHeadlessRender = async (config) => {
        try {
            return await renderToVideo(config);
        } catch (error) {
            console.error('[Headless] Render function error:', error);
            throw error;
        }
    };

    /**
     * Забрать записанное движение (одноразово): сервер зовёт после
     * startHeadlessRender. null — движение не просили или оно сломалось.
     * Буферы после выдачи отпускаем: это мегабайты, а страница живёт ещё
     * до закрытия браузера.
     */
    window.takeHeadlessMotion = () => {
        const recorded = finishedMotion;
        finishedMotion = null;
        if (!recorded) return null;
        try {
            return recorded.payload();
        } catch (e) {
            console.warn('[Headless] Движение: упаковать не вышло:', e && e.message);
            return null;
        }
    };

    window.headlessRendererReady = true;
    console.log('[Headless] Renderer injected and ready');
})();
