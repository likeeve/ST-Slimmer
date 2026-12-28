import test from 'node:test';
import assert from 'node:assert/strict';
import { scanInstalledPluginStorageOwnership as scan, auditExtensionCssConflicts, auditDomIdCollisions } from '../src/modules/plugin-doctor.js';

function plugin(id) {
    const rawName = 'third-party/' + id;
    return { rawName, folderSlug:id, manifestPath:rawName, isThirdParty:true, jsEntry:'main.js', version:'1' };
}

test('a cancelled source job stops before submodules, reopens without a partial cache', async t => {
    const ext = plugin('abort');
    let reads = 0;
    t.mock.method(globalThis,'fetch',async url => {
        reads++;
        return new Response(url.endsWith('/main.js') ? "import x from './child.js';" : "localStorage.setItem('childKey',1)");
    });
    const result = await scan([ext],{shouldAbort:()=>reads>0});
    assert.equal(reads,1);
    assert.equal(result.size,0);
    const next = await scan([ext]);
    assert.deepEqual(next.get(ext.rawName).localStorageKeys,['childKey']);
    assert.equal(reads,3);
});

test('closing one of two clients does not stop the remaining scan', async t => {
    const ext = plugin('shared');
    let reads = 0, stop = false;
    t.mock.method(globalThis,'fetch',async url=>{
        reads++;
        stop = true;
        return new Response(url.endsWith('/main.js') ? "import x from './child.js';" : "registerSlashCommand('child',cb)");
    });
    const [one,two] = await Promise.all([scan([ext],{shouldAbort:()=>stop}),scan([ext])]);
    assert.equal(one.size,0);
    assert.deepEqual(two.get(ext.rawName).slashCommands,['child']);
    assert.equal(reads,2);
});

test('missing entry files cannot fill an unbounded negative cache', async t => {
    const list = Array.from({length:165},(_,i)=>plugin('missing'+i));
    let reads = 0;
    t.mock.method(globalThis,'fetch',async ()=>{ reads++; return new Response('',{status:404}); });
    await scan(list);
    await scan([list.at(-1)]);
    assert.equal(reads,165);
    await scan([list[0]]);
    assert.equal(reads,166);
    await scan(list);
    assert.equal(reads,171);
});

test('style inspection stops at the next yield after panel cancellation',async()=>{
    let reads=0;
    const sheet={href:'/scripts/extensions/third-party/example/style.css',cssRules:Array.from({length:2000},()=>({
        get selectorText(){reads++;return '';}
    }))};
    assert.deepEqual(await auditExtensionCssConflicts([sheet],[plugin('example')],()=>reads>0),[]);
    assert.equal(reads,128);
});

test('nested extension panels and repeated IDs only read each class once', () => {
    let reads = 0;
    const control = () => ({id:'common',get className(){ reads++; return 'example-panel'; }});
    const inner = {parentElement:{closest:()=>true},querySelectorAll:()=>assert.fail('scanned twice')};
    const outer = {querySelectorAll:()=>[control(),control()]};
    const list = Array.from({length:100},(_,i)=>plugin('other'+i));
    const findings = auditDomIdCollisions({querySelectorAll:()=>[outer,inner]},[...list,plugin('example')]);
    assert.equal(findings.length,1);
    assert.equal(reads,2);
});
