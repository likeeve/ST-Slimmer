export const EXT_CAPABILITY_CACHE_LS_KEY = 'st_slimmer_ext_caps_v1';
export const EXT_CAPABILITY_SCHEMA_VER = 5;

export function buildExtCapabilityCacheSig(rawName, version, jsEntry) {
    return `${String(rawName || '').trim()}@${String(version || '').trim()}:${String(jsEntry || '').trim()}`;
}

export function readExtCapabilityCacheItems() {
    try {
        const raw = globalThis.localStorage?.getItem(EXT_CAPABILITY_CACHE_LS_KEY);
        if (!raw) return {};
        const parsed = JSON.parse(raw);
        if (parsed?.v !== EXT_CAPABILITY_SCHEMA_VER || !parsed.items || typeof parsed.items !== 'object') {
            return {};
        }
        return parsed.items;
    } catch {
        return {};
    }
}
