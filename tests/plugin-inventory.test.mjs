import assert from 'node:assert/strict';
import test from 'node:test';
import { installedNames, pluginCount, uninstalledRawNames } from '../src/core/plugin-inventory.js';
import { scanAllInstalledExtensions } from '../src/core/plugin-scan.js';
import { planActions } from '../src/core/plugin-groups.js';
import { cleanupTarget } from '../src/core/plugin-actions.js';
import { pluginGroups } from '../src/core/group-check.js';

test('strict scans never guess local ownership when discovery lacks installation scope', async t => {
    t.mock.method(globalThis,'fetch',async url=>Response.json(String(url).includes('/discover')
        ? [{name:'third-party/ST-Slimmer',type:'local'}, {name:'third-party/unknown'}]
        : {version:'1',hooks:{clean:'clean'}}));
    const {extensions} = await scanAllInstalledExtensions({preferFreshDiscover:true,strict:true});
    const row = extensions.find(e=>!e.isSelf);
    assert.equal(row.type,'unknown');
    assert.deepEqual(pluginGroups(extensions),[]);
    assert.equal(cleanupTarget(row,extensions,{}),undefined);
    for (const action of ['disable','uninstall','clean']) {
        assert.equal(planActions(extensions,[row.rawName],action,[],true).ready.length,0);
    }
});

test('16 entries give 14 third-party plugins, independent of settings panels, scripts and switches', () => {
    const names = Array.from({length:14}, (_,i) => 'third-party/example' + i);
    const mod = {extensionNames: [...names, 'third-party/ST-Slimmer', 'builtin']};
    assert.equal(pluginCount(mod),14);
    mod.extensionNames.push(names[0], '', 'third-party/system', 'third-party/builtin');
    mod.extensionTypes = { 'third-party/system':'system', 'third-party/builtin':'builtin' };
    assert.equal(pluginCount(mod),14);
    mod.extensionNames.splice(1,2);
    assert.equal(pluginCount(mod),12);
});

test('unknown inventory stays unknown, zero plugins and removals are reflected immediately', () => {
    assert.equal(pluginCount(null),null);
    assert.equal(installedNames({extensionNames:[]}),null);
    assert.equal(pluginCount({extensionNames:['builtin','third-party/st-slimmer']}),0);
    const mod = {extensionNames:['localName','globalName'],extensionTypes:{localName:'local',globalName:'global'}};
    assert.equal(pluginCount(mod),2);
    uninstalledRawNames.add('localName');
    try { assert.equal(pluginCount(mod),1); }
    finally { uninstalledRawNames.delete('localName'); }
});

test('scan and navigation agree with disabled, built-in, duplicate and self entries',async t => {
    const names = ['third-party/one','third-party/two','third-party/one','third-party/ST-Slimmer','builtin'];
    const ctx = {extensionSettings:{disabledExtensions:['third-party/two']},getExtensionManifest:()=>({version:'1'})};
    globalThis.SillyTavern = {getContext:()=>ctx};
    t.after(()=>{delete globalThis.SillyTavern;});
    t.mock.method(globalThis,'fetch',async()=>Response.json(names.map(name=>({name}))));
    const report = await scanAllInstalledExtensions({preferFreshDiscover:true});
    const plugins = report.extensions.filter(e=>e.isThirdParty && !e.isSelf);
    assert.equal(plugins.length,pluginCount({extensionNames:names}));
    assert.equal(plugins.filter(e=>e.isDisabled).length,1);
});

test('footprint reads each matching value once and skips unrelated local data', async t => {
    const keys = ['exampleplugin_info', 'unrelated'];
    const reads = [];
    const original = Object.getOwnPropertyDescriptor(globalThis, 'localStorage');
    Object.defineProperty(globalThis, 'localStorage', { configurable: true, value: {
        length: keys.length, key: i => keys[i],
        getItem(key) { if (keys.includes(key)) reads.push(key); return null; },
        setItem() {},
    } });
    globalThis.SillyTavern = {getContext:()=>({extensionSettings:{},getExtensionManifest:()=>({version:'1'})})};
    t.after(() => {
        delete globalThis.SillyTavern;
        if (original) Object.defineProperty(globalThis, 'localStorage', original);
        else delete globalThis.localStorage;
    });
    t.mock.method(globalThis,'fetch',async()=>Response.json([{name:'third-party/exampleplugin'}]));
    const report = await scanAllInstalledExtensions({preferFreshDiscover:true,includeFootprint:true});
    assert.deepEqual(reads, [keys[0]]);
    assert.deepEqual(report.extensions[0].footprint.matchedLsKeys, reads);
});
