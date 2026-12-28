import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { pluginGroups, groupsStillSafe, startCheck, nextCheck, validCheck, targetSwitches, restoreSwitches, sampleForCheck } from '../src/core/group-check.js';
import { commitCheck, saveConfirmed } from '../src/core/group-save.js';
import { startQuick, quickRange, quickRound, suggestedGroup } from '../src/core/group-check.js';

const id = name => 'third-party/' + name;
const ext = (name, deps = [], flags = {}) => ({ rawName: id(name), dependencies: deps.map(id), isThirdParty: true, ...flags });
const groups = n => Array.from({length:n},(_,i)=>[id(i)]);
const original = ['assets',id('off')];

test('quick mode pauses within two rounds, optional narrowing only tests new combinations', () => {
    for (const n of [1,2,3,4,5,20,30,40,50,64,100,128]) {
        for (let suspect = -1; suspect < n; suspect++) {
            let s = startQuick(groups(n),original);
            const seen = new Set([n]);
            for (;;) {
                assert.ok(!seen.has(s.current.length));
                seen.add(s.current.length);
                assert.deepEqual(restoreSwitches(s,targetSwitches(s)),original);
                const prev = quickRange(s).remaining;
                s = nextCheck(JSON.parse(JSON.stringify(s)),suspect < 0 || s.current.includes(suspect));
                assert.ok(quickRange(s).remaining < prev);
                if (s.log.length >= 3) assert.equal(s.phase,'done');
                if (s.result === 'shortlist') s = quickRound(s);
                else if (s.phase === 'done') break;
            }
            assert.ok(s.log.length-1 <= Math.ceil(Math.log2(n+1)));
            assert.equal(s.result,suspect === -1 ? 'outside' : 'difference');
            assert.equal(quickRange(s).good,suspect);
        }
    }
});

test('quick mode identifies the changed group, not the cause of a combined failure', () => {
    const list = [[id('A'),id('B')],[id('C')],[id('D')]];
    const first = startQuick(list,original);
    assert.deepEqual(first.current,[0]);
    const second = nextCheck(first,false);
    assert.deepEqual(second.current,[0,1]);
    const result = nextCheck(second,true);
    assert.equal(result.result,'difference');
    assert.deepEqual(quickRange(result),{good:1,bad:2,remaining:0});
});

test('one-round suggestion uses the actual plugin and keeps dependencies together', () => {
    const list = [[id('A'),id('B')],[id('C')]];
    const errors = new Map([[1,{info:{plugin:'B',evidence:'调用栈首帧'}}]]);
    const sample = {elapsed:30000,limit:30000,plugins:new Map([['C',{plugin:'C',peak:22}]])};
    const hint = suggestedGroup(list,errors,sample);
    assert.equal(hint.plugin,'B');
    const s = startQuick([hint.group],original);
    assert.deepEqual(targetSwitches(s),[...original,id('A'),id('B')]);
    assert.equal(nextCheck(s,false).result,'difference');
    errors.get(1).info.evidence='资源路径';
    assert.equal(suggestedGroup(list,errors,sample).plugin,'C');
    sample.running=true;
    assert.equal(suggestedGroup(list,errors,sample),undefined);
});
const run = (n, fail) => {
    let state = startCheck(groups(n),original);
    while (state.phase !== 'done') {
        assert.ok(validCheck(state));
        const before = JSON.stringify(state);
        const next = nextCheck(state,fail(state.current));
        assert.equal(JSON.stringify(state),before);
        state = JSON.parse(JSON.stringify(next));
        assert.ok(targetSwitches(state).includes(id('off')));
        assert.deepEqual(restoreSwitches(state,targetSwitches(state)),original);
    }
    return state;
};

test('group cycles, protect the manager and dependencies of built-ins, ignore disabled plugins', () => {
    const list = [ext('self',['core'],{isSelf:true}),ext('core',['util']),ext('util'),
        ext('builtin',['locked'],{isThirdParty:false}),ext('locked'),ext('a',['b']),ext('b',['a']),
        ext('c',['b']),ext('off',[],{isDisabled:true}),ext('solo')];
    assert.deepEqual(pluginGroups(list),[[id('a'),id('b'),id('c')],[id('solo')]]);
});

test('all single suspects and all combinations up to eight independent groups survive reloads', () => {
    for(let n=1;n<=8;n++) for(let mask=1;mask<2**n;mask++) {
        const wanted = groups(n).map((_,i)=>i).filter(i=>mask & (1<<i));
        const done = run(n,on=>wanted.every(i=>on.includes(i)));
        assert.equal(done.result,'confirmed');
        assert.deepEqual(done.pool,wanted);
        assert.deepEqual(done.log.slice(-2).map(x=>x.problem),[false,true]);
    }
    assert.equal(run(128,on=>on.includes(127)).result,'confirmed');
});

test('both halves normal require a joint retest, and inconsistent answers never assign blame', () => {
    assert.equal(run(4,()=>true).result,'outside');
    assert.equal(run(4,()=>false).result,'unstable');
    let s=startCheck(groups(2),original);
    for(let i=0;i<3;i++)s=nextCheck(s,false);
    assert.equal(s.phase,'joint');
    assert.deepEqual(s.current,[0,1]);
    s=nextCheck(s,true);
    assert.equal(nextCheck(s,true).result,'unstable');
    assert.equal(nextCheck(nextCheck(s,false),false).result,'unstable');
    assert.equal(run(64,on=>on.length===64).result,'limit');
});

test('restore only changes managed pauses after drift, reject damaged groups', () => {
    const s=startCheck(groups(3),original);
    assert.deepEqual(restoreSwitches(s,[id(1),id('other'),'assets']),[id('other'),'assets']);
    assert.equal(validCheck({...s,groups:[['builtin']]}),false);
    assert.equal(validCheck({...s,current:[999]}),false);
    assert.throws(()=>startCheck([[id('off')]],original));
});

test('dependency or install changes cannot silently split a group mid-test', () => {
    const s = startCheck([[id('a')]],original);
    const a = ext('a',[],{isDisabled:true});
    assert.ok(groupsStillSafe(s,[a,ext('b')]));
    assert.ok(!groupsStillSafe(s,[a,ext('b',['a'])]));
    assert.ok(!groupsStillSafe(s,[ext('b')]));
    assert.ok(!groupsStillSafe(s,[{...a,isSelf:true}]));
    assert.ok(!groupsStillSafe(s,[{...a,manifestMissing:true}]));
});

test('only complete same-switch samples contribute compact metrics', () => {
    const ctx={extensionSettings:{disabledExtensions:[]}};
    const sample={initialDisabled:[],limit:30000,elapsed:30000,frames:7,severe:2,longestFrame:125,private:'secret'};
    assert.deepEqual(sampleForCheck(sample,ctx),{duration:30000,trace:false,frames:7,severe:2,longest:125});
    for(const patch of [{running:true},{startup:true},{elapsed:1000},{switchChanged:true},{initialDisabled:['a']}])
        assert.equal(sampleForCheck({...sample,...patch},ctx),null);
});

function mock() {
    return { extensionSettings:{'ST-Slimmer':{},disabledExtensions:[...original]},eventSource:new EventEmitter(),
        eventTypes:{SETTINGS_UPDATED:'saved'},saveSettingsDebounced(){} };
}
test('failed or timed out saves roll back both switches and progress and release listeners', async () => {
    const ctx=mock(), before=JSON.stringify(ctx.extensionSettings);
    const s=startCheck(groups(3),original);
    await assert.rejects(commitCheck(ctx,null,s,original,8),/保存/);
    assert.equal(JSON.stringify(ctx.extensionSettings),before);
    assert.equal(ctx.eventSource.listenerCount('saved'),0);
    ctx.saveSettingsDebounced=()=>{throw Error('offline')};
    await assert.rejects(commitCheck(ctx,null,s,original),/offline/);
    assert.equal(JSON.stringify(ctx.extensionSettings),before);
    assert.equal(ctx.eventSource.listenerCount('saved'),0);
    await assert.rejects(commitCheck(ctx,null,s,[]),/已变/);
});

test('one temporary listener per save, re-entry blocked, recovery after simulated fresh load', async () => {
    const ctx=mock(),s=startCheck(groups(2),original);
    for(let i=0;i<100;i++){
        const saving=saveConfirmed(ctx);
        ctx.eventSource.emit('saved');
        await saving;
    }
    const pending=commitCheck(ctx,null,s,original);
    await assert.rejects(commitCheck(ctx,null,s,original),/已变/);
    ctx.eventSource.emit('saved');
    await pending;
    assert.equal(ctx.eventSource.listenerCount('saved'),0);
    assert.deepEqual(ctx.extensionSettings.disabledExtensions,targetSwitches(s));
    const {commitCheck: restore}=await import('../src/core/group-save.js?reload');
    ctx.extensionSettings=JSON.parse(JSON.stringify(ctx.extensionSettings));
    const check=ctx.extensionSettings['ST-Slimmer'].groupCheck;
    const restoring=restore(ctx,check,null,targetSwitches(s));
    ctx.eventSource.emit('saved');
    await restoring;
    assert.deepEqual(ctx.extensionSettings, mock().extensionSettings);
});
