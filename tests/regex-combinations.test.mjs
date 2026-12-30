import test from 'node:test';
import assert from 'node:assert/strict';
import { analyzeRegexScriptRisk } from '../src/core/css-merge.js';
import { analyzeCombinations, buildRegexRiskFindingKey, scopeEntries, historyCleaner, withFloorLimit, FLOOR_CHOICES, repairFlags } from '../src/core/regex-combinations.js';

test('flag repair only suggests a compilable literal without macros', () => {
    assert.equal(repairFlags({ findRegex: '/abc/gig' }), '/abc/gi');
    assert.equal(repairFlags({ findRegex: '/(/gg' }), null);
    assert.equal(repairFlags({ findRegex: '/abc/gg', substituteRegex: 1 }), null);
    assert.equal(repairFlags({ findRegex: '/abc/gi' }), null);
});

const skin = {
    id: 'skin', markdownOnly: true, placement: [2], findRegex: '/<status>([\\s\\S]*?)<\\/status>/g',
    replaceString: '<div>$1</div>', minDepth: 0, maxDepth: null,
};
const remove = { ...skin, id: 'clean', replaceString: '', findRegex: '/<status>[\\s\\S]*?<\\/status>/gi', minDepth: 3 };
const limited = { ...skin, maxDepth: 4 };
const scan = (scripts, opts) => analyzeCombinations(scopeEntries([{ type: 0, allowed: true, scripts }]), opts);
const manual = { manual: true };

test('bounded display + backend-only deletion need no third script', () => {
    assert.deepEqual(scan([limited, { ...remove, markdownOnly: false, promptOnly: true, minDepth: 1 }], manual), []);
    assert.deepEqual(scan([limited], manual), []);
});
test('empty replacements, plaintext, max 0, disabled, world info and prompt only', () => {
    for (const override of [{ replaceString: '' }, { replaceString: '$1' }, { maxDepth: 0 },
        { disabled: true }, { placement: [5] }, { markdownOnly: false, promptOnly: true }]) {
        assert.deepEqual(scan([{ ...skin, ...override }], manual), []);
    }
    for (const maxDepth of [null, undefined, -1]) assert.equal(scan([{ ...skin, maxDepth }])[0].kind, 'depth');
});
test('ordering, placement and independent display and send chains', () => {
    assert.deepEqual(scan([remove, skin]), []);
    assert.equal(scan([skin, remove])[0].kind, 'depth');
    assert.equal(scan([{ ...remove, markdownOnly: false, promptOnly: true }, skin])[0].kind, 'depth');
    assert.equal(scan([{ ...remove, placement: [1] }, skin])[0].kind, 'depth');
    assert.equal(scan([{ ...remove, disabled: true }, skin])[0].candidates.length, 1);
    assert.equal(scan([{ ...remove, disabled: true, promptOnly: true }, skin])[0].candidates.length, 0);
});
test('unapproved groups cannot contribute or be offered for enabling', () => {
    const entries = scopeEntries([{ allowed: false, scripts: [skin, remove] }, { allowed: true, scripts: [skin] }]);
    assert.equal(analyzeCombinations(entries, manual).length, 1);
    assert.deepEqual(analyzeCombinations(entries)[0].candidates, []);
});
test('duplicate display only on demand and only at overlapping depths', () => {
    assert.deepEqual(scan([limited, limited]), []);
    assert.equal(scan([limited, limited], manual)[0].kind, 'duplicate');
    assert.deepEqual(scan([limited, { ...skin, minDepth: 5, maxDepth: 6 }], manual), []);
    assert.deepEqual(scan([limited, { ...limited, disabled: true }], manual), []);
});
test('ignore is local to the issue and includes disabled partners', () => {
    const ignored = [scan([skin])[0].key];
    assert.equal(scan([limited, skin], { ignored })[0].ignored, true);
    assert.equal(scan([{ ...skin, replaceString: '<pre>$1</pre>' }], { ignored })[0].ignored, false);
    assert.equal(scan([{ ...remove, disabled: true }, skin], { ignored })[0].ignored, false);
});
test('floor choices map to depth without changing prompt scope', () => {
    assert.deepEqual(FLOOR_CHOICES.map(n => withFloorLimit(skin, n).maxDepth), [0, 2, 4, 6, 8]);
    for (const n of [-1, 0, 2, 11]) assert.equal(withFloorLimit(skin, n), null);
    assert.equal(withFloorLimit({ ...skin, promptOnly: true }, 3), null);
    assert.equal(withFloorLimit({ ...skin, minDepth: 3 }, 3), null);
});
test('gap between explicit display partners and inverted range', () => {
    const [gap] = scan([limited, { ...remove, minDepth: 6 }], manual);
    assert.equal(gap.start, 5);
    assert.equal(scan([{ ...limited, minDepth: 5 }])[0].kind, 'range');
});
test('generator limited to whole, simple blocks', () => {
    const c = historyCleaner(limited);
    assert.equal(c.minDepth, 5);
    assert.equal(c.promptOnly, false);
    assert.equal(c.replaceString, '');
    assert.equal(c.findRegex, skin.findRegex);
    for (const findRegex of ['/^([\\s\\S]*)$/g', '/<status>(.*)<\\/status>/gs', '/<status>[\\s\\S]*?<\\/status>/', '/<status>[\\s\\S]*?<\\/status>.+/g']) {
        assert.equal(historyCleaner({ ...limited, findRegex }), null);
    }
});

test('currency yen is allowed while structural backslash-yen typos provide safe preview fixes', () => {
    // Legitimate currency expressions must not be flagged as broken
    assert.equal(analyzeRegexScriptRisk({ findRegex: '/¥\\s*\\d+/g' }, { runMicroBench: false }).level, 'ok');
    assert.equal(analyzeRegexScriptRisk({ findRegex: '/[¥￥][0-9,.]+/g' }, { runMicroBench: false }).level, 'ok');
    assert.equal(analyzeRegexScriptRisk({ findRegex: '/价格：¥100/g' }, { runMicroBench: false }).level, 'ok');

    // Structural JIS keyboard backslash typos offer compilable literal suggestions
    const tagTypo = analyzeRegexScriptRisk({ findRegex: '/<panel>([¥s¥S]*?)<¥/panel>/g' }, { runMicroBench: false });
    assert.equal(tagTypo.level, 'broken');
    assert.equal(tagTypo.suggestedFindRegex, '/<panel>([\\s\\S]*?)<\\/panel>/g');

    const syntaxTypo = analyzeRegexScriptRisk({ findRegex: '/item¥)/g' }, { runMicroBench: false });
    assert.equal(syntaxTypo.level, 'broken');
    assert.equal(syntaxTypo.suggestedFindRegex, '/item\\)/g');

    // Macro-substituted expressions or ambiguous expressions never invent replacement suggestions
    const macroTypo = analyzeRegexScriptRisk({ findRegex: '/<panel>([¥s¥S]*?)<¥/panel>/g', substituteRegex: 1 }, { runMicroBench: false });
    assert.equal(macroTypo.suggestedFindRegex, undefined);

    const grayZone = analyzeRegexScriptRisk({ findRegex: '/¥s+/g' }, { runMicroBench: false });
    assert.equal(grayZone.level, 'warn');
    assert.equal(grayZone.suggestedFindRegex, undefined);

    const redos = analyzeRegexScriptRisk({ findRegex: '/(a+)+/g' }, { runMicroBench: false });
    assert.equal(redos.level, 'warn');
    assert.equal(redos.suggestedFindRegex, undefined);
});

test('issue keys and risk keys ignore transient script.id mutations and detect shadowed cleaners', () => {
    const k1 = scan([{ ...skin, id: 'temp-uuid-1' }])[0].key;
    const k2 = scan([{ ...skin, id: 'temp-uuid-2' }])[0].key;
    assert.equal(k1, k2);

    const rk1 = buildRegexRiskFindingKey({ type: 2, id: ['openai', 'PresetA'] }, { ...skin, id: 'u1' }, 'warn');
    const rk2 = buildRegexRiskFindingKey({ type: 2, id: ['openai', 'PresetA'] }, { ...skin, id: 'u2' }, 'warn');
    const rkOtherPreset = buildRegexRiskFindingKey({ type: 2, id: ['openai', 'PresetB'] }, { ...skin, id: 'u1' }, 'warn');
    assert.equal(rk1, rk2);
    assert.notEqual(rk1, rkOtherPreset);

    // Bounded skin followed by a cleaner inside the exact same bounded range is flagged as shadowed on manual inspection
    const shadowedIssues = scan([limited, { ...remove, minDepth: 1, maxDepth: 4 }], manual);
    assert.equal(shadowedIssues.length, 1);
    assert.equal(shadowedIssues[0].kind, 'shadowed');
});
