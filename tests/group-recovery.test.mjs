import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { startQuick, startCheck, nextCheck, targetSwitches, validCheck, validBackup } from '../src/core/group-check.js';
import { saveConfirmed } from '../src/core/group-save.js';

const original = ['disabled','third-party/Original'];
const groups = Array.from({length:8},(_,i)=>['third-party/'+i]);
function context(state) {
    const owner = {groupCheck:state};
    const ctx = { extensionSettings:{'ST-Slimmer':owner,disabledExtensions:targetSwitches(state)},
        eventTypes:{SETTINGS_UPDATED:'saved'},eventSource:new EventEmitter(),
        saveSettingsDebounced(){this.eventSource.emit('saved');} };
    return { owner,ctx };
}

test('interrupted round with damaged history has a separate recovery path', async () => {
    const {commitCheck}=await import('../src/core/group-save.js?bad-history');
    const state = JSON.parse(JSON.stringify(startQuick(groups,original)));
    const {owner,ctx}=context(state);
    state.log=null;
    assert.ok(!validCheck(state) && validBackup(state));
    ctx.extensionSettings.disabledExtensions.push('third-party/extra');
    await commitCheck(ctx,state,null,[...ctx.extensionSettings.disabledExtensions]);
    assert.deepEqual(ctx.extensionSettings.disabledExtensions,[...original,'third-party/extra']);
    assert.ok(!owner.groupCheck);
});

test('a broken backup cannot toggle plugins and can be discarded only explicitly', async () => {
    const {commitCheck}=await import('../src/core/group-save.js?broken-backup');
    const state = startCheck(groups,original);
    const {owner,ctx}=context(state);
    const initial = [...ctx.extensionSettings.disabledExtensions];
    state.current=[2222];
    await assert.rejects(commitCheck(ctx,state,null,initial),/备份/);
    assert.equal(owner.groupCheck,state);
    await commitCheck(ctx,state,null,initial,100,true);
    assert.deepEqual(ctx.extensionSettings.disabledExtensions,initial);
    assert.ok(!owner.groupCheck);
});

test('an unrelated notification cannot resolve an in-progress direct save that later fails', async () => {
    const {ctx}=context(startCheck(groups,original));
    let fail;
    ctx.saveSettings=()=>new Promise((resolve,reject)=>{fail=reject;});
    const saving=saveConfirmed(ctx);
    ctx.eventSource.emit('saved');
    fail(new Error('offline'));
    await assert.rejects(saving,/offline/);
    assert.equal(ctx.eventSource.listenerCount('saved'),0);
});

test('restore timeout keeps the backup, a late event does not change state, retry succeeds', async () => {
    const {commitCheck}=await import('../src/core/group-save.js?timeout');
    const state=startCheck(groups,original);
    const {ctx,owner}=context(state);
    const switches=targetSwitches(state);
    ctx.saveSettingsDebounced=()=>{};
    await assert.rejects(commitCheck(ctx,state,null,switches,10),/保存/);
    ctx.eventSource.emit('saved');
    assert.equal(ctx.eventSource.listenerCount('saved'),0);
    assert.equal(owner.groupCheck,state);
    assert.deepEqual(ctx.extensionSettings.disabledExtensions,switches);
    ctx.saveSettingsDebounced=()=>ctx.eventSource.emit('saved');
    await commitCheck(ctx,state,null,switches);
    assert.deepEqual(ctx.extensionSettings.disabledExtensions,original);
});

test('concurrent edits do not trigger a successful reload or get overwritten',async()=>{
    const {commitCheck}=await import('../src/core/group-save.js?concurrent');
    const state=startCheck(groups,original);
    const {ctx}=context(state);
    ctx.saveSettingsDebounced=()=>{
        ctx.extensionSettings.disabledExtensions.push('third-party/extra');
        ctx.eventSource.emit('saved');
    };
    await assert.rejects(commitCheck(ctx,state,nextCheck(state,false),targetSwitches(state)),/变化/);
    assert.ok(ctx.extensionSettings.disabledExtensions.includes('third-party/extra'));
});

test('full checks reuse negative subsets but still require final off/on checks',()=>{
    let s=startCheck(groups,original);
    const normal=new Set();
    while(s.phase!=='done'){
        const key=s.current.join(',');
        if(s.phase==='subtract')assert.ok(!normal.has(key));
        const issue=s.current.includes(0)&&s.current.includes(7);
        if(!issue)normal.add(key);
        s=nextCheck(s,issue);
    }
    assert.equal(s.result,'confirmed');
    assert.deepEqual(s.log.slice(-2).map(x=>x.on),[[],[0,7]]);
});

test('failed restore keeps the backup when another switch changes during save', async()=>{
    const {commitCheck,needsReload,savingCheck}=await import('../src/core/group-save.js?failed-drift');
    const state=startCheck(groups,original);
    const {ctx,owner}=context(state);
    ctx.saveSettings=async()=>{
        ctx.extensionSettings.disabledExtensions.push('third-party/extra');
        throw Error('offline');
    };
    await assert.rejects(commitCheck(ctx,state,null,targetSwitches(state)),/offline/);
    assert.equal(owner.groupCheck,state);
    assert.deepEqual(ctx.extensionSettings.disabledExtensions,[...original,'third-party/extra']);
    assert.ok(needsReload() && !savingCheck());
});

test('a replaced settings owner is never rolled back into the new session',async()=>{
    const {commitCheck,needsReload}=await import('../src/core/group-save.js?owner-change');
    const state=startCheck(groups,original);
    const {ctx}=context(state);
    const replacement={groupCheck:{version:2}};
    ctx.saveSettingsDebounced=()=>{
        ctx.extensionSettings['ST-Slimmer']=replacement;
        ctx.eventSource.emit('saved');
    };
    await assert.rejects(commitCheck(ctx,state,null,targetSwitches(state)),/变化/);
    assert.equal(ctx.extensionSettings['ST-Slimmer'],replacement);
    assert.deepEqual(ctx.extensionSettings.disabledExtensions,original);
    assert.ok(needsReload());
});
