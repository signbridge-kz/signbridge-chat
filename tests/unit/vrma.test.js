import { describe, expect, it } from 'vitest';

import { buildVrma, motionFromPayload } from '../../src/server/vrma.js';

// ---------------------------------------------------------------------------
// Помощники
// ---------------------------------------------------------------------------

const REST = {
    hips: [0, 1, 0],
    spine: [0, 0.1, 0.02],
    leftUpperArm: [0.2, 0.15, -0.03],
    leftLowerArm: [0.3, 0, 0.01],
    rightUpperArm: [-0.2, 0.15, 0.04],
};
const PARENT = {
    hips: null,
    spine: 'hips',
    leftUpperArm: 'spine',
    leftLowerArm: 'leftUpperArm',
    rightUpperArm: 'spine',
};

const IDENTITY = [0, 0, 0, 1];

/**
 * Движение из функций: `rot(k, boneName)` → xyzw, `hips(k)` → xyz, `weight(k, name)` → число.
 * По умолчанию всё неподвижно (поворот единичный, hips на месте, веса нули).
 */
function makeMotion({
    frames = 6,
    fps = 30,
    metaVersion = '1',
    boneNames = Object.keys(REST),
    expressions = [],
    rot = () => IDENTITY,
    hips = () => REST.hips,
    weight = () => 0,
} = {}) {
    const bones = boneNames.map((name) => ({ name, parent: PARENT[name], rest: REST[name] }));
    const B = bones.length;
    const E = expressions.length;
    const rotations = new Float32Array(frames * B * 4);
    const hipsArray = new Float32Array(frames * 3);
    const weights = new Float32Array(frames * E);
    for (let k = 0; k < frames; k++) {
        bones.forEach((bone, b) => rotations.set(rot(k, bone.name), (k * B + b) * 4));
        hipsArray.set(hips(k), k * 3);
        expressions.forEach((name, e) => {
            weights[k * E + e] = weight(k, name);
        });
    }
    return {
        version: 1,
        fps,
        frameCount: frames,
        metaVersion,
        avatar: 'Test',
        bones,
        rotations,
        hips: hipsArray,
        expressions: expressions.map((name) => ({ name })),
        weights,
    };
}

/** GLB → { json, bin, header, chunks } без доверия к автору файла. */
function parseGlb(buf) {
    expect(buf.length % 4).toBe(0);
    const header = { magic: buf.readUInt32LE(0), version: buf.readUInt32LE(4), length: buf.readUInt32LE(8) };
    const chunks = [];
    let offset = 12;
    while (offset < buf.length) {
        const length = buf.readUInt32LE(offset);
        const type = buf.readUInt32LE(offset + 4);
        chunks.push({ length, type, data: buf.subarray(offset + 8, offset + 8 + length) });
        offset += 8 + length;
    }
    expect(offset).toBe(buf.length);
    const json = JSON.parse(chunks[0].data.toString('utf8'));
    return { header, chunks, json, bin: chunks[1]?.data };
}

const COMPONENTS = { SCALAR: 1, VEC3: 3, VEC4: 4 };

function readAccessor({ json, bin }, index) {
    const accessor = json.accessors[index];
    const view = json.bufferViews[accessor.bufferView];
    const length = accessor.count * COMPONENTS[accessor.type];
    const out = new Float32Array(length);
    const offset = bin.byteOffset + (view.byteOffset ?? 0) + (accessor.byteOffset ?? 0);
    new Uint8Array(out.buffer).set(new Uint8Array(bin.buffer, offset, length * 4));
    return out;
}

function nodeIndex(glb, name) {
    const index = glb.json.nodes.findIndex((node) => node.name === name);
    expect(index, `узел ${name}`).toBeGreaterThanOrEqual(0);
    return index;
}

/** Канал узла по имени и пути: { input, output, count, accessor… }. */
function channelOf(glb, nodeName, path) {
    const node = nodeIndex(glb, nodeName);
    const animation = glb.json.animations[0];
    const channel = animation.channels.find((c) => c.target.node === node && c.target.path === path);
    expect(channel, `канал ${nodeName}.${path}`).toBeDefined();
    const sampler = animation.samplers[channel.sampler];
    return {
        sampler,
        times: readAccessor(glb, sampler.input),
        values: readAccessor(glb, sampler.output),
        outputAccessor: glb.json.accessors[sampler.output],
    };
}

const build = (motion, options) => parseGlb(buildVrma(motion, options));

function closeArray(actual, expected, digits = 6) {
    expect(actual.length).toBe(expected.length);
    expected.forEach((v, i) => expect(actual[i]).toBeCloseTo(v, digits));
}

const b64 = (array) => Buffer.from(array.buffer, array.byteOffset, array.byteLength).toString('base64');

function payloadOf(motion) {
    return JSON.parse(
        JSON.stringify({
            ...motion,
            rotations: b64(motion.rotations),
            hips: b64(motion.hips),
            weights: b64(motion.weights),
        }),
    );
}

// Подвижное движение: каждая кость вращается, hips едет, выражения меняются.
const moving = (overrides = {}) =>
    makeMotion({
        frames: 8,
        rot: (k, name) => {
            const a = (k + name.length) * 0.1;
            return [Math.sin(a) * 0.3, Math.cos(a) * 0.2, 0.1, Math.cos(a)];
        },
        hips: (k) => [0.01 * k, 1 + 0.002 * k, -0.02 * k],
        ...overrides,
    });

// ---------------------------------------------------------------------------
// Контейнер GLB
// ---------------------------------------------------------------------------

describe('VRMA: контейнер GLB', () => {
    it('заголовок и чанки по спецификации glTF 2.0', () => {
        const buf = buildVrma(moving());
        expect(Buffer.isBuffer(buf)).toBe(true);
        const { header, chunks, json } = parseGlb(buf);
        expect(header.magic).toBe(0x46546c67);
        expect(header.version).toBe(2);
        expect(header.length).toBe(buf.length);
        expect(chunks).toHaveLength(2);
        expect(chunks[0].type).toBe(0x4e4f534a); // JSON
        expect(chunks[1].type).toBe(0x004e4942); // BIN\0
        expect(chunks[0].length % 4).toBe(0);
        expect(chunks[1].length % 4).toBe(0);
        expect(json.buffers).toHaveLength(1);
        expect(json.buffers[0].byteLength).toBeLessThanOrEqual(chunks[1].length);
        expect(json.buffers[0].byteLength).toBeGreaterThan(chunks[1].length - 4);
    });

    it('JSON дополняется пробелами, а не нулями, при любой длине', () => {
        // Длина JSON зависит от generator — перебираем остатки от деления на 4.
        const seen = new Set();
        for (const generator of ['', 'a', 'ab', 'abc', 'abcd', 'abcde']) {
            const buf = buildVrma(moving(), { generator });
            const { chunks, json } = parseGlb(buf);
            const text = chunks[0].data.toString('utf8');
            expect(chunks[0].length % 4).toBe(0);
            expect(text.trimEnd().endsWith('}')).toBe(true);
            expect(text.slice(text.trimEnd().length)).toMatch(/^ *$/);
            expect(json.asset.generator).toBe(generator);
            seen.add(Buffer.byteLength(text.trimEnd(), 'utf8') % 4);
        }
        expect(seen.size).toBeGreaterThan(1); // добивка действительно проверена в разных случаях
    });

    it('asset, расширение, сцена', () => {
        const { json } = build(moving());
        expect(json.asset).toEqual({ version: '2.0', generator: 'signbridge-chat' });
        expect(json.extensionsUsed).toEqual(['VRMC_vrm_animation']);
        expect(json.extensions.VRMC_vrm_animation.specVersion).toBe('1.0');
        expect(json.scene).toBe(0);
        expect(json.scenes).toHaveLength(1);
        expect(json.animations).toHaveLength(1);
        expect(json.animations[0].name).toBe('signbridge');
    });

    it('generator задаётся параметром', () => {
        expect(build(moving(), { generator: 'custom-gen' }).json.asset.generator).toBe('custom-gen');
    });
});

// ---------------------------------------------------------------------------
// Узлы и расширение
// ---------------------------------------------------------------------------

describe('VRMA: узлы и иерархия', () => {
    const glb = build(moving());
    const { json } = glb;

    it('по узлу на кость, имя = имя кости, в порядке движения', () => {
        const names = Object.keys(REST);
        expect(json.nodes.slice(0, names.length).map((n) => n.name)).toEqual(names);
        expect(json.nodes).toHaveLength(names.length);
    });

    it('rest в translation, rotation у узлов нет', () => {
        Object.entries(REST).forEach(([name, rest], i) => {
            expect(json.nodes[i].translation).toEqual(rest);
            expect(json.nodes[i]).not.toHaveProperty('rotation');
            expect(json.nodes[i]).not.toHaveProperty('scale');
        });
    });

    it('children — по parent', () => {
        const idx = (name) => nodeIndex(glb, name);
        expect(json.nodes[idx('hips')].children).toEqual([idx('spine')]);
        expect(json.nodes[idx('spine')].children).toEqual([idx('leftUpperArm'), idx('rightUpperArm')]);
        expect(json.nodes[idx('leftUpperArm')].children).toEqual([idx('leftLowerArm')]);
        expect(json.nodes[idx('leftLowerArm')].children).toBeUndefined();
        expect(json.nodes[idx('rightUpperArm')].children).toBeUndefined();
    });

    it('hips — корень сцены и ничей не ребёнок', () => {
        const hips = nodeIndex(glb, 'hips');
        expect(json.scenes[0].nodes).toEqual([hips]);
        for (const node of json.nodes) expect(node.children ?? []).not.toContain(hips);
    });

    it('humanBones указывают на узлы своих костей', () => {
        const { humanBones } = json.extensions.VRMC_vrm_animation.humanoid;
        expect(Object.keys(humanBones).sort()).toEqual(Object.keys(REST).sort());
        for (const [name, { node }] of Object.entries(humanBones)) expect(json.nodes[node].name).toBe(name);
    });

    it('нет промежуточной кости (spine) — ребёнок цепляется к родителю из списка', () => {
        const motion = makeMotion({ boneNames: ['hips', 'leftUpperArm', 'leftLowerArm'] });
        motion.bones[1].parent = 'hips'; // spine в списке нет
        const g = build(motion);
        expect(g.json.nodes[0].children).toEqual([1]);
        expect(g.json.nodes[1].children).toEqual([2]);
    });
});

describe('VRMA: аксессоры и каналы', () => {
    it('число и типы аксессоров: время + VEC4 на кость + VEC3 на hips', () => {
        const { json } = build(moving());
        const B = Object.keys(REST).length;
        // всё подвижное: одно общее время, B поворотов, один hips
        expect(json.accessors).toHaveLength(1 + B + 1);
        expect(json.accessors.filter((a) => a.type === 'SCALAR')).toHaveLength(1);
        expect(json.accessors.filter((a) => a.type === 'VEC4')).toHaveLength(B);
        expect(json.accessors.filter((a) => a.type === 'VEC3')).toHaveLength(1);
        for (const accessor of json.accessors) {
            expect(accessor.componentType).toBe(5126);
            expect(accessor.count).toBe(8);
        }
        expect(json.animations[0].channels).toHaveLength(B + 1);
        expect(json.animations[0].samplers).toHaveLength(B + 1);
        for (const sampler of json.animations[0].samplers) expect(sampler.interpolation).toBe('LINEAR');
    });

    it('время — k / fps, с min и max', () => {
        const glb = build(moving({ frames: 10, fps: 24 }));
        const timeAccessor = glb.json.accessors[0];
        expect(timeAccessor.type).toBe('SCALAR');
        const times = readAccessor(glb, 0);
        times.forEach((t, k) => expect(t).toBeCloseTo(k / 24, 6));
        expect(timeAccessor.min).toEqual([0]);
        expect(timeAccessor.max).toEqual([times[9]]); // ровно значение из файла
    });

    it('bufferView и аксессоры лежат с выравниванием на 4 внутри буфера', () => {
        const glb = build(moving({ expressions: ['aa', 'blink'], weight: (k, name) => (name === 'aa' ? k * 0.1 : k % 2) }));
        const { json } = glb;
        for (const view of json.bufferViews) {
            expect(view.buffer).toBe(0);
            expect((view.byteOffset ?? 0) % 4).toBe(0);
            expect(view.byteLength % 4).toBe(0);
            expect((view.byteOffset ?? 0) + view.byteLength).toBeLessThanOrEqual(json.buffers[0].byteLength);
        }
        for (const accessor of json.accessors) {
            expect((accessor.byteOffset ?? 0) % 4).toBe(0);
            const view = json.bufferViews[accessor.bufferView];
            expect(view.byteLength).toBe(accessor.count * COMPONENTS[accessor.type] * 4);
        }
    });

    it('каналы: rotation каждой кости и translation hips, на каждой кости ровно один', () => {
        const glb = build(moving());
        const targets = glb.json.animations[0].channels.map((c) => `${glb.json.nodes[c.target.node].name}.${c.target.path}`);
        expect(targets.sort()).toEqual(
            [...Object.keys(REST).map((n) => `${n}.rotation`), 'hips.translation'].sort(),
        );
    });
});

// ---------------------------------------------------------------------------
// Переворот VRM0
// ---------------------------------------------------------------------------

describe('VRMA: VRM0 против VRM1', () => {
    const rot = (k, name) => {
        const a = (k + 1 + name.length) * 0.15;
        const q = [0.3 * Math.sin(a), 0.4 * Math.cos(a), -0.2 * Math.sin(2 * a), 0.8];
        const len = Math.hypot(...q);
        return q.map((v) => v / len);
    };
    const hips = (k) => [0.1 * k + 0.05, 1 + 0.01 * k, -0.04 * k - 0.02];
    const g1 = build(makeMotion({ metaVersion: '1', rot, hips, frames: 7 }));
    const g0 = build(makeMotion({ metaVersion: '0', rot, hips, frames: 7 }));

    it('VRM1: значения как есть', () => {
        const q = channelOf(g1, 'leftLowerArm', 'rotation');
        const src = rot(3, 'leftLowerArm');
        closeArray(q.values.subarray(12, 16), src);
        const h = channelOf(g1, 'hips', 'translation');
        closeArray(h.values.subarray(9, 12), hips(3));
    });

    it('VRM0: у кватернионов x и z с минусом, y и w как были', () => {
        for (const name of Object.keys(REST)) {
            const a = channelOf(g1, name, 'rotation').values;
            const b = channelOf(g0, name, 'rotation').values;
            for (let k = 0; k < 7; k++) {
                expect(b[k * 4]).toBeCloseTo(-a[k * 4], 6);
                expect(b[k * 4 + 1]).toBeCloseTo(a[k * 4 + 1], 6);
                expect(b[k * 4 + 2]).toBeCloseTo(-a[k * 4 + 2], 6);
                expect(b[k * 4 + 3]).toBeCloseTo(a[k * 4 + 3], 6);
            }
        }
    });

    it('VRM0: у положения hips x и z с минусом, y как был', () => {
        const a = channelOf(g1, 'hips', 'translation').values;
        const b = channelOf(g0, 'hips', 'translation').values;
        for (let k = 0; k < 7; k++) {
            expect(b[k * 3]).toBeCloseTo(-a[k * 3], 6);
            expect(b[k * 3 + 1]).toBeCloseTo(a[k * 3 + 1], 6);
            expect(b[k * 3 + 2]).toBeCloseTo(-a[k * 3 + 2], 6);
        }
    });

    it('VRM0: rest-положения узлов — x и z с минусом', () => {
        // 0 - v, а не -v: в JSON нет «минус нуля», и в файле нулевая координата — просто 0
        const neg = (v) => 0 - v;
        g0.json.nodes.forEach((node, i) => {
            const [x, y, z] = g1.json.nodes[i].translation;
            expect(node.translation).toEqual([neg(x), y, neg(z)]);
        });
        expect(g0.json.nodes[4].translation).toEqual([0.2, 0.15, -0.04]); // rightUpperArm: [-0.2, 0.15, 0.04]
    });

    it('веса выражений при VRM0 не переворачиваются', () => {
        const motion = (metaVersion) =>
            makeMotion({ metaVersion, expressions: ['aa'], weight: (k) => k * 0.1, frames: 5 });
        const a = channelOf(build(motion('1')), 'expression_aa', 'translation').values;
        const b = channelOf(build(motion('0')), 'expression_aa', 'translation').values;
        closeArray(b, a);
    });
});

// ---------------------------------------------------------------------------
// Кватернионы
// ---------------------------------------------------------------------------

describe('VRMA: кватернионы', () => {
    it('непрерывные: при dot < 0 знак меняется, поворот тот же', () => {
        // Один и тот же плавный поворот, но на части кадров знак исходного кватерниона «прыгает».
        const smooth = (k) => {
            const a = 0.15 * k;
            return [Math.sin(a / 2) * 0.6, Math.sin(a / 2) * 0.8, 0, Math.cos(a / 2)];
        };
        const motion = makeMotion({
            frames: 12,
            rot: (k, name) => (name === 'spine' ? smooth(k).map((v) => (k % 3 === 1 ? -v : v)) : IDENTITY),
        });
        const { values } = channelOf(build(motion), 'spine', 'rotation');
        for (let k = 0; k < 12; k++) {
            const got = values.subarray(k * 4, k * 4 + 4);
            const src = smooth(k);
            const dot = got.reduce((s, v, c) => s + v * src[c], 0);
            // тот же поворот: q или -q
            closeArray(got, src.map((v) => (dot < 0 ? -v : v)));
            if (k > 0) {
                const prev = values.subarray((k - 1) * 4, k * 4);
                expect(got.reduce((s, v, c) => s + v * prev[c], 0)).toBeGreaterThan(0);
            }
        }
    });

    it('непрерывность не зависит от переворота VRM0', () => {
        const motion = makeMotion({
            metaVersion: '0',
            frames: 9,
            rot: (k, name) => {
                if (name !== 'spine') return IDENTITY;
                const len = Math.hypot(0.5 + 0.05 * k, 0.5, 0.5, 0.5);
                const q = [(0.5 + 0.05 * k) / len, 0.5 / len, 0.5 / len, 0.5 / len];
                return k % 2 ? q.map((v) => -v) : q;
            },
        });
        const { values } = channelOf(build(motion), 'spine', 'rotation');
        for (let k = 1; k < 9; k++) {
            const dot = [0, 1, 2, 3].reduce((s, c) => s + values[k * 4 + c] * values[(k - 1) * 4 + c], 0);
            expect(dot).toBeGreaterThan(0);
        }
    });

    it('нормализуются; нулевой кватернион — единичный поворот', () => {
        const motion = makeMotion({
            frames: 3,
            rot: (k, name) => {
                if (name === 'spine') return [0, 0, 0, 0];
                if (name === 'leftUpperArm') return [7 * k, 0, 0, 7]; // не единичный, направление меняется
                return IDENTITY;
            },
        });
        const glb = build(motion);
        const zero = channelOf(glb, 'spine', 'rotation').values;
        closeArray(zero, [0, 0, 0, 1, 0, 0, 0, 1]); // неподвижный: два ключа
        const scaled = channelOf(glb, 'leftUpperArm', 'rotation').values;
        for (let k = 0; k < 3; k++) {
            const len = Math.sqrt(k * k + 1);
            closeArray(scaled.subarray(k * 4, k * 4 + 4), [k / len, 0, 0, 1 / len]);
        }
    });
});

// ---------------------------------------------------------------------------
// Неподвижные каналы
// ---------------------------------------------------------------------------

describe('VRMA: сжатие неподвижных каналов', () => {
    const N = 10;
    const fps = 25;
    const lastTime = (N - 1) / fps;
    const motion = makeMotion({
        frames: N,
        fps,
        rot: (k, name) => {
            if (name === 'spine') return [Math.sin(k * 0.1), 0, 0, Math.cos(k * 0.1)]; // двигается
            if (name === 'leftUpperArm') return [0.2, 0.1, 0.3, 0.9]; // стоит
            return IDENTITY;
        },
        hips: () => [0.1, 1.2, 0.3], // стоит
    });
    const glb = build(motion);

    it('неподвижная кость — два ключа: начало и конец', () => {
        const ch = channelOf(glb, 'leftUpperArm', 'rotation');
        expect(ch.outputAccessor.count).toBe(2);
        expect(ch.times).toHaveLength(2);
        expect(ch.times[0]).toBe(0);
        expect(ch.times[1]).toBeCloseTo(lastTime, 6);
        const q = [0.2, 0.1, 0.3, 0.9];
        const len = Math.hypot(...q);
        const expected = q.map((v) => v / len);
        closeArray(ch.values, [...expected, ...expected]);
    });

    it('неподвижное положение hips — тоже два ключа', () => {
        const ch = channelOf(glb, 'hips', 'translation');
        expect(ch.outputAccessor.count).toBe(2);
        closeArray(ch.values, [0.1, 1.2, 0.3, 0.1, 1.2, 0.3]);
    });

    it('подвижная кость — по ключу на кадр', () => {
        const ch = channelOf(glb, 'spine', 'rotation');
        expect(ch.outputAccessor.count).toBe(N);
        expect(ch.times).toHaveLength(N);
    });

    it('все неподвижные каналы делят один аксессор времени, подвижные — другой', () => {
        const animation = glb.json.animations[0];
        const inputOf = (name, path) => {
            const node = nodeIndex(glb, name);
            const channel = animation.channels.find((c) => c.target.node === node && c.target.path === path);
            return animation.samplers[channel.sampler].input;
        };
        expect(inputOf('hips', 'translation')).toBe(inputOf('leftUpperArm', 'rotation'));
        expect(inputOf('hips', 'translation')).toBe(inputOf('rightUpperArm', 'rotation'));
        expect(inputOf('spine', 'rotation')).not.toBe(inputOf('hips', 'translation'));
        const staticTimes = glb.json.accessors[inputOf('hips', 'translation')];
        expect(staticTimes.count).toBe(2);
        expect(staticTimes.min).toEqual([0]);
        expect(staticTimes.max[0]).toBeCloseTo(lastTime, 6);
        // ровно два аксессора времени
        expect(glb.json.accessors.filter((a) => a.type === 'SCALAR')).toHaveLength(2);
    });

    it('если всё подвижное, аксессора неподвижного времени нет', () => {
        expect(build(moving()).json.accessors.filter((a) => a.type === 'SCALAR')).toHaveLength(1);
    });

    it('допуск: дрейф 1e-7 — неподвижно, 1e-4 — уже движение', () => {
        const drift = (eps) =>
            makeMotion({
                frames: 5,
                hips: (k) => [0.5 + (k === 4 ? eps : 0), 1, 0],
            });
        expect(channelOf(build(drift(1e-7)), 'hips', 'translation').outputAccessor.count).toBe(2);
        expect(channelOf(build(drift(1e-4)), 'hips', 'translation').outputAccessor.count).toBe(5);
    });

    it('q и -q — один поворот: после выравнивания знака канал неподвижен', () => {
        const flipped = makeMotion({
            frames: 6,
            rot: (k, name) => (name === 'spine' ? [0.6, 0, 0, 0.8].map((v) => (k % 2 ? -v : v)) : IDENTITY),
        });
        const ch = channelOf(build(flipped), 'spine', 'rotation');
        expect(ch.outputAccessor.count).toBe(2);
        closeArray(ch.values, [0.6, 0, 0, 0.8, 0.6, 0, 0, 0.8]);
    });

    it('один кадр — один ключ у каждого канала и одно время', () => {
        const glb1 = build(makeMotion({ frames: 1, expressions: ['aa'], weight: () => 0.5 }));
        for (const accessor of glb1.json.accessors) expect(accessor.count).toBe(1);
        expect(glb1.json.accessors.filter((a) => a.type === 'SCALAR')).toHaveLength(1);
        expect(glb1.json.accessors[0].min).toEqual([0]);
        expect(glb1.json.accessors[0].max).toEqual([0]);
        closeArray(channelOf(glb1, 'expression_aa', 'translation').values, [0.5, 0, 0]);
    });

    it('два кадра подвижного канала остаются двумя ключами на общем времени', () => {
        const glb2 = build(makeMotion({ frames: 2, hips: (k) => [k, 1, 0] }));
        const ch = channelOf(glb2, 'hips', 'translation');
        expect(ch.outputAccessor.count).toBe(2);
        closeArray(ch.values, [0, 1, 0, 1, 1, 0]);
    });
});

// ---------------------------------------------------------------------------
// Выражения
// ---------------------------------------------------------------------------

describe('VRMA: выражения', () => {
    const names = ['aa', 'blink', 'happy', 'lookUp', 'lookDown', 'lookLeft', 'lookRight', 'neutral', 'tiny', 'visemeX'];
    const N = 8;
    const weight = (k, name) => {
        switch (name) {
            case 'aa':
                return 0.1 * k;
            case 'blink':
                return k === 3 ? 1 : 0;
            case 'happy':
                return 0; // нулевой
            case 'lookUp':
            case 'lookDown':
            case 'lookLeft':
            case 'lookRight':
                return 0.5; // взгляд ставит lookAt
            case 'neutral':
                return 0.4; // постоянный
            case 'tiny':
                return k % 2 ? 5e-5 : -5e-5; // не выше 1e-4 по модулю
            case 'visemeX':
                return k * 0.05; // кастомное
            default:
                return 0;
        }
    };
    const glb = build(makeMotion({ frames: N, expressions: names, weight }));
    const ext = glb.json.extensions.VRMC_vrm_animation;

    it('в файл попадают только заметные не-look выражения', () => {
        const nodeNames = glb.json.nodes.map((n) => n.name).filter((n) => n.startsWith('expression_'));
        expect(nodeNames.sort()).toEqual(['expression_aa', 'expression_blink', 'expression_neutral', 'expression_visemeX']);
    });

    it('пресеты — в preset, остальное — в custom', () => {
        expect(Object.keys(ext.expressions.preset).sort()).toEqual(['aa', 'blink', 'neutral']);
        expect(Object.keys(ext.expressions.custom)).toEqual(['visemeX']);
        for (const [name, { node }] of Object.entries({ ...ext.expressions.preset, ...ext.expressions.custom })) {
            expect(glb.json.nodes[node].name).toBe(`expression_${name}`);
        }
    });

    it('узлы выражений — корни сцены, translation [0,0,0], без детей и поворота', () => {
        for (const [, { node }] of Object.entries({ ...ext.expressions.preset, ...ext.expressions.custom })) {
            expect(glb.json.scenes[0].nodes).toContain(node);
            expect(glb.json.nodes[node].translation).toEqual([0, 0, 0]);
            expect(glb.json.nodes[node]).not.toHaveProperty('children');
            expect(glb.json.nodes[node]).not.toHaveProperty('rotation');
        }
        // hips первым, дальше выражения; других корней нет
        expect(glb.json.scenes[0].nodes).toHaveLength(1 + 4);
        expect(glb.json.scenes[0].nodes[0]).toBe(0);
    });

    it('вес — в x translation, y и z нули', () => {
        const aa = channelOf(glb, 'expression_aa', 'translation');
        expect(aa.values).toHaveLength(N * 3);
        for (let k = 0; k < N; k++) closeArray(aa.values.subarray(k * 3, k * 3 + 3), [0.1 * k, 0, 0]);
        const blink = channelOf(glb, 'expression_blink', 'translation');
        expect(blink.values[3 * 3]).toBe(1);
        expect(blink.values[3 * 2]).toBe(0);
    });

    it('постоянное выражение — два ключа', () => {
        const neutral = channelOf(glb, 'expression_neutral', 'translation');
        expect(neutral.outputAccessor.count).toBe(2);
        closeArray(neutral.values, [0.4, 0, 0, 0.4, 0, 0]);
    });

    it('вес чуть выше 1e-4 уже считается заметным', () => {
        const motion = makeMotion({ frames: 4, expressions: ['ee'], weight: (k) => (k === 2 ? 2e-4 : 0) });
        const nodeNames = build(motion).json.nodes.map((n) => n.name);
        expect(nodeNames).toContain('expression_ee');
    });

    it('отрицательный вес считается по модулю', () => {
        const motion = makeMotion({ frames: 4, expressions: ['ee'], weight: (k) => (k === 2 ? -0.3 : 0) });
        expect(build(motion).json.nodes.map((n) => n.name)).toContain('expression_ee');
    });

    it('нет заметных выражений — нет и ключа expressions в расширении', () => {
        const none = build(makeMotion({ expressions: ['happy', 'lookUp'], weight: (k, name) => (name === 'lookUp' ? 1 : 0) }));
        expect(none.json.extensions.VRMC_vrm_animation).not.toHaveProperty('expressions');
        expect(none.json.nodes).toHaveLength(Object.keys(REST).length);
        expect(none.json.scenes[0].nodes).toEqual([0]);
    });

    it('только пресеты — без custom, только custom — без preset', () => {
        const onlyPreset = build(makeMotion({ expressions: ['aa'], weight: (k) => k }));
        expect(onlyPreset.json.extensions.VRMC_vrm_animation.expressions).toEqual({ preset: { aa: { node: 5 } } });
        const onlyCustom = build(makeMotion({ expressions: ['smile'], weight: (k) => k }));
        expect(onlyCustom.json.extensions.VRMC_vrm_animation.expressions).toEqual({ custom: { smile: { node: 5 } } });
    });

    it('все пресеты VRM 1.0 узнаются', () => {
        const presets = ['happy', 'angry', 'sad', 'relaxed', 'surprised', 'aa', 'ih', 'ou', 'ee', 'oh', 'blink', 'blinkLeft', 'blinkRight', 'neutral'];
        const g = build(makeMotion({ expressions: presets, weight: (k) => k }));
        const expr = g.json.extensions.VRMC_vrm_animation.expressions;
        expect(Object.keys(expr.preset).sort()).toEqual([...presets].sort());
        expect(expr).not.toHaveProperty('custom');
    });
});

// ---------------------------------------------------------------------------
// Вход buildVrma
// ---------------------------------------------------------------------------

describe('buildVrma: проверка входа', () => {
    it('не принимает неполное движение', () => {
        expect(() => buildVrma(null)).toThrow(/ожидался объект/);
        expect(() => buildVrma({ ...moving(), version: 2 })).toThrow(/версия/);
        expect(() => buildVrma({ ...moving(), fps: 0 })).toThrow(/fps/);
        expect(() => buildVrma({ ...moving(), frameCount: 0 })).toThrow(/frameCount/);
        expect(() => buildVrma({ ...moving(), metaVersion: 'x' })).toThrow(/metaVersion/);
        expect(() => buildVrma({ ...moving(), bones: [] })).toThrow(/bones/);
    });

    it('размеры массивов обязаны сходиться', () => {
        const m = moving();
        expect(() => buildVrma({ ...m, rotations: m.rotations.subarray(4) })).toThrow(/rotations/);
        expect(() => buildVrma({ ...m, hips: new Float32Array(3) })).toThrow(/hips/);
        expect(() => buildVrma({ ...m, rotations: Array.from(m.rotations) })).toThrow(/Float32Array/);
        const withExpr = moving({ expressions: ['aa'] });
        expect(() => buildVrma({ ...withExpr, weights: new Float32Array(2) })).toThrow(/weights/);
    });

    it('NaN и бесконечности отвергаются, а не попадают в файл', () => {
        const m = moving();
        m.rotations[5] = NaN;
        expect(() => buildVrma(m)).toThrow(/rotations.*кадре 0/);
        const h = moving();
        h.hips[7] = Infinity;
        expect(() => buildVrma(h)).toThrow(/hips.*кадре 2/);
    });

    it('кости: hips первой, родитель раньше ребёнка, имена не повторяются', () => {
        const base = moving();
        const swap = { ...base, bones: [base.bones[1], base.bones[0], ...base.bones.slice(2)] };
        expect(() => buildVrma(swap)).toThrow(/hips/);
        const orphan = { ...base, bones: base.bones.map((b, i) => (i === 2 ? { ...b, parent: 'nowhere' } : b)) };
        expect(() => buildVrma(orphan)).toThrow(/родитель/);
        const dup = { ...base, bones: base.bones.map((b, i) => (i === 3 ? { ...b, name: 'spine' } : b)) };
        expect(() => buildVrma(dup)).toThrow(/повторяется/);
        const badRest = { ...base, bones: base.bones.map((b, i) => (i === 1 ? { ...b, rest: [0, 1] } : b)) };
        expect(() => buildVrma(badRest)).toThrow(/rest/);
    });

    it('выражения: уникальные имена', () => {
        const m = moving({ expressions: ['aa', 'ih'] });
        m.expressions = [{ name: 'aa' }, { name: 'aa' }];
        expect(() => buildVrma(m)).toThrow(/повторяется/);
    });

    it('сборка детерминирована', () => {
        expect(Buffer.compare(buildVrma(moving()), buildVrma(moving()))).toBe(0);
    });
});

// ---------------------------------------------------------------------------
// Payload страницы
// ---------------------------------------------------------------------------

describe('motionFromPayload', () => {
    const source = moving({ metaVersion: '0', expressions: ['aa', 'visemeX'], weight: (k, n) => (n === 'aa' ? k * 0.1 : 0.2) });

    it('декодирует base64 в Float32Array и оставляет остальные поля', () => {
        const motion = motionFromPayload(payloadOf(source));
        expect(motion.version).toBe(1);
        expect(motion.fps).toBe(30);
        expect(motion.frameCount).toBe(8);
        expect(motion.metaVersion).toBe('0');
        expect(motion.avatar).toBe('Test');
        expect(motion.bones).toEqual(source.bones);
        expect(motion.expressions).toEqual(source.expressions);
        for (const field of ['rotations', 'hips', 'weights']) {
            expect(motion[field]).toBeInstanceOf(Float32Array);
            expect(Array.from(motion[field])).toEqual(Array.from(source[field]));
        }
    });

    it('файл из payload такой же, как из исходного движения', () => {
        expect(Buffer.compare(buildVrma(motionFromPayload(payloadOf(source))), buildVrma(source))).toBe(0);
    });

    it('avatar: null и отсутствие — null', () => {
        expect(motionFromPayload({ ...payloadOf(source), avatar: null }).avatar).toBeNull();
        const p = payloadOf(source);
        delete p.avatar;
        expect(motionFromPayload(p).avatar).toBeNull();
    });

    it('без выражений weights — пустая строка', () => {
        const m = motionFromPayload(payloadOf(moving()));
        expect(m.weights).toHaveLength(0);
        expect(m.expressions).toEqual([]);
    });

    it('неверный размер массива — понятная ошибка с числами', () => {
        const p = payloadOf(source);
        p.rotations = b64(new Float32Array(10));
        expect(() => motionFromPayload(p)).toThrow(/rotations — 40 байт, ожидалось \d+ байт/);
        const q = payloadOf(source);
        q.hips = b64(source.hips.subarray(3));
        expect(() => motionFromPayload(q)).toThrow(/hips/);
        const r = payloadOf(source);
        r.weights = '';
        expect(() => motionFromPayload(r)).toThrow(/weights — 0 байт/);
    });

    it('не строка вместо base64 — ошибка', () => {
        const p = payloadOf(source);
        p.rotations = Array.from(source.rotations);
        expect(() => motionFromPayload(p)).toThrow(/rotations должен быть строкой base64/);
        const q = payloadOf(source);
        delete q.hips;
        expect(() => motionFromPayload(q)).toThrow(/hips должен быть строкой base64/);
    });

    it('неверные поля шапки', () => {
        const base = payloadOf(source);
        expect(() => motionFromPayload(null)).toThrow(/ожидался объект/);
        expect(() => motionFromPayload('x')).toThrow(/ожидался объект/);
        expect(() => motionFromPayload({ ...base, version: 2 })).toThrow(/версия/);
        expect(() => motionFromPayload({ ...base, fps: -1 })).toThrow(/fps/);
        expect(() => motionFromPayload({ ...base, fps: '30' })).toThrow(/fps/);
        expect(() => motionFromPayload({ ...base, frameCount: 1.5 })).toThrow(/frameCount/);
        expect(() => motionFromPayload({ ...base, metaVersion: 0 })).toThrow(/metaVersion/);
        expect(() => motionFromPayload({ ...base, bones: undefined })).toThrow(/bones/);
        expect(() => motionFromPayload({ ...base, expressions: undefined })).toThrow(/expressions/);
        expect(() => motionFromPayload({ ...base, avatar: 5 })).toThrow(/avatar/);
    });

    it('число кадров и костей определяет ожидаемый размер', () => {
        const p = payloadOf(source);
        p.frameCount = 9;
        expect(() => motionFromPayload(p)).toThrow(/rotations/);
        const q = payloadOf(source);
        q.bones = q.bones.slice(0, 3);
        expect(() => motionFromPayload(q)).toThrow(/rotations/);
    });

    it('NaN в данных страницы отвергается с номером кадра', () => {
        const m = moving();
        m.rotations[(4 * 5 + 1) * 4] = NaN; // кадр 4, кость 1
        expect(() => motionFromPayload(payloadOf(m))).toThrow(/rotations.*кадре 4/);
    });
});

// ---------------------------------------------------------------------------
// Производительность
// ---------------------------------------------------------------------------

describe('VRMA: большой ряд', () => {
    it('5 минут при 30 fps, 55 костей, 20 выражений — быстрее секунды', () => {
        const N = 9000;
        const fps = 30;
        const B = 55;
        const E = 20;
        const bones = [{ name: 'hips', parent: null, rest: [0, 1, 0] }];
        for (let i = 1; i < B; i++) {
            const parent = i === 1 ? 'hips' : i < 10 ? `bone${i - 1}` : 'bone5';
            bones.push({ name: `bone${i}`, parent, rest: [0.01 * i, 0.02, 0] });
        }
        const rotations = new Float32Array(N * B * 4);
        for (let k = 0; k < N; k++) {
            const t = k / fps;
            for (let b = 0; b < B; b++) {
                const a = t * (0.3 + b * 0.02);
                const i = (k * B + b) * 4;
                // подвижные кости чередуются с неподвижными
                if (b % 4 === 3) {
                    rotations.set([0, 0, 0, 1], i);
                } else {
                    const q = [Math.sin(a) * 0.4, Math.cos(a) * 0.3, 0.2, 0.7];
                    const len = Math.hypot(...q);
                    rotations.set(q.map((v) => v / len), i);
                }
            }
        }
        const hips = new Float32Array(N * 3);
        for (let k = 0; k < N; k++) hips.set([Math.sin(k / 50) * 0.1, 1, 0], k * 3);
        const expressions = Array.from({ length: E }, (_, e) => ({ name: e < 5 ? ['aa', 'ih', 'ou', 'ee', 'oh'][e] : `viseme${e}` }));
        const weights = new Float32Array(N * E);
        for (let k = 0; k < N; k++) for (let e = 0; e < E; e++) weights[k * E + e] = e === 7 ? 0 : Math.abs(Math.sin(k * 0.01 * (e + 1)));

        const motion = { version: 1, fps, frameCount: N, metaVersion: '1', avatar: null, bones, rotations, hips, expressions, weights };
        const started = performance.now();
        const buf = buildVrma(motion);
        const took = performance.now() - started;

        const glb = parseGlb(buf);
        expect(glb.json.animations[0].channels.length).toBe(B + 1 + (E - 1)); // нулевое выражение отброшено
        expect(glb.header.length).toBe(buf.length);
        expect(took).toBeLessThan(1000);
    });
});
