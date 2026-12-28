import test from 'node:test';
import assert from 'node:assert/strict';
import { startCheck, startQuick, startFocused, continueCombination, nextCheck, quickRound, validCheck,
    targetSwitches, restoreSwitches, prioritizeGroups } from '../src/core/group-check.js';

const groups = Array.from({length:14}, (_,i) => ['third-party/' + i]);
const original = ['third-party/off'];

function run(state, fail) {
    const seen = new Set();
    for (;;) {
        if (state.phase === 'done') {
            if (state.result === 'shortlist') state = quickRound(state);
            else if (state.result === 'difference') state = continueCombination(state);
            else return state;
        }
        state = JSON.parse(JSON.stringify(state));
        assert.ok(validCheck(state));
        assert.deepEqual(restoreSwitches(state, targetSwitches(state)), original);
        assert.equal(nextCheck(state, null), state);
        const key = state.current.join();
        if (state.phase === 'combine') {
            assert.ok(!seen.has(key));
            assert.ok(!validCheck({...state, anchor: -1}));
        }
        seen.add(key);
        state = nextCheck(state, fail(state.current));
    }
}

test('all 91 pairs across 14 groups have four observed switch states after reloads', () => {
    for (const start of [startQuick, startCheck]) {
        for (let a=0; a<14; a++) for (let b=a+1; b<14; b++) {
            const done = run(start(groups, original), on => on.includes(a) && on.includes(b));
            assert.deepEqual(done.pool,[a,b]);
            assert.equal(done.result,start === startQuick ? 'combined' : 'confirmed');
            const results = new Map(done.log.slice(1).map(r => [r.on.join(),r.problem]));
            for (const key of ['',String(a),String(b)]) assert.equal(results.get(key),false);
            assert.equal(results.get([a,b].join()),true);
            assert.ok(done.log.length-1 <= (start === startQuick ? 12 : 16));
        }
    }
});

test('a focused first round pauses just the hint and keeps the selected scope for later checks', () => {
    const chosen = groups.slice(0,6);
    const s = startFocused(chosen,original,null,groups[2]);
    assert.deepEqual(targetSwitches(s),[...original,...groups[2]]);
    assert.throws(()=>startFocused(chosen,original,null,groups[9]));
    const done = run(s, on=>on.includes(5) && on.includes(1));
    assert.deepEqual(done.pool.map(i=>done.groups[i]),[groups[1],groups[2]]);
    assert.deepEqual(run(s,on=>on.includes(5)).pool,[5]);
    const next = continueCombination(nextCheck(s,false));
    assert.equal(nextCheck(next,true).result,'unstable');
});

test('three required groups are not mislabeled as a pair', () => {
    for (const start of [startQuick,startCheck]) {
        const done = run(start(groups,original),on=>[1,6,12].every(i=>on.includes(i)));
        assert.equal(done.result,'confirmed');
        assert.deepEqual(done.pool,[1,6,12]);
    }
});

test('existing evidence orders groups without changing membership or requiring a new scan', () => {
    const input = groups.slice(0,6);
    const errors = new Map([[1,{info:{plugin:'5'}}]]);
    const listeners = new Map([['a',{plugin:'3',label:'点击'}],['b',{plugin:'4',label:'点击'}]]);
    const sample = {elapsed:30,limit:30,plugins:new Map(),trace:{listeners}};
    const findings = [{id:'cap_grp_example',severity:'info',plugins:[{rawName:groups[2][0]}]}];
    assert.deepEqual(prioritizeGroups(input,errors,sample,findings),[5,3,4,2,0,1].map(i=>groups[i]));
    assert.deepEqual(input,groups.slice(0,6));
});
