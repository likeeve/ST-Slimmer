import assert from 'node:assert/strict';
import test from 'node:test';
import { readScanSnapshot, writeScanSnapshot, deleteScanSnapshot } from '../src/core/scan-store.js';

test('session snapshots use shared memory without opening IndexedDB or leaking mutations', async t => {
    let opens = 0;
    const original = Object.getOwnPropertyDescriptor(globalThis, 'indexedDB');
    Object.defineProperty(globalThis, 'indexedDB', {
        configurable: true,
        value: { open() { opens++; throw Error('unexpected database access'); } },
    });
    t.after(() => {
        if (original) Object.defineProperty(globalThis, 'indexedDB', original);
        else delete globalThis.indexedDB;
    });
    const options = { memoryOnly: true };
    const input = { issues: [{ key: '1:0' }] };
    assert.equal(await readScanSnapshot('session', options), null);
    assert.equal(await writeScanSnapshot('session', input, options), true);
    input.issues.length = 0;
    const first = await readScanSnapshot('session', options);
    assert.equal(first.data.issues.length, 1);
    first.data.issues[0].key = 'changed';
    assert.equal((await readScanSnapshot('session', options)).data.issues[0].key, '1:0');
    await deleteScanSnapshot('session', options);
    assert.equal(await readScanSnapshot('session', options), null);
    assert.equal(opens, 0);
});
