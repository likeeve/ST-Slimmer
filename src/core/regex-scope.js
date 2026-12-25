import { fnv1aHash, getSTContext, safeImport } from './context.js';

// Use the same preset API, permissions and sequence as the native regex engine.
export async function readRegexScope() {
    const engine = await safeImport('../../../../regex/engine.js');
    if (!engine?.getScriptsByType) throw new Error('无法读取酒馆原生正则，请检查 Regex 扩展和酒馆版本');
    const ctx = getSTContext();
    const enabled = !ctx?.extensionSettings?.disabledExtensions?.includes('regex');
    const api = engine.getCurrentPresetAPI();
    const preset = engine.getCurrentPresetName();
    const char = (!ctx?.groupId && ctx?.characterId != null) ? ctx?.characters?.[ctx.characterId] : null;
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
    const fingerprint = 'combo1-' + fnv1aHash(JSON.stringify(groups));
    return { engine, groups, fingerprint, enabled };
}
