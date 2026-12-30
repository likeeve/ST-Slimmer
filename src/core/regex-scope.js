import { fnv1aHash, getSTContext, safeImport } from './context.js';

function stripTransientScriptId(script) {
    if (!script || typeof script !== 'object') return script;
    const { id: _id, ...rest } = script;
    return rest;
}

// Use the same preset API, permissions and sequence as the native regex engine.
export async function readRegexScope({ withFingerprint = true } = {}) {
    const engine = await safeImport('../../../../regex/engine.js');
    if (!engine?.getScriptsByType) throw new Error('无法读取酒馆原生正则，请检查 Regex 扩展和酒馆版本');
    const ctx = getSTContext();
    const enabled = !ctx?.extensionSettings?.disabledExtensions?.includes('regex');
    const api = engine.getCurrentPresetAPI();
    const preset = engine.getCurrentPresetName();
    const groupId = ctx?.groupId != null && ctx.groupId !== '' ? String(ctx.groupId) : '';
    const char = (!groupId && ctx?.characterId != null) ? ctx?.characters?.[ctx.characterId] : null;
    const { GLOBAL, PRESET, SCOPED } = engine.SCRIPT_TYPES;
    const groups = [];
    function add(type, label, id, allowed) {
        const raw = engine.getScriptsByType(type);
        const scripts = Array.isArray(raw) ? raw : [];
        groups.push({ type, label, id, scripts, allowed: enabled && allowed });
    }
    add(GLOBAL, '全局', 'global', true);
    if (preset) add(PRESET, '预设 · ' + preset, [api, preset], engine.isPresetScriptsAllowed(api, preset));
    if (char?.avatar) add(SCOPED, '角色 · ' + char.name, char.avatar, engine.isScopedScriptsAllowed(char));
    const fingerprint = withFingerprint
        ? 'combo2-' + fnv1aHash(JSON.stringify(groups.map(g => ({ ...g, scripts: g.scripts.map(stripTransientScriptId) }))))
        : null;
    return { engine, groups, fingerprint, enabled, api, preset, charAvatar: char?.avatar || '', groupId };
}

// 侧栏只读三个授权列表的长度，不序列化正则正文，也不运行体检。
export async function countCurrentRegex() {
    const { groups } = await readRegexScope({ withFingerprint: false });
    return groups.reduce((total, group) => total + (group.allowed ? group.scripts.length : 0), 0);
}

// 只在面板内切换时使用。文本沿用原字符串，单独保留可能原地修改的数组字段。
// 恢复快照和确认写入仍校验完整指纹。
export function watchRegexScope(groups) {
    const same = (a, b) => a === b || (Array.isArray(a) && Array.isArray(b)
        && a.length === b.length && a.every((item, i) => item === b[i]));
    const before = groups.map(({ type, id, label, allowed, scripts }) => ({
        type, id, label, allowed,
        scripts: scripts.map(s => {
            if (!s) return null;
            const copy = { ...s };
            for (const k in copy) if (Array.isArray(copy[k])) copy[k] = copy[k].slice();
            return copy;
        }),
    }));
    return current => before.length === current.length && before.every((group, i) => {
        const next = current[i];
        if (group.type !== next.type || group.allowed !== next.allowed || group.label !== next.label
            || !same(group.id, next.id) || group.scripts.length !== next.scripts.length) return false;
        return group.scripts.every((s, j) => {
            const live = next.scripts[j];
            if (!s || !live) return !s && !live;
            for (const key in s) if (key !== 'id' && !same(s[key], live[key])) return false;
            for (const key in live) if (key !== 'id' && !(key in s)) return false;
            return true;
        });
    });
}

let editVersion = 0;
export function noteChatEdit() { editVersion++; }
export function chatEditVersion() { return editVersion; }
