import test from 'node:test';
import assert from 'node:assert/strict';
import { comparePluginSizes, refreshPluginResources, createPluginStorageOwnershipMatcher } from '../src/core/plugin-scan.js';

test('ambiguous keys do not count for either plugin and core settings are protected', () => {
    const a = plugin('a-bcd'), b = plugin('abcd'), c = plugin('xyz');
    const {matchLsOwner, matchSettingOwner} = createPluginStorageOwnershipMatcher([a,b,c,plugin('tts')]);
    assert.equal(matchLsOwner('abcd.name'), null);
    assert.equal(matchSettingOwner('abcd'), null);
    assert.equal(matchSettingOwner('tts'), null);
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

test('load totals exclude source scans, other origins, failed requests, duplicate paths, and include already loaded resources', () => {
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
    assert.equal(b.footprint.resourceBytes, 300);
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
