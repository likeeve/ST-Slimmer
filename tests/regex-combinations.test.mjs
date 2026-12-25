import test from 'node:test';
import assert from 'node:assert/strict';
import { analyzeCombinations, scopeEntries, historyCleaner, withFloorLimit, FLOOR_CHOICES, repairFlags } from '../src/core/regex-combinations.js';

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
