import test from 'node:test';
import assert from 'node:assert/strict';
import { analyzePluginConflicts, comparePluginSizes, refreshPluginResources, createPluginStorageOwnershipMatcher } from '../src/modules/plugin-doctor.js';

test('storage indexing preserves exact, prefix and first matching plugin priority', () => {
    const a = plugin('a-bcd'), b = plugin('abcd'), c = plugin('xyz');
    const { matchLsOwner } = createPluginStorageOwnershipMatcher([a, b, c], new Map([
        [a.rawName, { localStoragePrefixes: ['other'] }],
        [b.rawName, { localStoragePrefixes: ['abcd:'], localStorageKeys: ['Other_key'] }],
        [c.rawName, { localStorageKeys: ['abcd:exact', 'other_key'] }],
    ]));
    assert.equal(matchLsOwner('abcd:EXACT'), c);
    assert.equal(matchLsOwner('OTHER_KEY'), b);
    assert.equal(matchLsOwner('abcd:prefix'), b);
    assert.equal(matchLsOwner('abcd.name'), a);
    assert.equal(matchLsOwner('xyz-key'), c);
    assert.equal(matchLsOwner('xyzother'), null);
});

const origin = 'https://example.test';
function plugin(name, storage = 0) {
    return {
        rawName: 'third-party/' + name, displayName: name, folderSlug: name, isThirdParty: true,
        footprint: { resourceBytes: 999, sourceCodeBytes: 5000, totalDataBytes: storage },
    };
}

function entry(file, bytes, type = 'script') {
    return { name: origin + '/scripts/extensions/third-party/' + file, decodedBodySize: bytes, initiatorType: type };
}

test('load totals exclude source scans, other origins, failed requests, duplicate paths and disabled plugins', () => {
    const a = plugin('测试');
    const b = { ...plugin('beta', 600), isDisabled: true };
    const c = plugin('gamma');
    refreshPluginResources([a, b, c], [
        entry('测试/index.js', 2000, 'fetch'),
        entry('测试/index.js?v=1', 100),
        entry('测试/index.js?v=2', 100),
        entry('测试/theme.css', 60, 'link'),
        entry('测试/logo.png', 50, 'img'),
        entry('beta/index.js', 300),
        { ...entry('gamma/none.js', 40), responseStatus: 404 },
        { ...entry('gamma/file.js', 0), transferSize: 300, encodedBodySize: 200 },
        { ...entry('gamma/other.js', 400), name: 'https://other.test/scripts/extensions/third-party/gamma/other.js' },
    ], origin);
    assert.equal(a.footprint.resourceBytes, 210);
    assert.equal(a.footprint.resourceCount, 3);
    assert.equal(b.footprint.resourceBytes, null);
    assert.equal(b.footprint.totalDataBytes, 600);
    assert.equal(c.footprint.resourceBytes, null);
    refreshPluginResources([a], [], origin);
    assert.equal(a.footprint.resourceBytes, null);
});

test('loading and storage rank independently, unknown loads stay last even with large source files', () => {
    const items = [plugin('alpha', 999), plugin('beta', 300), plugin('gamma', 10)];
    refreshPluginResources(items, [entry('gamma/script.js', 500), entry('beta/style.css', 50, 'link')], origin);
    const rank = mode => [...items].sort((a, b) => comparePluginSizes(a, b, mode)).map(e => e.displayName);
    assert.deepEqual(rank('resource_desc'), ['gamma', 'beta', 'alpha']);
    assert.deepEqual(rank('data_desc'), ['alpha', 'beta', 'gamma']);
});

test('capability matches are informational while duplicate installs still need review', () => {
    const a = plugin('alpha'), b = plugin('beta');
    a.capabilities = b.capabilities = ['chat_slim'];
    b.displayName = a.displayName;
    const { findings } = analyzePluginConflicts([a, b]);
    assert.deepEqual(findings.filter(f => f.severity === 'info').map(f => f.id), ['self_capability_overlaps', 'cap_grp_chat_slim']);
    assert.equal(findings.filter(f => f.severity === 'warn').length, 1);
});

test('disabled tools stay visible for comparison without suggesting simultaneous use', () => {
    const a = plugin('alpha'), b = plugin('beta');
    a.capabilities = b.capabilities = ['worldbook_manage'];
    b.isDisabled = true;
    const { findings } = analyzePluginConflicts([a, b]);
    assert.deepEqual(findings.map(f => f.id), ['self_capability_overlaps']);
    assert.equal(findings[0].severity, 'info');
    assert.deepEqual(findings[0].plugins, [a, b]);
    assert.deepEqual(analyzePluginConflicts([b]).findings[0].plugins, [b]);
});

test('installed peer clues do not implicate disabled plugins in active groups or duplicate installs', () => {
    const a = plugin('first'), b = plugin('second'), c = plugin('third');
    a.capabilities = b.capabilities = c.capabilities = ['persona_generation'];
    b.isDisabled = true;
    const inspect = (...items) => analyzePluginConflicts(items).findings;
    const [clue] = inspect(a, b);
    assert.equal(clue.id, 'installed_cap_persona_generation');
    assert.equal(clue.severity, 'info');
    assert.match(clue.reason, /已启用 1 个，已关闭 1 个/);
    assert.deepEqual(clue.plugins, [a, b]);
    assert.deepEqual(inspect(a, b, c).map(f => f.plugins), [[a, b, c], [a, c]]);
    b.isDisabled = false;
    assert.deepEqual(inspect(a, b).map(f => f.id), ['cap_grp_persona_generation']);
    b.isSdkPlatform = true;
    assert.deepEqual(inspect(a, b), []);
});
