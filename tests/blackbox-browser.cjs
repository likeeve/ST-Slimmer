// Only run against a disposable, empty ST 1.20.1 copy on loopback with ST-Slimmer installed.
const {chromium}=require('playwright');
const assert=require('node:assert/strict');
const base='/scripts/extensions/third-party/ST-Slimmer/src/core/';
const origin='http://127.0.0.1:18376';
module.exports=async function run(){
    const browser=await chromium.launch({channel:process.env.BROWSER_CHANNEL || 'msedge'});
    try {
        const p=await browser.newPage({serviceWorkers:'block'});
        p.setDefaultTimeout(15000);
        const external=[], requests=[];
        await p.route('**/*',async route=>{
            const u=new URL(route.request().url());
            if(u.origin!==origin){external.push(u.protocol);return route.abort();}
            if(u.pathname==='/api/settings/get'){
                const response=await route.fetch(), json=await response.json(), settings=JSON.parse(json.settings);
                settings.firstRun=false;
                settings.extension_settings['ST-Slimmer']={settingsResetVersion:1,guideSeenVersion:999,performanceEnabled:true,showPerfOrb:false};
                json.settings=JSON.stringify(settings);
                return route.fulfill({response,json});
            }
            requests.push(u.pathname);
            return route.continue();
        });
        await p.addInitScript(()=>{
            window.copies=[];
            Object.defineProperty(navigator,'clipboard',{configurable:true,value:{writeText:async text=>copies.push(text)}});
        });
        async function ready(){
            await p.waitForSelector('#sts-open-dashboard-btn',{state:'attached'});
            await p.evaluate(async path=>{window.perfBox=await import(path+'performance.js');},base);
            await p.waitForFunction(()=>perfBox.monitoring());
            await p.waitForTimeout(2100);
        }
        const toggle=key=>p.locator('[data-sts-key="'+key+'"]').evaluate(el=>el.click());
        const orb=p.locator('#sts-perf-orb'), bubble=p.locator('.sts-report-bubble');
        const recovery=p.getByText('上次酒馆可能发生了卡死',{exact:true});
        await p.goto(origin); await ready();
        assert.equal(await orb.count(),0);
        await p.evaluate(()=>{
            const mods=SillyTavern.getContext().extensionSettings;
            mods.disabledExtensions.push(...Array.from({length:500},(_,i)=>'third-party/Fake'+i));
            window.TavernHelper={getScriptTrees:()=>[{name:'Demo https://secret.invalid/x',enabled:true,content:'PRIVATE_BODY'}]};
            window.burst=()=>{for(let i=0;i<1000;i++)dispatchEvent(new ErrorEvent('error',{message:'PRIVATE_MSG',filename:location.origin+'/scripts/extensions/third-party/Demo/x.js?PRIVATE_QUERY',lineno:i+1}));};
        });
        const cdp=await p.context().newCDPSession(p);
        await cdp.send('Performance.enable');
        async function measure(){
            await cdp.send('HeapProfiler.collectGarbage');
            const {metrics}=await cdp.send('Performance.getMetrics');
            const get=name=>metrics.find(m=>m.name===name).value;
            return [get('TaskDuration')*1000,get('JSHeapUsedSize')/1024];
        }
        if(process.env.BOX_QUICK) await p.evaluate(()=>burst());
        else for(const enabled of [false,true]){
            await toggle('performanceEnabled');
            assert.equal(await p.evaluate(()=>perfBox.monitoring()),enabled);
            await p.waitForTimeout(1500);
            const before=await measure();
            await p.waitForTimeout(10000);
            const idle=await measure();
            await p.evaluate(async()=>{for(let i=0;i<100;i++){burst();await new Promise(r=>setTimeout(r,100));}});
            const end=await measure();
            console.log({enabled,idleTaskMs:idle[0]-before[0],loadTaskMs:end[0]-idle[0],heapKiB:[before[1],idle[1],end[1]]});
        }
        assert.equal(await p.evaluate(()=>perfBox.session.errors.size),20);
        assert.equal(await orb.count(),0);
        await toggle('showPerfOrb');
        requests.length=external.length=0;
        await orb.click(); assert.match(await bubble.innerText(),/再点一下/);
        assert.equal(await p.evaluate(()=>copies.length),0);
        await orb.click(); await p.waitForFunction(()=>copies.length===1);
        await orb.dblclick(); assert.equal(await p.evaluate(()=>copies.length),1);
        assert.match(await bubble.innerText(),/已复制/);
        await p.keyboard.press('Escape'); await orb.dblclick();
        await p.waitForFunction(()=>copies.length===2);
        const report=await p.evaluate(()=>copies[1]);
        assert.match(report,/Demo\/x.js/); assert.match(report,/地址已隐藏/);
        assert.doesNotMatch(report,/PRIVATE_|secret.invalid/);
        await p.keyboard.press('Escape');
        await p.evaluate(()=>{navigator.clipboard.writeText=async()=>{throw Error('denied')};document.execCommand=()=>{throw Error('denied')};});
        await orb.dblclick();
        await p.getByText('选中并复制',{exact:true}).click();
        assert.match(await p.locator('#sts-perf-report textarea').inputValue(),/运行诊断/);
        assert.equal(await p.getByText('已选中，请使用系统复制功能').count(),1);
        console.log('report requests',external,requests);
        assert.equal(external.length,0);
        assert.ok(requests.every(path=>path.startsWith('/scripts/') && path.endsWith('.js')));
        // Force writes on synthetic data to measure serialization and synchronous
        // sessionStorage calls separately from the normal 10-second throttle.
        console.log('checkpoint batches',await p.evaluate(async path=>{
            const {markHistoryDirty,checkpoint}=await import(path+'perf-history.js');
            const data=perfBox.newSession();
            data.events=Array.from({length:100},(_,at)=>({at,duration:150,label:'测'.repeat(350)}));
            data.actions=data.events.slice(-8);
            const times=[];
            for(let j=0;j<5;j++){
                const start=performance.now();
                for(let i=0;i<200;i++){
                    data.actions[7].at=i*1000;
                    markHistoryDirty();
                    checkpoint(data,performance.now(),true);
                }
                times.push((performance.now()-start)/200);
            }
            return {msPerWrite:times,length:sessionStorage.st_slimmer_perf_v1.length};
        },base));
        await p.reload(); await ready(); assert.equal(await recovery.count(),0); console.log("ordinary refresh passed");
        await p.waitForFunction(()=>!perfBox.loadStats().phase,null,{timeout:70000});
        await p.evaluate(()=>{setTimeout(()=>{const until=performance.now()+950;while(performance.now()<until){}},50);});
        await p.waitForTimeout(1500);
        console.log('after long task',await p.evaluate(()=>[perfBox.loadStats().state,perfBox.session.events.slice(-3)]));
        await p.waitForFunction(()=>sessionStorage.st_slimmer_stall_token);
        assert.equal(await orb.count(),0);
        await p.evaluate(()=>{Object.defineProperty(document,'hidden',{configurable:true,value:true});document.dispatchEvent(new Event('visibilitychange'));});
        assert.equal(await p.evaluate(()=>sessionStorage.st_slimmer_stall_token),undefined);
        await p.waitForFunction(()=>perfBox.session.start===null);
        assert.equal(p.workers().filter(w=>w.url().includes('stall-worker')).length,0);
        await p.evaluate(()=>{delete document.hidden;document.dispatchEvent(new Event('visibilitychange'));});
        // Simulate lost heartbeats and a hard reload without pagehide. Real module
        // worker, clock and IndexedDB receipt, without freezing the browser for 15s.
        await p.evaluate(async path=>{
            const w=new Worker(path+'stall-worker.js',{type:'module'});
            const token='isolated-test';
            await new Promise(resolve=>{w.onmessage=e=>{if(e.data==='done')resolve();};w.postMessage(token);});
            w.terminate();
            sessionStorage.st_slimmer_stall_token=token;
        },base);
        await p.reload(); await ready(); await recovery.waitFor();
        await p.getByText('暂时不用',{exact:true}).click();
        await p.waitForTimeout(2100); assert.equal(await recovery.count(),0);
        await p.reload(); await ready(); assert.equal(await recovery.count(),0); console.log("ordinary refresh passed");
        console.log('blackbox browser passed');
    } finally {await browser.close();}
};

if(require.main===module){
    assert.equal(process.argv[2],'--empty-test-copy','Requires a disposable test server on 127.0.0.1:18376');
    module.exports();
}
