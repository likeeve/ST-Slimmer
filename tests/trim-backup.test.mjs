import test from 'node:test';
import assert from 'node:assert/strict';
import { crc32 } from 'node:zlib';
import { getSettings } from '../src/core/settings.js';
import { runAutoSlidingTrimIfNeeded } from '../src/modules/chat-slimmer.js';
import { buildTrimBackup, chatStamp, jsonlBytes } from '../src/core/trim-backup.js';
import { commitTrimToActiveChat, liveStamp, planChatMessagesTrim, readTrimBackup, trimSavedChatFile } from '../src/modules/chat-slimmer.js';

const target = { uid: 'a', charName: '角色', avatar: 'c.png', chatId: '记录' };
const header = { chat_metadata: { integrity: 'v1' }, user_name: 'User' };
const rows = () => [{ is_user: false, mes: '<think>草稿</think>内容', extra: { cache: 1 } }, { is_user: true, mes: '保留\n换行' }];
const decode = blob => blob.text().then(s => s.trimEnd().split('\n').map(line => JSON.parse(line)));

test('跨块中文 JSONL 和 ZIP 解包后逐楼还原，校验码和目录偏移正确', async () => {
    const messages = Array.from({ length: 700 }, (_, i) => ({ mes: i + '剧情🌙\n'.repeat(200) }));
    const source = { messages, header };
    const single = await buildTrimBackup([target], async () => source);
    assert.deepEqual(await decode(single.blob), [header, ...messages]);
    const batch = await buildTrimBackup([target, { ...target, uid: 'b' }], async () => source);
    const zip = Buffer.from(await batch.blob.arrayBuffer());
    let offset = 0;
    let cd = zip.readUInt32LE(zip.length - 6);
    for (let i = 0; i < 2; i++) {
        assert.equal(zip.readUInt32LE(cd + 42), offset);
        const start = offset + 30 + zip.readUInt16LE(offset + 26);
        const end = start + zip.readUInt32LE(offset + 18);
        const bytes = zip.subarray(start, end);
        assert.equal(crc32(bytes), zip.readUInt32LE(offset + 14));
        assert.equal(crc32(bytes), zip.readUInt32LE(cd + 16));
        assert.deepEqual(await decode(new Blob([bytes])), [header, ...messages]);
        cd += 46 + zip.readUInt16LE(cd + 28);
        offset = end;
    }
    assert.equal(offset, zip.readUInt32LE(zip.length - 6));
    assert.equal(cd, zip.length - 22);
    assert.ok(chatStamp(messages).length < 64);
});

test('自动裁剪保留最近窗口，关闭时不改动，连续触发不重复保存', async t => {
    const ctx = active(t);
    ctx.extensionSettings = {};
    ctx.chat = [rows()[0], rows()[0]];
    let saves = 0;
    ctx.saveChat = async () => { saves++; };
    const settings = getSettings();
    settings.autoTrimKeepFloors = 1;
    settings.autoTrimGlobalEnabled = false;
    await runAutoSlidingTrimIfNeeded();
    assert.equal(saves, 0);
    settings.autoTrimGlobalEnabled = true;
    await runAutoSlidingTrimIfNeeded();
    await runAutoSlidingTrimIfNeeded();
    assert.equal(saves, 1);
    assert.equal(ctx.chat[0].mes, '内容');
    assert.deepEqual(ctx.chat[1], rows()[0]);
});

function active(t) {
    const ctx = {
        characterId: 0, characters: [{ name: target.charName, avatar: target.avatar }],
        chatId: target.chatId, chat: rows(), chatMetadata: { ...header.chat_metadata, more: '实时' },
        saveChat: async () => {}, isGenerating: () => false,
    };
    globalThis.SillyTavern = { getContext: () => ctx };
    t.after(() => { delete globalThis.SillyTavern; });
    return ctx;
}

test('单档 JSONL 包含原档头、最新元数据及内存中尚未落盘的原文', async t => {
    const ctx = active(t);
    ctx.chat[1].mes = '新内容';
    t.mock.method(globalThis, 'fetch', async () => Response.json([header, ...rows()]));
    const backup = await buildTrimBackup([target], item => readTrimBackup(item, liveStamp(ctx)));
    assert.match(backup.name, /\.jsonl$/);
    assert.deepEqual(await decode(backup.blob), [{ ...header, chat_metadata: ctx.chatMetadata }, ...ctx.chat]);
    assert.equal(backup.guards.get('a').version, liveStamp(ctx));
    assert.deepEqual(await decode(new Blob([jsonlBytes({ messages: rows() })])), rows());
});

test('同名存档打包后路径互异，读取失败单独记录且没有写入许可', async () => {
    const targets = [target, { ...target, uid: 'b' }, { ...target, uid: 'c' }];
    const backup = await buildTrimBackup(targets, async item => {
        if (item.uid === 'b') throw new Error('不可读');
        return { messages: rows(), guard: { version: item.uid } };
    });
    assert.deepEqual([...backup.guards.keys()], ['a', 'c']);
    assert.equal(backup.errors.get('b'), '不可读');
    const bytes = Buffer.from(await backup.blob.arrayBuffer());
    assert.equal(bytes.readUInt16LE(bytes.length - 12), 2);
    assert.match(bytes.toString(), /1_角色_记录/);
    assert.match(bytes.toString(), /3_角色_记录/);
    await assert.rejects(buildTrimBackup([target], async () => { throw new Error('不可读'); }), /不可读/);
});

test('备份取消后停止取数且不返回待执行任务', async () => {
    let calls = 0;
    const backup = await buildTrimBackup([target, target], async () => {
        calls++;
        return { messages: rows() };
    }, null, () => calls > 0);
    assert.equal(backup, null);
    assert.equal(calls, 1);
});

test('预览后原地改字段、增楼、变更版本、切换聊天或元数据均阻止写入', async t => {
    const ctx = active(t);
    let writes = 0;
    ctx.saveChat = async () => { writes++; };
    for (const change of [
        () => ctx.chat[0].extra.cache++,
        () => ctx.chat.push({ mes: 'later' }),
        () => { ctx.chat[1].swipes = ['new']; },
        () => { ctx.chatMetadata.integrity = 'v2'; },
        () => { ctx.chatId = 'another'; },
    ]) {
        ctx.chat = rows();
        const plan = planChatMessagesTrim(ctx.chat);
        const guard = { target, version: liveStamp(ctx) };
        change();
        await assert.rejects(commitTrimToActiveChat(plan, guard), /重新预览/);
        assert.equal(ctx.chat[0].mes, rows()[0].mes);
    }
    assert.equal(writes, 0);
});

test('保存被拒绝或抛错时恢复原楼层与对象引用，保留等待期间的新修改', async t => {
    const ctx = active(t);
    const first = ctx.chat[0];
    for (const result of [false, { error: 'fail' }, null]) {
        ctx.saveChat = async () => {
            if (!result && result !== false) throw new Error('network');
            return result;
        };
        await assert.rejects(commitTrimToActiveChat(planChatMessagesTrim(ctx.chat)), /保存未确认/);
        assert.equal(first, ctx.chat[0]);
        assert.deepEqual(ctx.chat, rows());
    }
    ctx.saveChat = async () => { ctx.chat[0].mes = '新编辑'; return false; };
    await assert.rejects(commitTrimToActiveChat(planChatMessagesTrim(ctx.chat)));
    assert.equal(first.mes, '新编辑');
});

test('当前会话下载备份后磁盘版本改变时拒绝覆盖', async t => {
    const ctx = active(t);
    let reads = 0;
    t.mock.method(globalThis, 'fetch', async () => Response.json([{ ...header, update: ++reads }, ...rows()]));
    const { guard } = await readTrimBackup(target);
    await assert.rejects(trimSavedChatFile(target, {}, undefined, guard), /重新预览/);
    assert.deepEqual(ctx.chat, rows());
});

test('历史档在预览后或二次读取时变化都不保存，群聊和单聊一致', async t => {
    let reads = 0;
    let writes = 0;
    t.mock.method(globalThis, 'fetch', async url => {
        if (url.endsWith('/save')) writes++;
        return Response.json([header, ...rows(), { mes: String(++reads) }]);
    });
    for (const isGroup of [true, false]) {
        const item = { ...target, isGroup };
        const guard = { version: chatStamp(rows(), header) };
        await assert.rejects(trimSavedChatFile(item, {}, undefined, guard), /重新预览/);
        await assert.rejects(trimSavedChatFile(item, {}), /重新预览/);
    }
    assert.equal(writes, 0);
});

test('按写入内容的 UTF-8 字节数汇总，保存请求不强制覆盖', async t => {
    let payload;
    const original = [header, ...rows()];
    t.mock.method(globalThis, 'fetch', async (url, opts) => {
        if (url.endsWith('/get')) return Response.json(original);
        payload = JSON.parse(opts.body);
        return Response.json({ ok: true });
    });
    const result = await trimSavedChatFile(target, {});
    assert.equal(payload.force, undefined);
    assert.equal(result.savedBytes, Buffer.byteLength(JSON.stringify(original)) - Buffer.byteLength(JSON.stringify(payload.chat)));
});
