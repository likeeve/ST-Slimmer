// node --expose-gc tests/doctor-load.mjs。独立进程内只使用模拟源码与模拟存储。
import assert from 'node:assert/strict';
import { scanInstalledPluginStorageOwnership as scan } from '../src/modules/plugin-doctor.js';

const list = Array.from({length:50}, (_,i) => ({
    rawName: 'third-party/test' + i, manifestPath: 'third-party/test' + i,
    version: '1', jsEntry: 'index.js', isThirdParty: true,
}));
let reads = 0, writes = 0, cache = '', loads = 0;
Object.defineProperty(globalThis, 'localStorage', { configurable: true, value: {
    getItem() { reads++; return cache; }, setItem(key, value) { writes++; cache = value; },
}});
globalThis.fetch = async url => {
    loads++;
    const name = url.split('/').at(-2);
    const source = "localStorage.setItem('setting_for_extension_" + name + "', 1);\n" +
        'const pad = "' + name + 'x'.repeat(160000) + '";';
    return { ok: true, text: async () => source };
};
const collect = async () => {
    for (let i=0; i<3; i++) {
        await new Promise(resolve => setImmediate(resolve));
        global.gc();
    }
    return process.memoryUsage().heapUsed;
};
const first = await collect();
const start = performance.now();
await Promise.all([scan(list),scan(list)]);
const elapsed = Math.round(performance.now()-start);
const retained = await collect();
const cold = {loads,reads,writes};
for (let i=0; i<100; i++) await scan(list);
const end = await collect();
console.log({cold,elapsedMs:elapsed,after100:{loads,reads,writes},
    heapChangeKiB: Math.round((retained-first)/1024), warmChangeKiB:Math.round((end-retained)/1024)});
assert.equal(loads,list.length);
assert.equal(writes,1);
