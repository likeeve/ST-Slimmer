import test from 'node:test';
import assert from 'node:assert/strict';
import { classify, groupRows, movePlugins, planActions, setProtection } from '../src/core/plugin-groups.js';
import { cleanupTarget, residueList, verifiedOwners } from '../src/core/plugin-actions.js';
import { pluginGroups } from '../src/core/group-check.js';
import { frameIncident } from '../src/core/performance.js';
import { groupLines, scripts } from '../src/modules/perf-report.js';
import { helperRows, editHelperScripts } from '../src/core/helper-scripts.js';

const plugin = (slug, extra={}) => ({
    rawName:'third-party/'+slug, displayName:slug, folderSlug:slug, isThirdParty:true,
    dependencies:[], type:'local', isDisabled:false, ...extra,
});
const ids = rows => rows.map(e => e.rawName);

test('automatic categories reflect installed types, split sufficiently populated families and never group by author',()=>{
    const few = [plugin('theme'),plugin('layout'),plugin('any',{author:'theme'})];
    const auto = rows => groupRows(classify(rows),'auto',[]).map(g=>g.name);
    assert.deepEqual(auto(few),['界面美化','其他']);
    assert.deepEqual(auto([...few,plugin('font'),plugin('sidebar')]),['字体与主题','布局与导航','其他']);
    assert.deepEqual(auto([]),[]);
});

test('moving and rescanning keeps custom membership independent, new plugins ungrouped, protection follows IDs',()=>{
    const a=plugin('theme'), b=plugin('font');
    const lock=setProtection([],ids([a,b]),true);
    const groups=[{id:'first',plugins:ids([a])},{id:'second',plugins:[]}];
    const moved=movePlugins(groups,[a.rawName],'second');
    assert.deepEqual(groupRows(classify([a,b]),'custom',moved).map(g=>ids(g.rows)),[[b.rawName],[],[a.rawName]]);
    assert.deepEqual(setProtection(lock,[b.rawName],false),[a.rawName]);
    assert.deepEqual(groups[0].plugins,[a.rawName]);
});

test('locks prevent destructive operations and exclude dependent components from troubleshooting',()=>{
    const a=plugin('a'),b=plugin('b',{dependencies:[a.rawName],protected:true});
    for (const action of ['disable','uninstall']) {
        assert.deepEqual(planActions([a,b],ids([a,b]),action,[b.rawName]).ready,[]);
        assert.deepEqual(planActions([a,b],ids([a,b]),action,[]).ready,[b,a]);
    }
    assert.deepEqual(pluginGroups([a,b]),[]);
    assert.deepEqual(planActions([b],ids([b]),'clean',[b.rawName]).ready,[]);
});

test('self, ambiguous duplicate, built-in, global without admin, and delete-hook batch are skipped',()=>{
    const rows=[{isSelf:true},{ambiguous:true},{isThirdParty:false},{type:'global'},{deleteHook:true}].map((x,i)=>plugin('p'+i,x));
    assert.equal(planActions(rows,ids(rows),'uninstall',[]).ready.length,0);
    assert.equal(planActions(rows,ids(rows),'uninstall',[],true).ready.length,1);
});

test('内置拓展不允许任何单项或批量管理操作',()=>{
    const builtin = plugin('quick-reply',{rawName:'quick-reply',type:'system',isThirdParty:false});
    const other = plugin('other',{dependencies:['quick-reply']});
    for (const action of ['uninstall','clean','disable'])
        assert.deepEqual(planActions([builtin],ids([builtin]),action,[],true).ready,[]);
    assert.deepEqual(planActions([builtin,other],ids([builtin]),'disable',[]).ready,[]);
    assert.deepEqual(planActions([builtin,other],ids([builtin,other]),'disable',[]).ready,[other]);
    builtin.isDisabled=true;
    assert.deepEqual(planActions([builtin],ids([builtin]),'enable',[]).ready,[]);
});

test('卸载残留需要历史版本、独占键和完整配置结构，未知键与数据库只读',async()=>{
    const row=plugin('ST-Extension-Cleanup-World-Lorebook',{
        homePage:'https://github.com/Nythyl/ST-Extension-Cleanup-World-Lorebook',version:'1.5.3',jsEntry:'index.js'});
    const data={enabled:true,showConfirmation:false,forceLoadCharacterData:true,autoReplaceWorldOnImport:false,autoUpdateOnRename:true,autoPreloadForBulkEdit:false};
    const ctx={extensionSettings:{'world-info-cleanup':data, disabledExtensions:[],get unknown(){throw Error('read unknown value')}}};
    const host={localStorage:{length:1,key:()=> 'unowned',getItem(){throw Error('read unknown storage')}},
        indexedDB:{databases:async()=>[{name:'localforage'},{name:'sample'}]}};
    const prefs={pluginLocks:[]};
    const scan=async(entries=[])=> (await residueList(entries,prefs,ctx,host)).items;
    assert.deepEqual((await scan()).map(i=>i.key),['world-info-cleanup','unknown','unowned','sample']);
    assert.ok((await scan()).every(i=>!i.value));
    prefs.verifiedPluginOwners=verifiedOwners([row],[],ctx,host);
    assert.equal((await scan()).filter(i=>i.value).length,1);
    assert.ok((await scan([row])).every(i=>!i.value));
    assert.ok((await scan([plugin('copy',{homePage:row.homePage+'.git'})])).every(i=>!i.value));
    prefs.pluginLocks=[row.rawName];
    assert.ok((await scan()).every(i=>!i.value));
    prefs.pluginLocks=[];
    data.extra=true;
    assert.ok((await scan()).every(i=>!i.value));
    assert.deepEqual(verifiedOwners([{...row,version:'2'}],prefs.verifiedPluginOwners,ctx,host),[]);
});

test('native broom wins, helpers, mismatched versions, changed schema and shared keys never authorize direct cleanup',()=>{
    const row=plugin('Extension-TopInfoBar',{homePage:'https://github.com/SillyTavern/Extension-TopInfoBar',version:'1.0.0',jsEntry:'index.js'});
    const value={sidebarVisible:true,connectionProfilesVisible:false};
    const host={localStorage:{getItem:key=>key==='topBarPanelsState'?JSON.stringify(value):null}};
    const target=(change={},extra=[])=>{
        const e={...row,...change};
        return cleanupTarget(e,[e,...extra],{},host);
    };
    assert.equal(target().key,'topBarPanelsState');
    assert.equal(target({cleanHook:'clean'}).native,true);
    assert.equal(target({cleanHook:'clean',helper:true}),undefined);
    assert.equal(target({version:'1.0.1'}),undefined);
    assert.equal(target({},[{...row}]),undefined);
    assert.equal(target({},[plugin('copy',{homePage:row.homePage.toLowerCase()+'.git/'})]),undefined);
    value.privateData=true;
    assert.equal(target(),undefined);
    assert.equal(cleanupTarget(plugin('topBarPanelsState'),[],{},host),undefined);
});

test('helper reports use readable switch trees only and never inspect script bodies',()=>{
    const calls=[];
    const lines=scripts({},{
        getScriptTrees({type}){
            calls.push(type);
            return [{enabled:true,name:'demo',get content(){throw Error('unexpected read')}}];
        },
    });
    assert.deepEqual(calls,['global','preset','character']);
    assert.ok(lines.every(line=>line.includes('demo')));
});

test('助手列表不保留脚本正文，重名 ID、切换目标和开关漂移均阻止修改',async()=>{
    let preset='A', avatar='A.png', writes=0;
    const script={type:'script',id:'S',name:'Demo',enabled:true,get content(){throw Error('unexpected read')}};
    const tree={global:[script,script],preset:[script],character:[script]};
    const helper={
        getLoadedPresetName:()=>preset,getCurrentCharacterId:()=>avatar,getScriptTrees:({type})=>tree[type],
        updateScriptTreesWith:(fn,{type})=>{const next=fn(tree[type]);writes++;return next;},
    };
    const {rows}=helperRows(helper,{});
    assert.equal(rows.length,4);
    assert.ok(rows.every(e=>!('content' in e)));
    assert.ok(rows.slice(0,2).every(e=>!e.writable));
    preset='B'; avatar='B.png';
    for(const row of rows) await assert.rejects(editHelperScripts([row],'delete',helper,{}),/已变化/);
    preset='A';
    await assert.rejects(editHelperScripts(rows.slice(2),'delete',helper,{}),/已变化/);
    script.enabled=false;
    await assert.rejects(editHelperScripts([rows[2]],'disable',helper,{}),/已变化/);
    assert.equal(writes,0);
});

test('助手跨库批量删除按库写入，保留文件夹和未选同 ID 脚本',async()=>{
    const script=id=>({type:'script',id,name:id,enabled:true});
    const trees={global:[{type:'folder',id:'f',name:'F',scripts:[script('a'),script('b'),script('c')]}],
        preset:[script('a'),script('b')],character:[]};
    const writes=[];
    const helper={getLoadedPresetName:()=> 'Test',getScriptTrees:({type})=>structuredClone(trees[type]),
        updateScriptTreesWith(fn,{type}) {writes.push(type);return trees[type]=fn(structuredClone(trees[type]));}};
    const {rows}=helperRows(helper,{});
    await editHelperScripts([rows[0],rows[1],rows[4]],'delete',helper,{});
    assert.deepEqual(writes,['global','preset']);
    assert.deepEqual(trees.global[0].scripts,[script('c')]);
    assert.deepEqual(trees.preset,[script('a')]);
});

test('long frame attribution is bounded, same-origin only and never stores URLs or callback arguments',()=>{
    const origin='https://example.test';
    const scripts=Array.from({length:100},(_,i)=>({sourceURL:origin+'/scripts/extensions/third-party/p'+i+'/a.js?key=SECRET',duration:i+1}));
    scripts.unshift({sourceURL:'https://else.test/scripts/extensions/third-party/other/a.js',duration:200});
    const entry={duration:499,startTime:123,scripts};
    const line=frameIncident(entry,origin);
    assert.equal(line.at,123);
    assert.equal(line.label.match(/p\d+/g).length,4);
    assert.doesNotMatch(JSON.stringify(line),/SECRET|https|other/);
    assert.equal(frameIncident({duration:90,get scripts(){throw Error('unnecessary read')}},origin),undefined);
});

test('group evidence distinguishes user feedback from diagnosis',()=>{
    const lines=groupLines({symptom:'发送后卡顿',groups:[['foo']],log:[{on:[0],problem:true},{on:[],problem:false}]});
    assert.match(lines.join(' '),/发送后卡顿.*foo.*本轮未复现/);
});
