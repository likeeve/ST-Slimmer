import test from 'node:test';
import assert from 'node:assert/strict';
import { detectCapabilitiesFromSource, detectModuleCapabilities, readExtCapabilityCacheItems } from '../src/modules/plugin-doctor.js';
import { EXT_CAPABILITY_SCHEMA_VER } from '../src/core/plugin-capability-cache.js';

const detect = (src, isThScript = false) => detectCapabilitiesFromSource(src, { isThScript }).capabilities;

test('ordinary chat editing, navigation and single deletions are not cleanup tools', () => {
    for (const src of [
        'show(msg.swipes.length); saveChatConditional()',
        'function trimChat() { if (msg.swipes.length === 1) saveChat() }',
        'chat.splice(i, 1, edited); saveChatDebounced()',
        'message.swipes = [reply]; saveChat()',
        'fetch("/api/chats/delete")',
        'deleteChatMessages(range); setChatMessages(messages)',
        'function exportChatSettings(){ctx.chat.map(render)}; a.download = "settings.txt"',
        'eventSource.on(event_types.CHARACTER_DELETED, () => removeCache(world_info))',
        'const events = [CHARACTER_DELETED]; deleteWorldbook(name)',
        'fetch("/api/characters/delete"); fetch("/api/presets/delete"); fetch("/api/themes/delete")',
        'document.querySelector("#world_import_file"); $("#import_regex"); $("#character_import_file")',
        'fetch("/api/data-maid/status")',
    ]) assert.deepEqual(detect(src, true), [], src);
});

test('purpose and matching operation must occur together', () => {
    assert.deepEqual(detect('function cleanChat() {}'), []);
    assert.deepEqual(detect('const title = "聊天记录裁剪";' + 'x();'.repeat(300) + 'chat.splice(0,n);saveChat()'), []);
    assert.deepEqual(detect('function exportChat(){return ctx.chat}\n/*__STS_WINDOW_SPLIT__*/\na.download="logs.txt"'), []);
    assert.deepEqual(detect('const title="预设合并"; $("#openai_preset_import_file").val("")'), []);
});

test('recognizes specific cleanup, export and interception code', () => {
    for (const [id, src] of [
        ['chat_slim', 'function trimChat(){ chat.splice(0,count); saveChat() }'],
        ['chat_slim', 'function trimChatHistory(){ chat.splice(0,count); saveChat() }'],
        ['chat_export', 'const exportChatToTxt = () => download(getContext().chat, "chat.txt");'],
        ['character_manage', 'function batchDeleteCharacters(){fetch("/api/characters/delete")}'],
        ['chat_slim', 'const title="清理未选回复"; msg.swipes.length = 1; saveChatConditional()'],
        ['chat_slim', 'function bulkDeleteChats(){fetch("/api/chats/group/delete")}'],
        ['chat_export', 'function exportChat(){const messages = ctx.chat; a.download="chat.md"}'],
        ['worldbook_manage', 'eventSource.on(event_types.CHARACTER_DELETED, id => deleteWorldbook(id))'],
        ['worldbook_manage', 'function cleanOrphans(){confirm("清理孤立世界书"); deleteWorldInfo(book)}'],
        ['character_manage', 'function bulkDeleteCharacters(){fetch("/api/characters/delete")}'],
        ['preset_manage', 'function mergePresets(){ $("#openai_preset_import_file").on("change", e=>e.preventDefault()) }'],
        ['regex_manage', 'const label="正则去重"; $("#import_regex").on("change", e=>e.stopImmediatePropagation())'],
        ['theme_manage', 'function cleanupThemes(){fetch("/api/themes/delete")}'],
        ['storage_clean', 'const label="闲置背景"; fetch("/api/backgrounds/all"); fetch("/api/backgrounds/delete")'],
    ]) assert.deepEqual(detect(src), [id], src);
    assert.deepEqual(detect('function pruneMessages(){deleteChatMessages(range)}', true), ['chat_slim']);
});

test('worldbook cleanup follows a named deletion handler, not unrelated nearby helpers', () => {
    const gap = 'render();'.repeat(200);
    const subscribe = 'eventSource.on(event_types.CHARACTER_DELETED, onDelete);';
    const helper = 'async function removeLinkedFile(name) { await fetch("/api/worldinfo/delete", opts); }';
    const handler = 'async function onDelete(id) { if (id) { await removeLinkedFile(id); } }';
    assert.deepEqual(detect([helper, handler, subscribe].join(gap)), ['worldbook_manage']);
    assert.deepEqual(detect(subscribe + helper + 'function onDelete(id) { clearCache(id); }'), []);
    assert.deepEqual(detect(subscribe + handler + 'function removeLinkedFile(id) { removeCache(id); }'), []);
    assert.deepEqual(detect(subscribe + gap + 'const onDelete = async id => { deleteWorldbook(id); };'), ['worldbook_manage']);
    assert.deepEqual(detect(subscribe + gap + 'function onDelete(id) { log("deleteWorldbook(id)"); }'), []);
});

test('follows explicit calls across distant helpers for all self-overlap rules', () => {
    const gap = 'render();'.repeat(200);
    for (const [id, entry, helper, th = false] of [
        ['chat_slim', 'function trimChat(){ change(); persist(); }', 'function change(){ chat.splice(0,n); } function persist(){ saveChat(); }'],
        ['chat_export', 'function exportChat(){ write(ctx.chat); }', 'const write = async rows => { saveAs(rows,"story.md"); };'],
        ['character_manage', 'function bulkDeleteCharacters(){ ids.forEach(removeOne); }', 'function removeOne(){ fetch("/api/characters/delete"); }'],
        ['preset_manage', 'function mergePresets(){ $("#openai_preset_import_file").on("change", intercept); }', 'function intercept(e){ e.preventDefault(); }'],
        ['regex_manage', 'function dedupRegex(){ rewrite(getTavernRegexes()); }', 'function rewrite(rows){ replaceTavernRegexes(rows); }', true],
        ['theme_manage', 'function cleanupThemes(){ run(); }', 'function run(){ removeOne(); } function removeOne(){ fetch("/api/themes/delete"); }'],
        ['storage_clean', 'function cleanupCache(){ list(); clean(); }', 'function list(){ fetch("/api/backgrounds/all"); } function clean(){ fetch("/api/backgrounds/delete"); }'],
        ['worldbook_manage', 'function cleanupWorldbooks(){ run(); }', 'function run(){ deleteWorldInfo(name); }'],
    ]) assert.deepEqual(detect(entry + gap + helper, th), [id], id);
});

test('only explicitly imported, exported and called helpers can contribute across files', async () => {
    const main = 'import { save as write } from "./lib/export.js"; function exportChat(){write(ctx.chat)}';
    const helper = 'export function save(rows){saveAs(rows,"chat.md")}';
    const scan = (source, other) => detectModuleCapabilities([
        { path: 'index.js', source }, { path: 'lib/export.js', source: other },
    ]);
    assert.deepEqual(await scan(main, helper), ['chat_export']);
    assert.deepEqual(await scan(main, 'export const save = rows => saveAs(rows, "story.md");'), ['chat_export']);
    assert.deepEqual(await scan(main.replace('write(ctx.chat)', 'preview(ctx.chat)'), helper), []);
    assert.deepEqual(await scan(main.replace('lib/', 'other/'), helper), []);
    assert.deepEqual(await scan(main, helper.replace('export ', '')), []);
    assert.deepEqual(await scan(main.replace('write(ctx.chat)', 'ctx.chat; log("write()")'), helper), []);
});

test('nearby unrelated functions, cycles and ambiguous helpers do not prove a match', () => {
    assert.deepEqual(detect('function exportChat(){preview(ctx.chat)} function unrelated(){saveAs(data,"x.md")}'), []);
    assert.deepEqual(detect('function cleanupThemes(){call()} function call(){cleanupThemes()}'), []);
    assert.deepEqual(detect('function cleanupThemes(){run()} function run(){} function run(){fetch("/api/themes/delete")}'), []);
    assert.deepEqual(detect('function cleanupCache(){fetch("/api/data-maid/report")}'), []);
});

test('doctor discards legacy capability labels', t => {
    const old = Object.getOwnPropertyDescriptor(globalThis, 'localStorage');
    t.after(() => {
        if (old) Object.defineProperty(globalThis, 'localStorage', old);
        else delete globalThis.localStorage;
    });
    let v = EXT_CAPABILITY_SCHEMA_VER - 1;
    const items = { example: { caps: ['chat_slim'] } };
    Object.defineProperty(globalThis, 'localStorage', { configurable: true, value: {
        getItem: () => JSON.stringify({ v, items }),
    } });
    assert.deepEqual(readExtCapabilityCacheItems(), {});
    v = EXT_CAPABILITY_SCHEMA_VER;
    assert.deepEqual(readExtCapabilityCacheItems(), items);
});

test('persona authoring needs user intent, generation and description output in the same source window', () => {
    const ui = 'title="User人设生成/润色";';
    const generate = 'const text = await ctx.generateRaw(prompt);';
    const write = 'const $desc = $("#persona_description"); $desc.val(text);';
    const hit = ['persona_generation'];
    assert.deepEqual(detect(ui + generate + write), hit);
    assert.deepEqual(detect('title="用户人设工坊"; const text=await runGeneration(); updatePersona(id,{description:text})'), hit);
    assert.deepEqual(detect(ui + generate), []);
    assert.deepEqual(detect(ui + write), []);
    assert.deepEqual(detect(ui + 'await stopGeneration();' + write), []);
    assert.deepEqual(detect('title="NPC润色";' + generate + write), []);
    assert.deepEqual(detect(ui + generate + 'const box=$("#persona_description");box.val();other.val(text)'), []);
    assert.deepEqual(detect(ui + generate + '\n/*__STS_WINDOW_SPLIT__*/\n' + write), []);
});
