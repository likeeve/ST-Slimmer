// Run from the repository root with Playwright installed: node tests/plugin-manager-browser.cjs
// Every request (including delete) is intercepted. No live SillyTavern profile is used.
const { chromium } = require('playwright');
const fs=require('node:fs'),assert=require('node:assert/strict');
(async()=>{
    const b=await chromium.launch({channel:process.env.BROWSER_CHANNEL || (process.platform === 'win32' ? 'msedge' : undefined),headless:true});
    try{
        const p=await b.newPage();p.setDefaultTimeout(3500);
        const errors=[];p.on('pageerror',e=>errors.push(e.message));
        const base='/scripts/extensions/third-party/ST-Slimmer/';
        const names=['third-party/ThemeA','third-party/JS-Slash-Runner','third-party/ThemeB','third-party/Extension-TopInfoBar','third-party/Native','third-party/ST-Slimmer'];
        let deletes=0, rejectDelete=false, nativeTop=true;
        await p.route('**/*',async r=>{
            const path=new URL(r.request().url()).pathname;
            if(path==='/') return r.fulfill({contentType:'text/html',body:'<meta charset="utf-8"><link rel=stylesheet href="'+base+'style.css"><body></body>'});
            if(path==='/scripts/extensions.js')return r.fulfill({contentType:'text/javascript',body:'export const extensionNames='+JSON.stringify(names)+'; export const getExtensionManifest=()=>({version:"1.0"}); export const disableExtension=async name=>{if(name==="quick-reply"){ctx.extensionSettings.disabledExtensions.push(name);return true}ctx.extensionSettings.disabledExtensions.push(name,"third-party/External");throw Error("toggle-rejected")}; export const extensionTypes={"third-party/Native":"local"}; export async function deleteExtension(name,clean){window.nativeDelete={name,clean};return false}'});
            if(path==='/scripts/user.js')return r.fulfill({contentType:'text/javascript',body:'export const isAdmin=()=>true;'});
            if(path.endsWith('manifest.json')){const slug=path.split('/').at(-2);return r.fulfill({json:{display_name:slug,version:'1.0.0',homePage:'https://github.com/SillyTavern/'+slug,js:'index.js',hooks:slug==='Native'||slug==='JS-Slash-Runner'||(nativeTop && slug==='Extension-TopInfoBar')?{clean:'onClean'}:{}}})}
            if(path.startsWith(base)&&fs.existsSync(path.slice(base.length)))return r.fulfill({path:path.slice(base.length)});
            if(path==='/api/extensions/discover')return r.fulfill({json:[{name:'quick-reply',type:'system'},...names.map(name=>({name,type:'local'}))]});
            if(path==='/api/extensions/delete'){if(rejectDelete)return r.fulfill({status:500,body:'simulation'});deletes++;return r.fulfill({body:'ok'})}
            return r.fulfill({contentType:'text/javascript',body:'export const unavailable=true;'});
        });
        await p.goto('https://slimmer.test/');
        await p.evaluate(async base=>{
            window.ctx={extensionSettings:{disabledExtensions:[]},saveSettingsDebounced(){},async saveSettings(){return true}};
            window.SillyTavern={getContext:()=>ctx};window.toastr={warning:msg=>{window.lastWarning=msg;if(msg.includes("500"))window.failureSeen=true},success:console.log,info:console.log,error:console.error};
            window.copies=[];Object.defineProperty(navigator,'clipboard',{value:{writeText:async t=>copies.push(t)}});
            localStorage.setItem('topBarPanelsState',JSON.stringify({sidebarVisible:true,connectionProfilesVisible:false}));
            const view=await import(base+'src/modules/perf-view.js');
            const settings=await import(base+'src/core/settings.js');window.prefs=settings.getSettings();
            prefs.showPerfOrb=true;
            view.syncOrb();
            window.manager=await import(base+'src/modules/plugin-manager.js');
        },base);
        await p.evaluate(()=>document.querySelector('#sts-perf-orb').click());
        await p.waitForTimeout(450);
        assert.equal(await p.evaluate(()=>copies.length),0);
        await p.evaluate(()=>{for(let i=0;i<6;i++)document.querySelector('#sts-perf-orb').click()});
        await p.waitForFunction(()=>copies.length>0);
        assert.equal(await p.evaluate(()=>copies.length),1);
        assert.ok(await p.evaluate(()=>copies[0].includes('ThemeA')));
        await p.evaluate(()=>{
            const script=(id,name)=>({id,name,type:'script',enabled:true,content:'script-body-not-rendered',data:{keep:1}});
            window.trees={
                global:[{type:'folder',id:'F',name:'常用脚本',enabled:false,scripts:[script('a','助手甲'),script('b','助手乙')]}],
                preset:[script('a','预设脚本')],character:[script('c','角色脚本')],
            };
            window.TavernHelper={
                getLoadedPresetName:()=> 'Demo',getCurrentCharacterId:()=> 'Sample.png',
                getScriptTrees:({type})=>structuredClone(trees[type]),
                updateScriptTreesWith:(fn,{type})=>trees[type]=fn(structuredClone(trees[type])),
            };
            return manager.openPluginManagerModal().then(()=>{});
        });
        const click=async name=>p.getByRole('button',{name,exact:true}).first().click();
        await click('开始扫描');
        await p.locator('.sts-pm-row').first().waitFor();
        assert.equal(await p.locator('.sts-pm-row').count(),10);
        const readonly=p.locator('.sts-pm-row').filter({hasText:'管家信息 · 只读'});
        assert.equal(await readonly.count(),1);
        assert.equal(await readonly.locator('input,button,select').count(),0);
        const builtin=p.locator('.sts-pm-row').filter({hasText:'quick-reply'});
        assert.equal(await builtin.count(),0);
        assert.deepEqual(await p.locator('.sts-pm-toggle').allTextContents(),['第三方拓展 (6)','酒馆助手脚本 (4)']);
        assert.equal(await p.getByText('全部插件/拓展',{exact:true}).count(),1);
        await p.getByLabel('选择 ThemeA',{exact:true}).check();
        await p.getByLabel('选择 助手甲',{exact:true}).check();
        await p.getByLabel('选择 助手乙',{exact:true}).check();
        assert.equal(await p.getByLabel('批量操作',{exact:true}).count(),1);
        await p.getByLabel('批量脚本操作').selectOption('delete');
        await click('取消');
        await p.getByLabel('批量脚本操作').selectOption('disable');
        await click('确认停用');
        await p.waitForFunction(()=>trees.global[0].scripts.every(s=>!s.enabled));
        assert.deepEqual(await p.evaluate(()=>[trees.preset[0].enabled,ctx.extensionSettings.disabledExtensions]),[true,[]]);
        await p.getByLabel('类型',{exact:true}).selectOption('酒馆助手脚本');
        assert.equal(await p.locator('.sts-pm-row').count(),4);
        assert.equal(await p.locator('.sts-pm-row input').count(),4);
        await p.getByLabel('选择本组当前显示的脚本').check();
        await p.getByLabel('批量脚本操作').selectOption('enable');
        await click('确认启用');
        await p.waitForFunction(()=>trees.global[0].scripts.every(s=>s.enabled));
        const scriptRow=p.locator('.sts-pm-row').filter({hasText:'助手甲'});
        assert.match(await scriptRow.innerText(),/文件夹已关闭/);
        assert.doesNotMatch(await p.locator('.sts-pm').textContent(),/script-body-not-rendered/);
        await scriptRow.getByText('停用',{exact:true}).click();
        await click('确认停用');
        await scriptRow.getByText('启用',{exact:true}).click();
        await click('确认启用');
        await scriptRow.getByText('删除',{exact:true}).click();
        await click('取消');
        await scriptRow.getByText('删除',{exact:true}).click();
        await click('确认删除');
        await scriptRow.waitFor({state:'detached'});
        assert.deepEqual(await p.evaluate(()=>[trees.global[0].enabled,trees.global[0].scripts.map(s=>s.id),
            trees.preset[0].enabled,trees.preset[0].data.keep,ctx.extensionSettings.disabledExtensions]),[false,['b'],true,1,[]]);
        await p.getByLabel('类型',{exact:true}).selectOption('');
        assert.equal(await p.getByText(/未测得/).count(),0);
        const header=p.locator('.sts-pm-header').first();
        const toggle=header.locator('.sts-pm-toggle');
        const box=await header.boundingBox();
        await header.click({position:{x:box.width-5,y:5}});
        assert.equal(await toggle.getAttribute('aria-expanded'),'false');
        assert.equal(await p.locator('.sts-pm-row').count(),3);
        await toggle.press('Enter');
        assert.equal(await p.locator('.sts-pm-row').count(),9);
        const search=p.getByPlaceholder('搜索插件或拓展');
        await search.fill('Demo');
        await p.getByLabel('选择本组当前显示的脚本').check();
        assert.equal(await p.locator('.sts-pm-row input:checked').count(),1);
        await search.fill('');
        assert.equal(await p.locator('.sts-pm-row input:checked').count(),0);
        await p.getByLabel('选择 预设脚本',{exact:true}).check();
        await p.getByLabel('选择 角色脚本',{exact:true}).check();
        await p.getByLabel('批量脚本操作').selectOption('delete');
        await click('确认删除');
        await p.waitForFunction(()=>!trees.preset.length && !trees.character.length);
        assert.deepEqual(await p.evaluate(()=>trees.global[0].scripts.map(s=>s.id)),['b']);
        assert.equal(deletes,0);
        const topInfo=p.locator('.sts-pm-row').filter({hasText:'Extension-TopInfoBar'});
        const helper=p.locator('.sts-pm-row').filter({hasText:'JS-Slash-Runner'});
        assert.equal(await helper.getByText(/原生清理|清理配置/).count(),0);
        await p.evaluate(()=>{
            const native=document.createElement('div');
            native.className='extensions_info';
            native.innerHTML='<div class="extension_block"><button class="btn_clean" data-name="/Extension-TopInfoBar"></button></div>';
            native.querySelector('button').onclick=()=>{window.broomClicked=true;native.remove();return false};
            document.body.append(native);
        });
        await topInfo.getByText(/原生清理/).click();
        await p.waitForFunction(()=>window.broomClicked);
        assert.ok(await p.evaluate(()=>localStorage.getItem('topBarPanelsState')));
        await topInfo.getByText('停用',{exact:true}).click();
        await click('确认停用');
        await p.waitForFunction(()=>window.lastWarning?.includes('toggle-rejected'));
        assert.deepEqual(await p.evaluate(()=>ctx.extensionSettings.disabledExtensions),['third-party/External']);
        nativeTop=false;
        await click('重新扫描');
        await topInfo.locator('summary').click();
        assert.match(await topInfo.innerText(),/仅允许清理 topBarPanelsState/);
        assert.doesNotMatch(await topInfo.innerText(),/sidebarVisible/);
        for (const width of [320,375,430,1024]){
            await p.setViewportSize({width,height:720});
            const spill=await p.evaluate(()=>[...document.querySelectorAll('.sts-pm,.sts-pm-bar,.sts-modal-body,.sts-modal-footer')].filter(el=>el.scrollWidth>el.clientWidth+2).map(e=>e.className));
            console.log(width,spill);
            assert.equal(spill.length,0);
        }
        const topId='third-party/Extension-TopInfoBar';
        const saved=await p.evaluate(async id=>{
            const mod=await import('/scripts/extensions.js');
            mod.extensionNames.splice(mod.extensionNames.indexOf(id),1);
            ctx.extensionSettings.unknownExample={priv:'not-to-display'};
            toastr.error=message=>{window.residueError=message};
            localStorage.setItem('leftover-example','not-to-display');
            return localStorage.getItem('topBarPanelsState');
        },topId);
        names.splice(names.indexOf(topId),1);
        await click('卸载残留');
        await p.getByText(/可清理 1 项/).waitFor();
        await p.getByText(/酒馆设置 · 只读/).click();
        await p.getByText('unknownExample').waitFor();
        await p.getByText(/浏览器本地存储 · 只读/).click();
        await p.getByText('leftover-example').waitFor();
        await p.setViewportSize({width:320,height:720});
        assert.equal(await p.locator('.sts-pm').evaluate(el=>el.scrollWidth>el.clientWidth+2),false);
        await p.setViewportSize({width:1024,height:720});
        assert.doesNotMatch(await p.locator('.sts-pm').innerText(),/not-to-display/);
        await click('清理残留');
        await click('取消');
        assert.equal(await p.evaluate(()=>localStorage.getItem('topBarPanelsState')),saved);
        await click('清理残留');
        names.push(topId);
        await click('确认清理残留');
        await p.waitForFunction(()=>window.residueError?.includes('数据已变化'));
        assert.equal(await p.evaluate(()=>localStorage.getItem('topBarPanelsState')),saved);
        names.pop();
        await click('清理残留');
        await click('确认清理残留');
        await p.getByText(/可清理 0 项/).waitFor();
        assert.equal(await p.evaluate(()=>localStorage.getItem('topBarPanelsState')),null);
        assert.equal(await p.evaluate(()=>localStorage.getItem('leftover-example')),'not-to-display');
        names.push(topId);
        await p.evaluate(async ([id,value])=>{
            (await import('/scripts/extensions.js')).extensionNames.push(id);
            localStorage.setItem('topBarPanelsState',value);
        },[topId,saved]);
        await click('插件分组管理');
        await click('扫描分组');
        assert.equal(await readonly.count(),0);
        assert.equal(await p.locator('.sts-pm-row').filter({hasText:'助手乙'}).count(),0);
        await p.locator('.sts-pm-section').filter({hasText:'ThemeA'}).getByText('保护本组',{exact:false}).first().click();
        assert.ok(await p.evaluate(()=>prefs.pluginLocks.includes('third-party/ThemeA')));
        await click('自定义分组');
        await click('＋ 新建分组');
        await p.getByPlaceholder('分组名称').fill('常用');
        await click('保存分组');
        await p.getByLabel('选择 ThemeA',{exact:true}).check();
        await p.getByLabel('移动分组').selectOption({label:'常用'});
        await click('重新扫描');
        await p.locator('.sts-pm-row').first().waitFor();
        assert.ok(await p.evaluate(()=>prefs.pluginGroups[0].plugins.includes('third-party/ThemeA')));
        await p.evaluate(()=>{document.body.insertAdjacentHTML('beforeend','<div class=extensions_info><div class=extension_block><button class=btn_clean data-name="/Native"></button></div></div>');document.querySelector('.btn_clean').onclick=()=>window.broom=true;});
        await click('🧹 原生清理');await p.waitForFunction(()=>window.broom);
        await click('全部插件/拓展');
        await p.locator('.sts-pm-row').filter({hasText:'Native'}).getByText('卸载',{exact:true}).click();
        assert.equal(await p.getByLabel(/同时清理以下项目/).count(),0);
        await click('确认卸载');
        await p.waitForFunction(()=>window.nativeDelete);
        assert.deepEqual(await p.evaluate(()=>nativeDelete),{name:'third-party/Native',clean:false});
        await p.waitForTimeout(100);
        const unlock=p.locator('.sts-pm-row').filter({hasText:'Extension-TopInfoBar'}).getByText('已保护 · 解锁');
        if(await unlock.count())await unlock.click();
        // A simulated HTTP 500 must leave the original configuration intact.
        rejectDelete=true;
        await p.locator('.sts-pm-row').filter({hasText:'Extension-TopInfoBar'}).getByText('卸载').click();
        await p.getByLabel(/同时清理以下项目/).check();
        await click('确认卸载');
        await p.waitForFunction(()=>window.failureSeen);
        await p.waitForTimeout(100);
        assert.ok(await p.evaluate(()=>localStorage.getItem('topBarPanelsState')));
        rejectDelete=false;
        await p.getByLabel('选择本组当前显示的插件').check();
        await p.getByLabel('批量操作').selectOption('clean');
        await click('确认清理数据');
        await p.waitForFunction(()=>!localStorage.getItem('topBarPanelsState'));
        await p.waitForTimeout(100);
        await click('分组排查');
        await p.locator('.sts-group-check textarea').fill('消息卡顿');
        await click('我已了解，选择插件');
        await p.locator('.sts-group-options').waitFor();
        assert.ok(!(await p.locator('.sts-group-options').innerText()).includes('ThemeA'));
        assert.deepEqual(errors,[]);assert.equal(deletes,0);
        await click('返回管理');
        await p.getByLabel('选择本组当前显示的插件').check();
        await p.getByLabel('批量操作').selectOption('uninstall');
        await p.getByText('已选 5 项 · 可执行 3 项 · 跳过 2 项',{exact:true}).waitFor();
        await click('取消');
        assert.equal(deletes,0);
        await p.getByLabel('批量操作').selectOption('uninstall');
        await click('确认卸载');
        await p.getByRole('button',{name:'刷新酒馆'}).waitFor();
        assert.equal(deletes,3);
        assert.deepEqual(errors,[]);
        console.log('UI checks passed');
    }finally{await b.close()}
})().catch(e=>{console.error(e);process.exitCode=1})
