import test from 'node:test';
import assert from 'node:assert/strict';
import { writeScanSnapshot, readScanSnapshot } from '../src/core/scan-store.js';
import { hydrateDashboardSnapshots, syncArchiveSnapshotAfterMutation } from '../src/modules/dashboard.js';

test('archive hydration indexes each group once and picks up changes on the next pass', async t => {
    const ids = Array.from({ length: 1000 }, (_, i) => 'chat-' + i);
    let reads = 0;
    const chats = ids.map(id => id + '.jsonl');
    const group = { id: 'a', get chats() { reads++; return chats; }, chat_id: chats[0], name: 'A' };
    const ctx = { characters: [], groups: [group, { id: 'b' }, { id: 'c', chats: [] }] };
    globalThis.SillyTavern = { getContext: () => ctx };
    t.after(() => delete globalThis.SillyTavern);
    const archives = ids.map(chatId => ({ chatId, isGroup: true, groupId: 'a' }));
    for (const groupId of ['b', 'c', 'removed']) archives.push({ groupId, chatId: ids[0], isGroup: true });
    await writeScanSnapshot('archives_v1', { archives }, { memoryOnly: true });
    async function hydrate() {
        await hydrateDashboardSnapshots();
        syncArchiveSnapshotAfterMutation();
        return (await readScanSnapshot('archives_v1', { memoryOnly: true })).data.archives;
    }
    const first = await hydrate();
    assert.equal(reads, 1);
    assert.equal(first.length, 1001);
    assert.equal(first.at(-1).groupId, 'b');
    assert.equal(first[0].isCurrentOfOwner, true);
    assert.equal(first[1].isCurrentOfOwner, false);
    chats.shift();
    group.chat_id = chats[0];
    group.name = 'renamed';
    const second = await hydrate();
    assert.equal(reads, 2);
    assert.equal(second.length, 1000);
    assert.equal(second[0].chatId, ids[1]);
    assert.equal(second[0].isCurrentOfOwner, true);
    assert.equal(second[0].charName, 'renamed');
});
