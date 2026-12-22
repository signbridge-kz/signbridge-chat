/**
 * Запись позы аватара для VRMA на стороне страницы.
 *
 * `inject-renderer.js` вставляется в страницу целиком и живёт без импортов,
 * поэтому, как и остальные его куски, проверяем не копию, а сам текст файла:
 * секцию «Движение» вынимаем и гоняем на поддельном VRM, а целиком рендер —
 * на поддельном виджете и кодеке (см. нижний блок).
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const source = fs.readFileSync(path.join(__dirname, '../../src/headless/inject-renderer.js'), 'utf8');

/** Секция «Движение (VRMA)» целиком — между её собственными метками. */
function liftMotionSection() {
    const start = source.indexOf('// ── Движение (VRMA)');
    const end = source.indexOf('// ── /Движение (VRMA)');
    expect(start, 'в inject-renderer.js нет секции движения').toBeGreaterThan(-1);
    expect(end, 'у секции движения нет конца').toBeGreaterThan(start);
    const body = source.slice(start, end);
    return new Function(
        `${body}\nreturn { HUMAN_BONE_NAMES, bytesToBase64, createFrameColumn, collectMotionBones, collectMotionExpressions, createMotionRecorder, getFinished: () => finishedMotion };`
    )();
}

const motion = liftMotionSection();

// ── Поддельный VRM ────────────────────────────────────────────────────

const node = (name, parent = null) => ({
    name,
    parent,
    position: { x: 0, y: 0, z: 0 },
    quaternion: { x: 0, y: 0, z: 0, w: 1 },
});

/**
 * Иерархия three-vrm: в нормализованном риге родитель кости — ближайшая
 * присутствующая кость (нет upperChest — шея вешается на chest). Между костями
 * можно вставить служебный узел — он должен быть пропущен при подъёме.
 */
function fakeVrm({ without = [], expressions = null, metaVersion, withRest = true, helperBetweenSpineAndChest = false } = {}) {
    const root = node('Normalized_root');
    const hips = node('hips', root);
    const spine = node('spine', hips);
    const helper = helperBetweenSpineAndChest ? node('helper', spine) : null;
    const chest = node('chest', helper || spine);
    const neck = node('neck', chest);
    const head = node('head', neck);
    const leftShoulder = node('leftShoulder', chest);
    const leftUpperArm = node('leftUpperArm', leftShoulder);
    const all = { hips, spine, chest, neck, head, leftShoulder, leftUpperArm };
    for (const name of without) delete all[name];

    const values = new Map(Object.entries(expressions || {}));
    const vrm = {
        humanoid: {
            getNormalizedBoneNode: (name) => all[name] || null,
            normalizedRestPose: withRest
                ? Object.fromEntries(Object.keys(all).map((name, i) => [name, { position: [i, i + 0.5, i * 2] }]))
                : undefined,
        },
        expressionManager: expressions === null
            ? undefined
            : {
                expressions: Object.keys(expressions).map((expressionName) => ({ expressionName })),
                getValue: (name) => (values.has(name) ? values.get(name) : null),
            },
        meta: metaVersion === undefined ? undefined : { metaVersion },
    };
    return { vrm, nodes: all, values };
}

const floats = (base64) => {
    const bytes = Buffer.from(base64, 'base64');
    // Копия: у Buffer смещение в общем пуле может не делиться на 4.
    return new Float32Array(bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.length));
};

// ── Кости ─────────────────────────────────────────────────────────────

describe('кости для записи', () => {
    it('hips первым, родитель раньше ребёнка, родитель — из этого же списка', () => {
        const { vrm } = fakeVrm();
        const { bones } = motion.collectMotionBones(vrm);
        expect(bones[0]).toMatchObject({ name: 'hips', parent: null });
        const seen = new Set();
        for (const bone of bones) {
            if (bone.parent !== null) expect(seen.has(bone.parent), `${bone.name} раньше родителя ${bone.parent}`).toBe(true);
            seen.add(bone.name);
        }
        expect(Object.fromEntries(bones.map((b) => [b.name, b.parent]))).toEqual({
            hips: null,
            spine: 'hips',
            chest: 'spine',
            neck: 'chest',
            head: 'neck',
            leftShoulder: 'chest',
            leftUpperArm: 'leftShoulder',
        });
    });

    it('порядок тот же, что у списка костей three-vrm, а не порядок обхода', () => {
        const { vrm } = fakeVrm();
        const { bones } = motion.collectMotionBones(vrm);
        expect(bones.map((b) => b.name)).toEqual(['hips', 'spine', 'chest', 'neck', 'head', 'leftShoulder', 'leftUpperArm']);
    });

    it('служебный узел между костями при подъёме к родителю пропускается', () => {
        const { vrm } = fakeVrm({ helperBetweenSpineAndChest: true });
        const { bones } = motion.collectMotionBones(vrm);
        expect(bones.find((b) => b.name === 'chest').parent).toBe('spine');
        expect(bones.some((b) => b.name === 'helper')).toBe(false);
    });

    it('кости, которой нет у модели, нет и в списке; дети цепляются к предку', () => {
        // Нет chest: шея и плечо у three-vrm вешаются на spine.
        const { vrm, nodes } = fakeVrm({ without: ['chest'] });
        nodes.neck.parent = nodes.spine;
        nodes.leftShoulder.parent = nodes.spine;
        const { bones } = motion.collectMotionBones(vrm);
        expect(bones.map((b) => b.name)).not.toContain('chest');
        expect(bones.find((b) => b.name === 'neck').parent).toBe('spine');
        expect(bones.find((b) => b.name === 'leftShoulder').parent).toBe('spine');
    });

    it('узлы возвращаются в том же порядке, что и кости', () => {
        const { vrm, nodes } = fakeVrm();
        const collected = motion.collectMotionBones(vrm);
        collected.bones.forEach((bone, i) => expect(collected.nodes[i]).toBe(nodes[bone.name]));
    });

    it('положение в покое — из normalizedRestPose, без неё — положение узла', () => {
        const withRest = motion.collectMotionBones(fakeVrm().vrm).bones;
        expect(withRest[0].rest).toEqual([0, 0.5, 0]);
        expect(withRest[1].rest).toEqual([1, 1.5, 2]);

        const plain = fakeVrm({ withRest: false });
        plain.nodes.spine.position = { x: 0.1, y: 0.2, z: 0.3 };
        const bones = motion.collectMotionBones(plain.vrm).bones;
        expect(bones.find((b) => b.name === 'spine').rest).toEqual([0.1, 0.2, 0.3]);
    });

    it('без hips или без humanoid — понятная ошибка, а не молчаливый мусор', () => {
        expect(() => motion.collectMotionBones(fakeVrm({ without: ['hips'] }).vrm)).toThrow(/hips/);
        expect(() => motion.collectMotionBones({})).toThrow(/humanoid/);
    });

    it('кость без предка из списка в файл не попадает', () => {
        const { vrm, nodes } = fakeVrm();
        nodes.head.parent = null; // оторвана от рига
        const names = motion.collectMotionBones(vrm).bones.map((b) => b.name);
        expect(names).not.toContain('head');
    });
});

// ── Выражения ─────────────────────────────────────────────────────────

describe('выражения', () => {
    it('имена — expressionName в порядке менеджера, без повторов', () => {
        const { vrm } = fakeVrm({ expressions: { aa: 0, blink: 0, ih: 0 } });
        vrm.expressionManager.expressions.push({ expressionName: 'aa' });
        expect(motion.collectMotionExpressions(vrm)).toEqual(['aa', 'blink', 'ih']);
    });

    it('нет менеджера выражений — пусто', () => {
        expect(motion.collectMotionExpressions(fakeVrm().vrm)).toEqual([]);
        expect(motion.collectMotionExpressions(null)).toEqual([]);
    });
});

// ── Байты → base64 ────────────────────────────────────────────────────

describe('base64', () => {
    it('совпадает с эталоном на размерах вокруг границы куска и не кратных трём', () => {
        for (const length of [0, 1, 2, 3, 32765, 32766, 32767, 65532, 65533, 100000, 1_000_003]) {
            const bytes = new Uint8Array(length);
            for (let i = 0; i < length; i++) bytes[i] = (i * 31 + 7) & 255;
            expect(motion.bytesToBase64(bytes), `длина ${length}`).toBe(Buffer.from(bytes).toString('base64'));
        }
    });
});

// ── Растущий буфер ────────────────────────────────────────────────────

describe('буфер кадров', () => {
    it('растёт удвоением и не теряет уже записанное', () => {
        const column = motion.createFrameColumn(3, 2);
        for (let frame = 0; frame < 9; frame++) {
            const at = column.reserve();
            expect(at).toBe(frame * 3);
            column.data[at] = frame;
            column.data[at + 1] = frame * 10;
            column.data[at + 2] = frame * 100;
        }
        expect(column.frames).toBe(9);
        expect(column.bytes().length).toBe(9 * 3 * 4);
        const back = new Float32Array(column.bytes().slice().buffer);
        for (let frame = 0; frame < 9; frame++) {
            expect([...back.slice(frame * 3, frame * 3 + 3)]).toEqual([frame, frame * 10, frame * 100]);
        }
    });

    it('нулевой шаг (нет выражений) не ломает рост', () => {
        const column = motion.createFrameColumn(0, 4);
        for (let i = 0; i < 10; i++) column.reserve();
        expect(column.frames).toBe(10);
        expect(column.bytes().length).toBe(0);
    });
});

// ── Запись ────────────────────────────────────────────────────────────

describe('запись позы', () => {
    it('payload по контракту: размеры, порядок кадр за кадром, base64', () => {
        const { vrm, nodes, values } = fakeVrm({ expressions: { aa: 0, blink: 0 }, metaVersion: '1' });
        const recorder = motion.createMotionRecorder(vrm, 30, 'Aibek');
        expect(recorder.boneCount).toBe(7);

        for (let frame = 0; frame < 3; frame++) {
            nodes.hips.position.x = frame + 0.25;
            nodes.hips.position.y = frame + 0.5;
            nodes.hips.position.z = frame + 0.75;
            nodes.leftUpperArm.quaternion = { x: frame, y: frame + 0.1, z: frame + 0.2, w: frame + 0.3 };
            values.set('aa', frame / 4);
            values.set('blink', 1 - frame / 4);
            recorder.capture();
        }
        expect(recorder.frames).toBe(3);

        const payload = recorder.payload();
        expect(payload).toMatchObject({
            version: 1,
            fps: 30,
            frameCount: 3,
            metaVersion: '1',
            avatar: 'Aibek',
            expressions: [{ name: 'aa' }, { name: 'blink' }],
        });
        expect(payload.bones).toHaveLength(7);
        // Обязано пройти JSON: payload уезжает из страницы через page.evaluate.
        expect(JSON.parse(JSON.stringify(payload))).toEqual(payload);

        const rotations = floats(payload.rotations);
        const hips = floats(payload.hips);
        const weights = floats(payload.weights);
        expect(rotations).toHaveLength(3 * 7 * 4);
        expect(hips).toHaveLength(3 * 3);
        expect(weights).toHaveLength(3 * 2);

        const arm = payload.bones.findIndex((b) => b.name === 'leftUpperArm');
        for (let frame = 0; frame < 3; frame++) {
            const at = (frame * 7 + arm) * 4;
            expect([...rotations.slice(at, at + 4)]).toEqual([frame, frame + 0.1, frame + 0.2, frame + 0.3].map(Math.fround));
            expect([...hips.slice(frame * 3, frame * 3 + 3)]).toEqual([frame + 0.25, frame + 0.5, frame + 0.75]);
            expect([...weights.slice(frame * 2, frame * 2 + 2)]).toEqual([frame / 4, 1 - frame / 4]);
        }
    });

    it('кадров больше начальной ёмкости — всё на месте', () => {
        const { vrm, nodes } = fakeVrm();
        const recorder = motion.createMotionRecorder(vrm, 30, null);
        const frames = 2500;
        for (let frame = 0; frame < frames; frame++) {
            nodes.hips.position.x = frame;
            recorder.capture();
        }
        const payload = recorder.payload();
        expect(payload.frameCount).toBe(frames);
        const hips = floats(payload.hips);
        expect(hips).toHaveLength(frames * 3);
        for (const frame of [0, 1023, 1024, 1025, 2047, 2048, frames - 1]) expect(hips[frame * 3]).toBe(frame);
    });

    it('metaVersion по умолчанию «0», вес выражения без значения — 0', () => {
        const { vrm, values } = fakeVrm({ expressions: { aa: 0 } });
        values.delete('aa'); // getValue → null
        const recorder = motion.createMotionRecorder(vrm, 30, null);
        recorder.capture();
        const payload = recorder.payload();
        expect(payload.metaVersion).toBe('0');
        expect(payload.avatar).toBeNull();
        expect([...floats(payload.weights)]).toEqual([0]);
    });

    it('без выражений: weights пустая строка и ноль выражений', () => {
        const recorder = motion.createMotionRecorder(fakeVrm().vrm, 30, null);
        recorder.capture();
        const payload = recorder.payload();
        expect(payload.expressions).toEqual([]);
        expect(payload.weights).toBe('');
    });
});

// ── Точка снятия в цикле записи (по тексту файла) ─────────────────────

describe('снятие позы в цикле записи', () => {
    it('одна точка снятия, в блоке кадра, до первого await и до VideoFrame', () => {
        expect(source.match(/motion\.capture\(\)/g)).toHaveLength(1);
        const block = source.indexOf('if (isEncoding) {\n                        // Поза кадра');
        expect(block, 'снятие должно стоять в блоке `if (isEncoding)` кадра').toBeGreaterThan(-1);
        const capture = source.indexOf('motion.capture()', block);
        const videoFrame = source.indexOf('new VideoFrame(', block);
        expect(capture).toBeGreaterThan(block);
        expect(capture).toBeLessThan(videoFrame);
        // Между началом блока и снятием нет ни одного await в КОДЕ (в комментарии
        // про них говорится) — значит, виджет между своим тиком и снятием ничего
        // не успеет изменить.
        const before = source.slice(block, capture).replace(/\/\/.*$/gm, '');
        expect(before).not.toMatch(/\bawait\b/);
        // А дальше await'ы есть — ради них снимаем до них, а не после.
        expect(source.slice(capture, videoFrame)).toMatch(/\bawait\b/);
        // Кадр в видео тоже ровно один — иначе «один вызов на кадр» ничего не значит.
        expect(source.match(/new VideoFrame\(/g)).toHaveLength(1);
        expect(source.match(/frameCount\+\+/g)).toHaveLength(1);
    });

    it('без флага запись не заводится', () => {
        expect(source).toMatch(/if \(config\.motion === 'vrma'\) \{\s*try \{\s*motion = createMotionRecorder/);
    });
});

// ── Рендер целиком на поддельном виджете ──────────────────────────────

describe('рендер целиком: кадр k движения = кадр k видео', () => {
    const originals = {};
    const globals = ['VideoEncoder', 'VideoFrame', 'createImageBitmap', 'OffscreenCanvas'];

    // Страница пишет в консоль на каждом шаге — тесту это шум.
    beforeEach(() => {
        vi.spyOn(console, 'log').mockImplementation(() => {});
        // Без OffscreenCanvas пиксельный сторож жалуется — это штатный обход.
        vi.spyOn(console, 'warn').mockImplementation(() => {});
    });

    afterEach(() => {
        vi.restoreAllMocks();
        for (const name of globals) {
            if (name in originals) {
                if (originals[name] === undefined) delete globalThis[name];
                else globalThis[name] = originals[name];
            }
        }
        delete window.avatarWidget;
        delete window.WebMMuxer;
        delete window.reportProgress;
    });

    /**
     * Виджет рисует из rAF-колбэка по одному тику на кадр записи: двигает позу
     * (номер тика зашит в кватернион) и считает «отрисовки». Кодек и мультиплексор
     * — заглушки, считающие кадры, которые им отдали.
     */
    async function renderWith({ motionFlag, breakCapture = false, vrmOverride = null }) {
        for (const name of globals) originals[name] = globalThis[name];

        const encoded = [];
        globalThis.VideoFrame = class {
            constructor(_source, init) { this.timestamp = init.timestamp; }
            close() {}
        };
        globalThis.VideoEncoder = class {
            constructor() { this.state = 'configured'; this.encodeQueueSize = 0; }
            configure() {}
            encode(frame) { encoded.push(frame.timestamp); }
            async flush() {}
            close() { this.state = 'closed'; }
        };
        globalThis.createImageBitmap = async () => ({ close() {} });
        // Пиксельного сторожа без OffscreenCanvas страница тихо обходит.
        delete globalThis.OffscreenCanvas;
        window.WebMMuxer = {
            ArrayBufferTarget: class { constructor() { this.buffer = new ArrayBuffer(8); } },
            Muxer: class {
                constructor(options) { this.target = options.target; }
                addVideoChunk() {}
                finalize() {}
            },
        };

        const { vrm, nodes } = vrmOverride || fakeVrm({ expressions: { aa: 0 }, metaVersion: '0' });
        let tick = 0;
        let running = true;
        let hijackedRaf = null;
        const nativeRaf = window.requestAnimationFrame;
        // Подмену rAF страницей ловим сеттером: виджет сразу регистрирует
        // свой колбэк, как это делает настоящий при первом же тике.
        Object.defineProperty(window, 'requestAnimationFrame', {
            configurable: true,
            get: () => hijackedRaf || nativeRaf,
            set: (fn) => {
                // Страница возвращает прежний rAF в finally — это не подмена.
                if (fn === nativeRaf) { hijackedRaf = null; return; }
                hijackedRaf = fn;
                if (typeof fn === 'function') fn(animate);
            },
        });

        const widget = {
            renderer: {
                domElement: {},
                info: { render: { calls: 14, frame: 0 } },
                getContext: () => ({ finish() {} }),
                render() { widget.renderer.info.render.frame++; },
                setClearColor() {},
            },
            scene: {},
            camera: {},
            currentVrm: vrm,
            currentAvatarName: 'Aibek',
            clock: { getDelta: () => 0 },
            mixer: { update() {}, _listeners: {}, _actions: [], _nActiveActions: 0 },
            playback: { _waits: new Set([1]) },
            animationCache: new Map(),
            downloadManager: { preloadSequence: async () => new Map() },
            returnToRestPose() {},
            // Показ длится секунду ВИРТУАЛЬНОГО времени (таймер страницы).
            async playTranslateResponse() {
                await new Promise((resolve) => window.setTimeout(resolve, 1000));
            },
        };
        function animate() {
            if (!running) return;
            tick++;
            nodes.hips.quaternion = { x: tick, y: 0, z: 0, w: 1 };
            nodes.hips.position.x = tick * 2;
            if (breakCapture && tick === 5) delete nodes.hips.quaternion; // capture() упадёт
            widget.renderer.render();
            window.requestAnimationFrame(animate);
        }
        window.avatarWidget = widget;

        // Страница вставляется заново на каждый прогон — как при загрузке в браузер.
        new Function(source)();

        try {
            const result = await window.startHeadlessRender({
                glosses: 'x',
                avatar: '',
                background: 'green',
                translateResponse: { sequence: [] },
                tailSeconds: 0.2,
                motion: motionFlag,
            });
            return { result, encoded, taken: window.takeHeadlessMotion(), second: window.takeHeadlessMotion() };
        } finally {
            running = false;
            delete window.requestAnimationFrame;
            if (nativeRaf) window.requestAnimationFrame = nativeRaf;
        }
    }

    it('с флагом: кадров движения столько же, сколько ушло в кодек, и поза кадра k — это тик k', async () => {
        const { result, encoded, taken, second } = await renderWith({ motionFlag: 'vrma' });
        expect(result).toMatch(/^data:video\/webm/);
        expect(encoded.length).toBeGreaterThan(30); // секунда показа + хвост

        expect(taken).not.toBeNull();
        expect(taken.frameCount).toBe(encoded.length);
        const hips = floats(taken.hips);
        const rotations = floats(taken.rotations);
        const weights = floats(taken.weights);
        expect(hips).toHaveLength(encoded.length * 3);
        expect(weights).toHaveLength(encoded.length);
        for (let frame = 0; frame < encoded.length; frame++) {
            // Кадр 0 — первый тик виджета: часы в первом витке не двигаются.
            expect(hips[frame * 3], `кадр ${frame}`).toBe((frame + 1) * 2);
            expect(rotations[frame * taken.bones.length * 4], `кадр ${frame}`).toBe(frame + 1);
            // Метка времени кадра в видео — тот же номер.
            expect(encoded[frame]).toBeCloseTo((frame * 1_000_000) / 30, 3);
        }
        // Одноразово: буферы после выдачи отпущены.
        expect(second).toBeNull();
    });

    it('без флага: движения нет, видео то же', async () => {
        const { result, encoded, taken } = await renderWith({ motionFlag: null });
        expect(result).toMatch(/^data:video\/webm/);
        expect(encoded.length).toBeGreaterThan(30);
        expect(taken).toBeNull();
    });

    it('сбой снятия посреди записи: видео доезжает целиком, движение — null', async () => {
        const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
        try {
            const { result, encoded, taken } = await renderWith({ motionFlag: 'vrma', breakCapture: true });
            expect(result).toMatch(/^data:video\/webm/);
            expect(encoded.length).toBeGreaterThan(30);
            expect(taken).toBeNull();
            expect(warn.mock.calls.flat().join('\n')).toMatch(/Движение: снять позу не вышло/);
        } finally {
            warn.mockRestore();
        }
    });

    it('аватар без hips: запись движения не включается, видео идёт', async () => {
        const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
        try {
            // Узел для анимации нужен, но у humanoid кости hips нет.
            const broken = { vrm: fakeVrm({ without: ['hips'] }).vrm, nodes: { hips: node('hips') } };
            const { result, encoded, taken } = await renderWith({ motionFlag: 'vrma', vrmOverride: broken });
            expect(result).toMatch(/^data:video\/webm/);
            expect(encoded.length).toBeGreaterThan(30);
            expect(taken).toBeNull();
            expect(warn.mock.calls.flat().join('\n')).toMatch(/Движение не записывается/);
        } finally {
            warn.mockRestore();
        }
    });
});
