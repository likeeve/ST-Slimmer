import test from 'node:test';
import assert from 'node:assert/strict';
import { sizeShares, retainedData, runtimeHints, hintText, compareRuntime } from '../src/core/plugin-insights.js';

function plugin(folderSlug, resourceBytes, totalDataBytes, isDisabled = false) {
    return { folderSlug, displayName:folderSlug, footprint:{resourceBytes,totalDataBytes}, isDisabled };
}
const plugins = [plugin('A',20,0),plugin('B',40,50),plugin('C',5,0),
    plugin('D',30,0),plugin('E',5,0),plugin('F',500,100,true),plugin('G',null,0,true),plugin('H',null,null)];

test('load shares use measured active resources only and group the remainder without mutating the inventory',()=>{
    const rows = sizeShares(plugins,'resourceBytes');
    assert.deepEqual(rows.map(r=>r.percent),[40,30,20,10]);
    assert.deepEqual(rows.map(r=>r.name),['B','D','A','其他 2 个插件']);
    assert.equal(plugins[0].folderSlug,'A');
    assert.deepEqual(sizeShares(plugins.slice(-3),'resourceBytes'),[]);
});

test('storage includes retained settings but excludes databases with unknown size',()=>{
    assert.deepEqual(plugins.filter(retainedData).map(x=>x.folderSlug),['F']);
    assert.equal(retainedData({isDisabled:true,footprint:{indexedDbNames:['db']}}),false);
    const rows = sizeShares(plugins,'totalDataBytes');
    assert.deepEqual(rows.map(r=>r.bytes),[100,50]);
    assert.equal(rows[0].disabled,true);
});

const sample = {
    plugins:new Map([['A',{ms:51,frames:1}],['B',{ms:43,frames:4}]]),
    trace:{signals:new Map([['network',{plugin:'A'}],['listener',{plugin:'C'}]])},
};
const errors = new Map([
    ['one',{info:{plugin:'B',related:['D']},count:3}],
    ['two',{info:{plugin:'B',evidence:'资源路径'},count:2}],
    ['three',{info:{related:['E']},count:15}],
]);

test('only completed samples and directly attributed errors contribute to plugin rows',()=>{
    const hints = runtimeHints({...sample,running:true},errors);
    assert.deepEqual([...hints.keys()],['B']);
    assert.equal(hints.get('B').errors,5);
    assert.equal(hintText(hints.get('B')),'脚本报错 3 次 · 资源加载失败 2 次');
    assert.equal(hintText(hints.get('D')),'');
    assert.equal(runtimeHints(null,new Map()).size,0);
});

test('runtime sorting uses directory identities, distinct metrics, and puts missing values last',()=>{
    const hints = runtimeHints(sample,errors);
    const sameName = plugins.slice(0,3).map(e=>({...e,displayName:'同名'}));
    const rank = key=>[...sameName].sort((a,b)=>compareRuntime(a,b,key,hints)).map(e=>e.folderSlug);
    assert.deepEqual(rank('frames'),['B','A','C']);
    assert.deepEqual(rank('ms'),['A','B','C']);
    assert.equal(rank('errors')[0],'B');
    assert.match(hintText(hints.get('A')),/51.0 毫秒.*频繁发出请求/);
    assert.equal(hintText(hints.get('C')),'重复登记同一操作');
});
