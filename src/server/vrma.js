/**
 * Упаковка ряда анимации в файл VRMA (VRMC_vrm_animation 1.0, GLB).
 *
 * Зачем. Видео собирается в виджете на лету: переходы, обводы рук, кроссфейды,
 * паузы, скорости и губы в хранилище жестов не лежат, склеить их из исходных
 * клипов нельзя. Поэтому поза снимается с самих кадров рендера (нормализованные
 * кости three-vrm и веса выражений), а здесь превращается в VRMA: человек
 * скачивает его, правит проблемный кусок в Blender и рендерит сам. Кадр k файла —
 * это кадр k видео.
 *
 * Два входа:
 *  - `motionFromPayload` — то, что страница отдаёт через page.evaluate (JSON,
 *    большие массивы — base64 от байтов Float32Array), → объект движения;
 *  - `buildVrma` — объект движения → Buffer с файлом.
 *
 * Объект движения (поля Float32Array кадр за кадром, порядок костей и выражений —
 * как в `bones` и `expressions`):
 *   { version: 1, fps, frameCount, metaVersion: '0' | '1', avatar,
 *     bones: [{ name, parent, rest: [x, y, z] }],   // bones[0] = hips, родитель раньше ребёнка
 *     rotations: Float32Array(N * B * 4),            // xyzw, локальные, БЕЗ переворота VRM0
 *     hips: Float32Array(N * 3),                     // локальное положение hips, БЕЗ переворота
 *     expressions: [{ name }],
 *     weights: Float32Array(N * E) }
 *
 * Что делает упаковка (при разработке сверено с эталонным загрузчиком
 * three-vrm-animation 3.4.4 прогоном «туда-обратно» вне репо — three в
 * зависимостях генератора нет; тесты ниже проверяют раскладку GLB):
 *  - узлы — по одному на кость, `rotation` у узлов не пишется: поза покоя — T-поза,
 *    как её ждёт спецификация; hips — корень сцены с единичным родителем;
 *  - VRM0: кватернионы и положение hips переворачиваются (x и z с минусом), rest-
 *    положения узлов — тоже; загрузчик для VRM0-аватара делает обратное, и файл
 *    получается в соглашении VRM 1.0;
 *  - кватернионы нормализуются и делаются непрерывными (при dot < 0 знак
 *    меняется): Blender интерполирует покомпонентно, и без этого сустав на стыке
 *    знаков крутился бы длинным путём;
 *  - неподвижные каналы пишутся двумя ключами (начало и конец), а не на каждый кадр;
 *  - выражения: узел на каждое, у которого хоть раз вес заметен; look* пропускаются —
 *    их каждый кадр выставляет lookAt, и эффект бы удвоился.
 *
 * Байты Float32Array берутся «как есть» (порядок хоста): и платформа страницы, и
 * бокс генератора — little-endian, как и требует GLB.
 */

const GENERATOR = 'signbridge-chat';

const GLB_MAGIC = 0x46546c67; // 'glTF'
const GLB_VERSION = 2;
const CHUNK_JSON = 0x4e4f534a; // 'JSON'
const CHUNK_BIN = 0x004e4942; // 'BIN\0'
const COMPONENT_FLOAT = 5126;

// Допуски «канал не двигается»: поворот и положение — покомпонентно, вес — грубее
// (глазом разницу в 1e-4 не отличить).
const POSE_EPS = 1e-6;
const WEIGHT_EPS = 1e-4;

// Пресеты выражений VRM 1.0; остальное — custom.
const PRESET_EXPRESSIONS = new Set([
    'happy',
    'angry',
    'sad',
    'relaxed',
    'surprised',
    'aa',
    'ih',
    'ou',
    'ee',
    'oh',
    'blink',
    'blinkLeft',
    'blinkRight',
    'neutral',
]);

// Взгляд каждый кадр ставит lookAt по камере — в файл эти выражения не кладём.
const LOOK_EXPRESSIONS = new Set(['lookUp', 'lookDown', 'lookLeft', 'lookRight']);

// ---------------------------------------------------------------------------
// Проверка входа
// ---------------------------------------------------------------------------

function isObject(value) {
    return value !== null && typeof value === 'object' && !Array.isArray(value);
}

/** Всё, кроме больших массивов: версия, fps, кадры, кости, выражения. */
function checkHeader(motion) {
    if (!isObject(motion)) throw new Error('движение: ожидался объект');
    if (motion.version !== 1) {
        throw new Error(`движение: неизвестная версия ${JSON.stringify(motion.version)}, поддерживается 1`);
    }
    if (typeof motion.fps !== 'number' || !Number.isFinite(motion.fps) || motion.fps <= 0) {
        throw new Error(`движение: fps должен быть положительным числом, пришло ${JSON.stringify(motion.fps)}`);
    }
    if (!Number.isInteger(motion.frameCount) || motion.frameCount < 1) {
        throw new Error(
            `движение: frameCount должен быть целым числом не меньше 1, пришло ${JSON.stringify(motion.frameCount)}`,
        );
    }
    if (motion.metaVersion !== '0' && motion.metaVersion !== '1') {
        throw new Error(`движение: metaVersion должен быть '0' или '1', пришло ${JSON.stringify(motion.metaVersion)}`);
    }
    if (motion.avatar != null && typeof motion.avatar !== 'string') {
        throw new Error('движение: avatar должен быть строкой или null');
    }

    const { bones } = motion;
    if (!Array.isArray(bones) || bones.length === 0) throw new Error('движение: bones — непустой массив');
    const seen = new Set();
    bones.forEach((bone, i) => {
        if (!isObject(bone) || typeof bone.name !== 'string' || bone.name === '') {
            throw new Error(`движение: у кости #${i} нет имени`);
        }
        if (seen.has(bone.name)) throw new Error(`движение: кость ${bone.name} повторяется`);
        if (
            !Array.isArray(bone.rest) ||
            bone.rest.length !== 3 ||
            !bone.rest.every((v) => typeof v === 'number' && Number.isFinite(v))
        ) {
            throw new Error(`движение: rest кости ${bone.name} — три конечных числа`);
        }
        if (i === 0) {
            if (bone.name !== 'hips' || bone.parent != null) {
                throw new Error('движение: первой костью должна быть hips без родителя');
            }
        } else if (typeof bone.parent !== 'string' || !seen.has(bone.parent)) {
            throw new Error(
                `движение: родитель ${JSON.stringify(bone.parent)} кости ${bone.name} не найден среди предыдущих костей`,
            );
        }
        seen.add(bone.name);
    });

    const { expressions } = motion;
    if (!Array.isArray(expressions)) throw new Error('движение: expressions — массив');
    const seenExpr = new Set();
    expressions.forEach((expr, i) => {
        if (!isObject(expr) || typeof expr.name !== 'string' || expr.name === '') {
            throw new Error(`движение: у выражения #${i} нет имени`);
        }
        if (seenExpr.has(expr.name)) throw new Error(`движение: выражение ${expr.name} повторяется`);
        seenExpr.add(expr.name);
    });
}

function checkFinite(array, field, perFrame) {
    for (let i = 0; i < array.length; i++) {
        if (!Number.isFinite(array[i])) {
            throw new Error(`движение: ${field} содержит не число в кадре ${Math.floor(i / perFrame)}`);
        }
    }
}

/** Большие массивы: тип, размер, конечность значений. */
function checkArrays(motion) {
    const N = motion.frameCount;
    const B = motion.bones.length;
    const E = motion.expressions.length;
    const sizes = [
        ['rotations', N * B * 4, B * 4],
        ['hips', N * 3, 3],
        ['weights', N * E, E],
    ];
    for (const [field, expected, perFrame] of sizes) {
        const array = motion[field];
        if (!(array instanceof Float32Array)) throw new Error(`движение: ${field} должен быть Float32Array`);
        if (array.length !== expected) {
            throw new Error(
                `движение: ${field} — ${array.length} значений, ожидалось ${expected} ` +
                    `(кадров ${N}, костей ${B}, выражений ${E})`,
            );
        }
        if (perFrame > 0) checkFinite(array, field, perFrame);
    }
}

// ---------------------------------------------------------------------------
// Страница → node
// ---------------------------------------------------------------------------

/** base64 от байтов Float32Array → Float32Array ровно `length` значений. */
function decodeFloats(value, field, length) {
    if (typeof value !== 'string') throw new Error(`движение: ${field} должен быть строкой base64`);
    const bytes = Buffer.from(value, 'base64');
    if (bytes.length !== length * 4) {
        throw new Error(`движение: ${field} — ${bytes.length} байт, ожидалось ${length * 4} байт (${length} значений float32)`);
    }
    // Свежий ArrayBuffer: у Buffer смещение в общем пуле может быть не кратно 4.
    const copy = new Uint8Array(bytes.length);
    copy.set(bytes);
    return new Float32Array(copy.buffer);
}

/**
 * Payload страницы (`window.takeHeadlessMotion()`) → объект движения.
 * Поля те же, что в объекте движения, но `rotations`, `hips` и `weights` —
 * строки base64. Кидает Error с понятным текстом, если что-то не сошлось.
 */
export function motionFromPayload(payload) {
    checkHeader(payload);
    const N = payload.frameCount;
    const B = payload.bones.length;
    const E = payload.expressions.length;
    const motion = {
        version: payload.version,
        fps: payload.fps,
        frameCount: N,
        metaVersion: payload.metaVersion,
        avatar: payload.avatar ?? null,
        bones: payload.bones,
        rotations: decodeFloats(payload.rotations, 'rotations', N * B * 4),
        hips: decodeFloats(payload.hips, 'hips', N * 3),
        expressions: payload.expressions,
        weights: decodeFloats(payload.weights, 'weights', N * E),
    };
    checkArrays(motion);
    return motion;
}

// ---------------------------------------------------------------------------
// Сборка
// ---------------------------------------------------------------------------

/**
 * Собирает VRMA (GLB) из объекта движения. Возвращает Buffer.
 *
 * Все числа живут в одном Float32Array нужного размера «с запасом» (худший
 * случай — все каналы подвижные): канал пишется целиком, потом, если он не
 * двигался, сжимается до двух ключей. Больших JS-массивов нет.
 */
export function buildVrma(motion, { generator = GENERATOR } = {}) {
    checkHeader(motion);
    checkArrays(motion);

    const { fps, bones, expressions, rotations, hips, weights } = motion;
    const N = motion.frameCount;
    const B = bones.length;
    const E = expressions.length;
    const flip = motion.metaVersion === '0';

    // Выражения, которые попадут в файл: не look*, с заметным весом хоть в одном кадре.
    const kept = [];
    for (let e = 0; e < E; e++) {
        const { name } = expressions[e];
        if (LOOK_EXPRESSIONS.has(name)) continue;
        let visible = false;
        for (let k = 0; k < N && !visible; k++) visible = Math.abs(weights[k * E + e]) > WEIGHT_EPS;
        if (visible) kept.push({ name, column: e });
    }

    // Узлы: кости в порядке движения (hips = 0), потом выражения.
    const nodes = [];
    const nodeOfBone = new Map();
    bones.forEach((bone, i) => {
        const [x, y, z] = bone.rest;
        nodes.push({ name: bone.name, translation: flip ? [-x, y, -z] : [x, y, z] });
        nodeOfBone.set(bone.name, i);
    });
    bones.forEach((bone, i) => {
        if (bone.parent == null) return;
        const parent = nodes[nodeOfBone.get(bone.parent)];
        (parent.children ??= []).push(i);
    });
    const humanBones = {};
    bones.forEach((bone, i) => {
        humanBones[bone.name] = { node: i };
    });
    const presetExpressions = {};
    const customExpressions = {};
    const sceneNodes = [0];
    for (const expr of kept) {
        expr.node = nodes.length;
        nodes.push({ name: `expression_${expr.name}`, translation: [0, 0, 0] });
        sceneNodes.push(expr.node);
        (PRESET_EXPRESSIONS.has(expr.name) ? presetExpressions : customExpressions)[expr.name] = { node: expr.node };
    }

    // Числа: время, потом каналы. Запас — по худшему случаю.
    const bin = new Float32Array(N + 2 + N * (4 * B + 3 + 3 * kept.length));
    let cursor = 0;
    const bufferViews = [];
    const accessors = [];
    const samplers = [];
    const channels = [];

    // Принимает числа, уже лежащие в bin[start .. start + count * comps), как аксессор.
    const commit = (start, count, comps, type, extra) => {
        bufferViews.push({ buffer: 0, byteOffset: start * 4, byteLength: count * comps * 4 });
        accessors.push({
            bufferView: bufferViews.length - 1,
            componentType: COMPONENT_FLOAT,
            count,
            type,
            ...extra,
        });
        return accessors.length - 1;
    };

    // Общее время кадров: k / fps. Берём значения в float32 (как они лежат в файле):
    // min/max в JSON обязаны совпадать с данными.
    for (let k = 0; k < N; k++) bin[k] = k / fps;
    cursor = N;
    const lastTime = bin[N - 1];
    const fullTimes = commit(0, N, 1, 'SCALAR', { min: [0], max: [lastTime] });

    // Общее время неподвижных каналов: начало и конец. Заводится при первом таком канале.
    let staticTimes = null;
    const getStaticTimes = () => {
        if (staticTimes === null) {
            bin[cursor] = 0;
            bin[cursor + 1] = lastTime;
            staticTimes = commit(cursor, 2, 1, 'SCALAR', { min: [0], max: [lastTime] });
            cursor += 2;
        }
        return staticTimes;
    };

    // Канал уже записан в bin[cursor ..] на N ключей. Если не двигался — сжимаем до
    // двух ключей (при N == 1 остаётся один), затем заводим аксессор и канал.
    const finishChannel = (node, path, comps, type, eps) => {
        const start = cursor;
        let still = true;
        for (let k = 1; k < N && still; k++) {
            for (let c = 0; c < comps; c++) {
                if (Math.abs(bin[start + k * comps + c] - bin[start + c]) > eps) {
                    still = false;
                    break;
                }
            }
        }
        let count = N;
        let input = fullTimes;
        if (still) {
            count = N === 1 ? 1 : 2;
            for (let c = 0; c < comps; c++) bin[start + (count - 1) * comps + c] = bin[start + c];
        }
        cursor = start + count * comps;
        if (still && N > 1) input = getStaticTimes(); // время пишется сразу за ключами
        const output = commit(start, count, comps, type);
        samplers.push({ input, output, interpolation: 'LINEAR' });
        channels.push({ sampler: samplers.length - 1, target: { node, path } });
    };

    // Повороты: нормализация → переворот VRM0 → непрерывность знака.
    for (let b = 0; b < B; b++) {
        const start = cursor;
        let px = 0;
        let py = 0;
        let pz = 0;
        let pw = 1;
        for (let k = 0; k < N; k++) {
            const i = (k * B + b) * 4;
            let x = rotations[i];
            let y = rotations[i + 1];
            let z = rotations[i + 2];
            let w = rotations[i + 3];
            const len = Math.sqrt(x * x + y * y + z * z + w * w);
            if (len > 1e-12) {
                x /= len;
                y /= len;
                z /= len;
                w /= len;
            } else {
                x = y = z = 0;
                w = 1;
            }
            if (flip) {
                x = -x;
                z = -z;
            }
            if (k > 0 && x * px + y * py + z * pz + w * pw < 0) {
                x = -x;
                y = -y;
                z = -z;
                w = -w;
            }
            const o = start + k * 4;
            bin[o] = x;
            bin[o + 1] = y;
            bin[o + 2] = z;
            bin[o + 3] = w;
            px = x;
            py = y;
            pz = z;
            pw = w;
        }
        finishChannel(b, 'rotation', 4, 'VEC4', POSE_EPS);
    }

    // Положение hips.
    {
        const start = cursor;
        for (let k = 0; k < N; k++) {
            const i = k * 3;
            const o = start + i;
            bin[o] = flip ? -hips[i] : hips[i];
            bin[o + 1] = hips[i + 1];
            bin[o + 2] = flip ? -hips[i + 2] : hips[i + 2];
        }
        finishChannel(0, 'translation', 3, 'VEC3', POSE_EPS);
    }

    // Выражения: вес в x узла, остальное нули.
    for (const expr of kept) {
        const start = cursor;
        for (let k = 0; k < N; k++) {
            const o = start + k * 3;
            bin[o] = weights[k * E + expr.column];
            bin[o + 1] = 0;
            bin[o + 2] = 0;
        }
        finishChannel(expr.node, 'translation', 3, 'VEC3', WEIGHT_EPS);
    }

    // Расширение в корне.
    const vrmAnimation = { specVersion: '1.0', humanoid: { humanBones } };
    const expressionsExt = {};
    if (Object.keys(presetExpressions).length > 0) expressionsExt.preset = presetExpressions;
    if (Object.keys(customExpressions).length > 0) expressionsExt.custom = customExpressions;
    if (Object.keys(expressionsExt).length > 0) vrmAnimation.expressions = expressionsExt;

    const binBytes = cursor * 4;
    const gltf = {
        asset: { version: '2.0', generator },
        extensionsUsed: ['VRMC_vrm_animation'],
        extensions: { VRMC_vrm_animation: vrmAnimation },
        scene: 0,
        scenes: [{ nodes: sceneNodes }],
        nodes,
        animations: [{ name: 'signbridge', samplers, channels }],
        accessors,
        bufferViews,
        buffers: [{ byteLength: binBytes }],
    };

    return packGlb(gltf, new Uint8Array(bin.buffer, 0, binBytes));
}

/** JSON + двоичные данные → GLB: заголовок, JSON (добит пробелами), BIN (добит нулями). */
function packGlb(gltf, bin) {
    const json = Buffer.from(JSON.stringify(gltf), 'utf8');
    const jsonLength = Math.ceil(json.length / 4) * 4;
    const binLength = Math.ceil(bin.length / 4) * 4;
    const total = 12 + 8 + jsonLength + 8 + binLength;

    const glb = Buffer.alloc(total); // нули — это и есть добивка BIN
    glb.writeUInt32LE(GLB_MAGIC, 0);
    glb.writeUInt32LE(GLB_VERSION, 4);
    glb.writeUInt32LE(total, 8);

    glb.writeUInt32LE(jsonLength, 12);
    glb.writeUInt32LE(CHUNK_JSON, 16);
    json.copy(glb, 20);
    glb.fill(0x20, 20 + json.length, 20 + jsonLength);

    const binHeader = 20 + jsonLength;
    glb.writeUInt32LE(binLength, binHeader);
    glb.writeUInt32LE(CHUNK_BIN, binHeader + 4);
    glb.set(bin, binHeader + 8);
    return glb;
}
