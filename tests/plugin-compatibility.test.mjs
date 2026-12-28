import test from 'node:test';
import assert from 'node:assert/strict';
import { collectCompatibility, compatibilityFindings, dependencyFindings } from '../src/core/plugin-compatibility.js';
import { auditExtensionCssConflicts, auditDomIdCollisions, findReverseDependencyWarnings, scanAllInstalledExtensions } from '../src/modules/plugin-doctor.js';
import { trackError, errorPanelData } from '../src/core/plugin-errors.js';

const ext = (folderSlug, extra = {}) => ({ rawName: 'third-party/' + folderSlug, displayName: folderSlug, folderSlug, isThirdParty: true, ...extra });
const a = ext('Alpha'), b = ext('Bravo'), c = ext('Closed', { isDisabled: true });

test('commands include aliases and unicode, not nested arguments, helpers or quoted examples', () => {
    const result = collectCompatibility([
        "SlashCommandParser.addCommandObject(SlashCommand.fromProps({name:'中文', callback: () => { run() }, args: [{ name:'bad' }], aliases: ['go','Hi']}))",
        "registerSlashCommand('other', x => foo(x, ['bad']), ['legacy'])",
        "Unrelated.fromProps({name:'bad'}); const example = \"registerSlashCommand('bad')\"",
        "SlashCommandParser.addCommand('Go', cb, ['hello'])",
        "registerSlashCommand('bad' + suffix, cb); SlashCommand.fromProps({name:'prefix' + suffix})",
    ].join('\n'));
    assert.deepEqual([...result.commands], ['中文','go','Hi','other','legacy','Go','hello']);
});

test('only literal writes, not reads, comparisons, dynamic settings or saved values', () => {
    const x = collectCompatibility("window.fetch = fn; globalThis.fetch = fn; XMLHttpRequest.prototype.open = x; window.alert === y; Object.defineProperty(window, 'confirm', {value: fn}); localStorage.setItem('key', 'SECRET'); sessionStorage.getItem('key'); extension_settings.foo ??= {}; ctx.extensionSettings['demo'] = 0; extension_settings[dynamic] = 1; localStorage.setItem('prefix'+suffix, 1)");
    assert.deepEqual([...x.hooks], ['fetch','XMLHttpRequest.prototype.open','confirm']);
    assert.deepEqual([...x.writes], ['本地存储 · key','插件设置 · foo','插件设置 · demo']);
});

test('shortcut matching distinguishes modifiers and ignores local handlers and negative guards', () => {
    const x = collectCompatibility("hotkeys('shift+ctrl+k',fn); Mousetrap.bind('alt+k',fn); document.addEventListener('keydown', (e) => {if(e.ctrlKey && e.shiftKey && e.code === 'KeyK') fn()}); window.addEventListener('keydown', e=>{if(e.ctrlKey && e.key.toLowerCase()==='j'){run()}}); input.addEventListener('keydown', e=>{if(e.ctrlKey && e.key==='p')run()}); document.addEventListener('keydown',e=>{if(!e.altKey && e.key==='g') return})");
    assert.deepEqual([...x.shortcuts], ['Ctrl+Shift+K','Alt+K','Ctrl+J']);
});

test('one finding per actual group, never include disabled plugins or unrelated namespaces', () => {
    const map = new Map([a,b,c].map(e => [e.rawName, { compatibility: collectCompatibility("hotkeys('ctrl+k', fn); window.fetch = fn; localStorage.setItem('x',value); registerSlashCommand('go',fn)") }]));
    const findings = compatibilityFindings([a,b,c],map);
    assert.equal(findings.length, 4);
    for (const f of findings) assert.deepEqual(f.plugins,[a,b]);
    assert.deepEqual(compatibilityFindings([a,c],map),[]);
    assert.equal(collectCompatibility(Array.from({length:500}, (_,i)=>"localStorage.setItem('key"+i+"',x)").join(';')).writes.size,64);
});

test('requires are service modules, dependencies are exact installed names', () => {
    const p = ext('P',{ dependencies:[a.rawName,c.rawName,'third-party/Missing'], requires:['Bravo','voice'] });
    const all = [a,b,c,p];
    const [finding] = dependencyFindings(all,['Bravo']);
    assert.equal(finding.extraLines.length,3);
    assert.match(finding.extraLines.join(' '), /已关闭.*Closed.*Missing.*voice/);
    assert.equal(dependencyFindings(all)[0].extraLines.length,2);
    assert.deepEqual(findReverseDependencyWarnings([b],all),[]);
    assert.equal(findReverseDependencyWarnings([a],all).length,1);
});

test('repeated ID must be from separate controls, outside templates, with plausible plugin names', () => {
    const el = (id, hidden=false) => ({id,closest:()=>hidden});
    const same = el('Alpha_item');
    const doc = {querySelectorAll:()=>[{querySelectorAll:()=>[same,same,el('Alpha_item',true),el('alphabet'),el('alphabet')]}]};
    assert.deepEqual(auditDomIdCollisions(doc,[a,b]),[]);
    assert.equal(auditDomIdCollisions({querySelectorAll:()=>[{querySelectorAll:()=>[same,el('Alpha_item')]}]},[a,b]).length,1);
});

test('CSS ignores identical values, disabled sheets, unrelated case and functional selectors', async () => {
    const sheet = (e,val,selectorText='#chat')=>({href:'/scripts/extensions/'+e.rawName+'/style.css',cssRules:[{selectorText,style:Object.assign(['width'],{getPropertyPriority:()=>'',getPropertyValue:()=>val})}]});
    const check = (...sheets)=>auditExtensionCssConflicts(sheets,[a,b,c]);
    assert.deepEqual(await check(sheet(a,'1px'),sheet(b,'1px'),sheet(c,'3px'),{...sheet(b,'2px'),disabled:true}),[]);
    assert.deepEqual(await check(sheet(a,'1px'),sheet(b,'3px','#Chat'),sheet(b,'3px',':is(.a,#chat)')),[]);
    assert.equal((await check(sheet(a,'1px'),sheet(b,'3px'))).length,1);
});

test('repeated stack associations reset when related plugin changes', () => {
    const errors=new Map(), data={errors,events:[]};
    const record = plugin=>trackError(errors,{kind:'Error',plugin:'Alpha',related:[plugin]},1000,'测试');
    record('Bravo');record('Bravo');
    const read = ()=>errorPanelData(data,new Map([['Bravo','示例']]),true,2000).cards[0].finding;
    assert.match(read(),/连续 2 次.*示例.*不能断定/);
    record('Other');
    assert.doesNotMatch(read(),/连续|示例/);
});

test('full scan reuses source, skips comments and handles disabled dependencies', async t => {
    const names=['First','Second','Third'].map(n=>'third-party/'+n);
    const previous=globalThis.SillyTavern;
    globalThis.SillyTavern={getContext:()=>({extensionSettings:{disabledExtensions:[names[2]]}})};
    t.after(()=>globalThis.SillyTavern=previous);
    let reads=0;
    t.mock.method(globalThis,'fetch',async url=>{
        if(url.endsWith('/discover')) return Response.json(names);
        if(url.endsWith('manifest.json'))return Response.json({js:'main.js',dependencies:url.includes('First')?[names[2]]:[]});
        reads++;
        return new Response("// window.fetch = fn;\n hotkeys('ctrl+k', fn); registerSlashCommand('hello', cb)");
    });
    for(let i=0;i<2;i++){
        const {findings}=await scanAllInstalledExtensions({includeDeepCodeAudit:true});
        assert.deepEqual(findings.filter(f=>f.confidence).map(f=>f.id.split('_')[0]+(f.id.startsWith('code')?f.id.split('_')[1]:'')),['dependency','codecommands','codeshortcuts']);
    }
    assert.equal(reads,3);
});
