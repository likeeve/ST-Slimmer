import test from 'node:test';
import assert from 'node:assert/strict';
import { doctorReport, sizeRankingLines } from '../src/core/doctor-report.js';
import { newSession } from '../src/core/performance.js';
import { newPluginSample, sampleRanking } from '../src/core/plugin-sampling.js';

const ext = (displayName, resourceBytes, totalDataBytes, flags = {}) => ({
    displayName, isThirdParty:true, footprint:{resourceBytes,totalDataBytes}, ...flags,
});
const report = {extensions:[ext('A',400,2),ext('B',200,4),ext('C',500,6,{isDisabled:true}),
    ext('D',900,900,{isSelf:true}),ext('E',null,null)], findings:[]};

test('slow frame count and duration sort independently without mutating the sample', () => {
    const sample = newPluginSample(30,0);
    sample.plugins.set('A',{plugin:'A',ms:80,frames:1});
    sample.plugins.set('B',{plugin:'B',ms:60,frames:3});
    sample.running = false;
    assert.equal(sampleRanking(sample,'frames')[0].plugin,'B');
    assert.equal(sampleRanking(sample)[0].plugin,'A');
    assert.deepEqual([...sample.plugins.keys()],['A','B']);
});

test('storage includes disabled plugins, loading excludes them, unknown is not zero', () => {
    assert.deepEqual(sizeRankingLines('resourceBytes',report).slice(1),['1. A · 400 B','2. B · 200 B']);
    const storage = sizeRankingLines('totalDataBytes',report);
    assert.equal(storage.length,4);
    assert.match(storage[1],/C（已关闭）/);
});

test('no scan or monitoring does not claim a clean result', () => {
    const text = doctorReport({data:newSession(), enabled:false});
    assert.match(text,/监测已关闭/);
    assert.match(text,/无法判断/);
    assert.doesNotMatch(text,/待核对 0/);
});

test('report includes group, sample and limited evidence without dumping internal records', () => {
    const data = newSession();
    data.pluginSample = newPluginSample(30,0);
    const finding = {category:'依赖缺失',id:'dependency_A',plugins:[report.extensions[0]],extraLines:['缺少 B'],reason:'PRIVATE'};
    const text = doctorReport({data,enabled:true,group:()=>['第一轮正常'],report:{...report,unreadSources:2,
        findings:[finding,{severity:'info',category:'PRIVATE'}]},helper:{scripts:[{name:'PRIVATE'}]}});
    for (const expected of ['第一轮正常','采样中','缺少 B','2 个启用插件','待核对 1 项','功能相近 1 项']) assert.ok(text.includes(expected));
    assert.doesNotMatch(text,/PRIVATE/);
});

test('inventory is available before scanning without claiming conflict or storage coverage', () => {
    const text = doctorReport({data:newSession(), enabled:false, report:{...report,preview:true}});
    assert.match(text,/启用：A、B、E/);
    assert.match(text,/已关闭：C/);
    assert.match(text,/无法判断兼容性/);
    assert.doesNotMatch(text,/待核对 0|上次扫描|存储占用/);
});

test('reports separate retained bytes, sample coverage and measured totals, omit private storage keys', () => {
    const data = newSession();
    data.pluginSample = {...newPluginSample(30,0),running:false,elapsed:30000,since:null};
    const text = doctorReport({data,enabled:true,report:{...report,scannedAt:100,
        findings:[{category:'相同位置',id:'code_writes_test',extraLines:['PRIVATE_key']}] }});
    assert.match(text,/已关闭插件仍保留约 6 B/);
    assert.match(text,/本页加载 600 B/);
    assert.match(text,/未记录到发送/);
    assert.doesNotMatch(text,/PRIVATE_key/);
});
