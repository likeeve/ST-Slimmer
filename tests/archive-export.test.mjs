import test from 'node:test';
import assert from 'node:assert/strict';
import { crc32 } from 'node:zlib';
import { buildArchiveExport } from '../src/core/archive-export.js';

const solo = { charName: '角色', avatar: 'abc.png', chatId: '周末', isGroup: false };
const group = { charName: '../测试', chatId: '周末', isGroup: true };
const raw = '{"chat_metadata": { "note": 1 }}\r\n{"mes":"原始文本🌙","extra":{"custom":true}}';

test('单档仅调用酒馆原生导出，保留换行、空格和未知字段', async t => {
    const requests = [];
    t.mock.method(globalThis, 'fetch', async (url, opts) => {
        requests.push([url, JSON.parse(opts.body)]);
        return Response.json({ result: raw });
    });
    const { file, count } = await buildArchiveExport([solo]);
    assert.deepEqual(requests, [['/api/chats/export', {
        is_group: false, avatar_url: 'abc.png', file: '周末.jsonl', exportfilename: '周末.jsonl', format: 'jsonl',
    }]]);
    assert.equal(count, 1);
    assert.equal(file.name, '角色_周末.jsonl');
    assert.equal(await file.blob.text(), raw);
});

test('混合批量导出串行取数，重名不覆盖，跨块表情、CRC 和失败清单正确', async t => {
    const long = '{"mes":"' + 'x'.repeat(262144 - 9) + '🌙"}\n';
    let inflight = 0;
    const calls = [];
    t.mock.method(globalThis, 'fetch', async (url, opts) => {
        assert.equal(url, '/api/chats/export');
        const request = JSON.parse(opts.body);
        calls.push(request);
        assert.equal(++inflight, 1);
        await new Promise(resolve => setImmediate(resolve));
        inflight--;
        if (request.file === 'missing.jsonl') return new Response('', { status: 404 });
        return Response.json({ result: request.is_group ? long : raw });
    });
    const missing = { ...solo, chatId: 'missing' };
    const { file, count, failures } = await buildArchiveExport([solo, missing, solo, group]);
    assert.equal(count, 3);
    assert.equal(failures[0].item, missing);
    assert.equal(calls[3].is_group, true);
    assert.ok(!('avatar_url' in calls[3]));
    const bytes = Buffer.from(await file.blob.arrayBuffer());
    let pos = 0;
    const names = new Set();
    for (const expected of [raw, raw, long]) {
        const start = pos + 30 + bytes.readUInt16LE(pos + 26);
        const name = bytes.toString('utf8', pos + 30, start);
        assert.match(name, /^(角色|群聊)_[^/]+\/\d+_周末\.jsonl$/);
        names.add(name);
        const content = bytes.subarray(start, start + bytes.readUInt32LE(pos + 18));
        assert.equal(content.toString(), expected);
        assert.equal(crc32(content), bytes.readUInt32LE(pos + 14));
        pos = start + content.length;
    }
    assert.equal(names.size, 3);
    assert.equal(bytes.readUInt32LE(bytes.length - 6), pos);
});

test('无有效响应时不生成空包', async t => {
    t.mock.method(globalThis, 'fetch', async () => Response.json({ result: '' }));
    const result = await buildArchiveExport([solo, group]);
    assert.equal(result.file, undefined);
    assert.equal(result.failures.length, 2);
});

test('关闭时中止正在进行的请求并停止下一份导出', async t => {
    const controller = new AbortController();
    let calls = 0;
    let aborted = false;
    t.mock.method(globalThis, 'fetch', async (url, { signal }) => {
        calls++;
        controller.abort();
        aborted = signal.aborted;
        throw new Error('已取消');
    });
    assert.equal(await buildArchiveExport([solo, group], controller.signal), null);
    assert.ok(aborted);
    assert.equal(calls, 1);
});
