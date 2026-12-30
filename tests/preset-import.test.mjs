import { registerHooks } from 'node:module';
import test from 'node:test';
import assert from 'node:assert/strict';
import {
    evaluatePreparedPresetSimilarity,
    extractAssetSeriesKey,
    extractSeriesDisplayName,
    normalizeSkeletonName,
    preparePresetFingerprint,
} from '../src/core/similarity.js';

class Element {
    children = [];
    style = {};
    dataset = {};
    append(...nodes) { this.children.push(...nodes); }
    appendChild(node) { this.append(node); }
    replaceChildren(...nodes) { this.children = nodes; }
}

test('preset import hands the file to the native input listener once unless cancelled', async t => {
    const preset = { prompts: [] };
    const warnings = [];
    const footer = new Element();
    const ctx = { extensionSettings: {} };
    globalThis.SillyTavern = { getContext: () => ctx };
    globalThis.toastr = { warning: m => warnings.push(m), info() {}, success() {}, error() {} };
    globalThis.HTMLSelectElement = Element;
    globalThis.document = { createElement: () => new Element(), getElementById: () => null };
    globalThis.presetModal = { body: new Element(), footer };
    t.mock.method(globalThis, 'fetch', async () => Response.json({
        openai_setting_names: ['Example'], openai_settings: [preset],
    }));
    const hooks = registerHooks({
        resolve(specifier, context, next) {
            if (specifier !== '../core/ui-modal.js' || !context.parentURL.endsWith('/preset-manager.js')) {
                return next(specifier, context);
            }
            const source = `
                export * from "${next(specifier, context).url}";
                export function openModal({ onClose }) {
                    return { ...globalThis.presetModal, close: onClose };
                }
                export function renderMergeGroupSelector(_stage, opts) {
                    globalThis.presetModal.lastCheckedSize = opts?.checkedIds?.size ?? -1;
                }
            `;
            return { url: 'data:text/javascript,' + encodeURIComponent(source), shortCircuit: true };
        },
    });
    t.after(() => {
        hooks.deregister();
        delete globalThis.SillyTavern;
        delete globalThis.toastr;
        delete globalThis.HTMLSelectElement;
        delete globalThis.document;
        delete globalThis.presetModal;
    });
    const { processPresetImport } = await import('../src/modules/preset-manager.js');
    for (const choice of ['共存导入', '取消', null]) {
        footer.replaceChildren();
        const file = new File([JSON.stringify(preset)], choice ? 'Example.json' : 'Other.json');
        const input = new EventTarget();
        input.files = [file];
        const received = [];
        input.addEventListener('input', () => received.push([input.files[0], input._stsBypass]));
        const pending = processPresetImport(input, file);
        await new Promise(resolve => setImmediate(resolve));
        if (choice) {
            const button = footer.children.at(-1)?.children.find(el => el.textContent === choice);
            assert.ok(button, choice);
            button.onclick();
        } else {
            assert.equal(footer.children.length, 0);
        }
        await pending;
        assert.deepEqual(received, choice === '取消' ? [] : [[file, true]]);
        assert.ok(!input._stsBypass);
    }

    // Invalid or foreign JSON files are blocked before reaching the native handler
    for (const badPayload of [
        '{broken json',
        JSON.stringify([{ scriptName: 'rule', findRegex: '/a/g', replaceString: '' }]),
        JSON.stringify({ entries: { 0: { key: ['k'], content: 'lore' } } }),
        JSON.stringify({ spec: 'chara_card_v2', data: { name: 'Bot', first_mes: 'Hello' } }),
        JSON.stringify({ name: 'DarkUI', custom_css: 'body { color: #fff; }' }),
        JSON.stringify({ name: 'Inst', input_sequence: '<|user|>', output_sequence: '<|assistant|>' }),
        JSON.stringify({}),
    ]) {
        const badFile = new File([badPayload], 'WrongType.json');
        const input = new EventTarget();
        input.value = 'C:\\fakepath\\WrongType.json';
        input.files = [badFile];
        const received = [];
        input.addEventListener('input', () => received.push(true));
        await processPresetImport(input, badFile);
        assert.equal(received.length, 0);
        assert.equal(input.value, '');
    }
    assert.equal(warnings.length, 7);

    // Parameter-only valid Chat Completion preset passes validation and forwards to native when unique
    const paramPreset = { temperature: 0.95, openai_max_context: 64000, openai_max_tokens: 1200 };
    const paramFile = new File([JSON.stringify(paramPreset)], 'CleanParams.json');
    const paramInput = new EventTarget();
    paramInput.files = [paramFile];
    const paramReceived = [];
    paramInput.addEventListener('input', () => paramReceived.push(paramInput._stsBypass));
    await processPresetImport(paramInput, paramFile);
    assert.deepEqual(paramReceived, [true]);

    // Name-only suspected_series match (0 content/title overlap) opens modal with 0 pre-checked deletions
    globalThis.fetch = async () => Response.json({
        openai_setting_names: ['晨曦 v1.0'],
        openai_settings: [{
            prompts: [
                { identifier: 'x1', name: '破限', content: '作者甲编写的第一套完全独立的世界运行法则与散文修辞偏好要求，字数充足。' },
            ],
        }],
    });
    footer.replaceChildren();
    globalThis.presetModal.lastCheckedSize = -1;
    const suspectedFile = new File([JSON.stringify({
        prompts: [
            { identifier: 'y1', name: '规则', content: '作者乙编写的现代轻小说吐槽喜剧节奏指令，采用截然不同的输出结构与遣词造句。' },
        ],
    })], '晨曦 v2.0.json');
    const suspectedInput = new EventTarget();
    suspectedInput.files = [suspectedFile];
    const pendingSuspected = processPresetImport(suspectedInput, suspectedFile);
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(globalThis.presetModal.lastCheckedSize, 0);
    const cancelBtn = footer.children.at(-1)?.children.find(el => el.textContent === '取消');
    assert.ok(cancelBtn);
    cancelBtn.onclick();
    await pendingSuspected;
});

test('auxiliary preset endpoints validate target schema before forwarding', async t => {
    const auxWarnings = [];
    globalThis.toastr = { warning: m => auxWarnings.push(m), info() {}, success() {}, error() {} };
    t.after(() => { delete globalThis.toastr; });
    const { parseValidPresetForApi, processAuxiliaryPresetImport } = await import('../src/modules/preset-manager.js');
    assert.ok(parseValidPresetForApi(JSON.stringify({ name: 'I', input_sequence: 'U:', output_sequence: 'A:' }), 'instruct'));
    assert.equal(parseValidPresetForApi(JSON.stringify({ prompts: [] }), 'instruct'), null);
    assert.ok(parseValidPresetForApi(JSON.stringify({ temp: 0.8, rep_pen: 1.12, top_p: 0.9 }), 'textgenerationwebui'));
    assert.equal(parseValidPresetForApi(JSON.stringify({ prompts: [] }), 'textgenerationwebui'), null);

    const badInput = new EventTarget();
    badInput.dataset = { presetManagerFile: 'context' };
    badInput.value = 'picked.json';
    const badEvents = [];
    badInput.addEventListener('change', () => badEvents.push(true));
    await processAuxiliaryPresetImport(badInput, new File([JSON.stringify({ prompts: [] })], 'wrong.json'));
    assert.equal(badEvents.length, 0);
    assert.equal(badInput.value, '');

    const okInput = new EventTarget();
    okInput.dataset = { presetManagerFile: 'context' };
    const okEvents = [];
    okInput.addEventListener('change', () => okEvents.push(okInput._stsBypass));
    await processAuxiliaryPresetImport(okInput, new File([JSON.stringify({ name: 'Ctx', story_string: '{{char}}' })], 'ctx.json'));
    assert.deepEqual(okEvents, [true]);
});

test('skeleton normalization and 3-tier similarity distinguish versions, rewrites, and counterexamples', async t => {
    // Positive normalization cases: glued v., dot-separated preset/date suffixes, repeated copy counters
    assert.equal(extractAssetSeriesKey('Aurorav.2.32'), 'aurora');
    assert.equal(extractAssetSeriesKey('Aurorav.2.33'), 'aurora');
    assert.equal(extractAssetSeriesKey('Aurora.Preset.9.13'), 'aurora');
    assert.equal(extractAssetSeriesKey('Aurora.Preset.12.30'), 'aurora');
    assert.equal(extractSeriesDisplayName('Aurorav.2.33'), 'Aurora');
    assert.equal(extractSeriesDisplayName('Aurora.Preset.12.30'), 'Aurora');
    assert.equal(normalizeSkeletonName('星河v1.15'), '星河');
    assert.equal(normalizeSkeletonName('星河v1.41 (1)(1)'), '星河');
    assert.equal(extractSeriesDisplayName('星河v1.41 (1)(1)'), '星河');

    // Counterexamples: numbered stages and ordinary words containing v must not collide
    assert.notEqual(normalizeSkeletonName('Stage 1'), normalizeSkeletonName('Stage 2'));
    assert.notEqual(normalizeSkeletonName('阶段 1'), normalizeSkeletonName('阶段 2'));
    assert.notEqual(normalizeSkeletonName('Love'), normalizeSkeletonName('Live'));
    assert.notEqual(normalizeSkeletonName('dev1'), normalizeSkeletonName('dev2'));

    // Tier 1: high content overlap -> duplicate (autoSelectCleanup: true)
    const sharedEntries = [
        { identifier: 'a1', name: '星河叙事引擎', content: '这是一段超过六十个字符的核心叙事引擎控制提示词正文，用于测试完全一致与局部修改场景下的特征识别表现。' },
        { identifier: 'a2', name: '星河镜头调度', content: '第二段独立的镜头调度规范说明文本，包含足够长度的实质性描述以便生成稳定的分段指纹哈希。' },
        { identifier: 'a3', name: '星河节奏锚点', content: '第三段独立的叙事节奏与对话留白约束文本，确保集合重合度计算达到最小公共样本要求。' },
    ];
    const fpBase = preparePresetFingerprint({ prompts: sharedEntries }, '星河v1.15');
    const fpCopy = preparePresetFingerprint({ prompts: sharedEntries }, '星河备份副本');
    const dupSim = evaluatePreparedPresetSimilarity(fpBase, fpCopy);
    assert.equal(dupSim.tier, 'duplicate');
    assert.equal(dupSim.autoSelectCleanup, true);

    // Tier 2: heavy iterative update (head/tail edited on entries, keeping middle chunk or custom entry titles) -> same_version (autoSelectCleanup: true)
    const updatedEntries = [
        { identifier: 'u1', name: '星河叙事引擎', content: '【新版重写开头】完全不同的前置引导句子，但保留了核心叙事引擎控制提示词正文，用于测试完全一致与局部修改场景，并在结尾追加新约束。' },
        { identifier: 'u2', name: '星河镜头调度', content: '全新改写的第二段全文，与旧版正文几乎不重复，模拟大版本迭代升级时的大面积文案翻新。' },
        { identifier: 'u3', name: '星河新模块', content: '大版本新增的第三条独立功能模块正文，完全没有任何旧版文本片段。' },
    ];
    const fpUpdated = preparePresetFingerprint({ prompts: updatedEntries }, '星河v1.41 (1)(1)');
    const verSim = evaluatePreparedPresetSimilarity(fpUpdated, fpBase);
    assert.equal(verSim.tier, 'same_version');
    assert.equal(verSim.autoSelectCleanup, true);

    // Tier 3 Counterexample: different authors sharing series name with 0 content/custom-title overlap -> suspected_series (autoSelectCleanup: false)
    const authorA = preparePresetFingerprint({
        prompts: [
            { identifier: 'x1', name: '破限', content: '作者甲编写的第一套完全独立的世界运行法则与散文修辞偏好要求，字数充足。' },
            { identifier: 'x2', name: '文风', content: '作者甲编写的第二套古典冷峻笔触与心理描写限制，与另一位作者毫无交集。' },
        ],
    }, '晨曦 v1.0');
    const authorB = preparePresetFingerprint({
        prompts: [
            { identifier: 'y1', name: '规则', content: '作者乙编写的现代轻小说吐槽喜剧节奏指令，采用截然不同的输出结构与遣词造句。' },
            { identifier: 'y2', name: '格式', content: '作者乙编写的回合制面板结算与数值检定规范，没有任何相同的段落或专属标题。' },
        ],
    }, '晨曦 v2.0');
    const suspectedSim = evaluatePreparedPresetSimilarity(authorA, authorB);
    assert.equal(suspectedSim.tier, 'suspected_series');
    assert.equal(suspectedSim.autoSelectCleanup, false);

    // Counterexample: generic preset names with 0 overlap must not cluster at all
    const genA = preparePresetFingerprint({ prompts: [{ identifier: 'g1', name: '文风', content: '甲作者通用配置正文内容片段一二三四五六七八九十甲乙丙丁戊己庚辛壬癸。' }] }, '通用预设 v1.0');
    const genB = preparePresetFingerprint({ prompts: [{ identifier: 'g2', name: '破限', content: '乙作者通用配置完全不同的另一段独立描述文字子丑寅卯辰巳午未申酉戌亥。' }] }, '通用预设 v2.0');
    const genSim = evaluatePreparedPresetSimilarity(genA, genB);
    assert.equal(genSim.tier, 'none');
    assert.ok(genSim.score < 0.68);
});
