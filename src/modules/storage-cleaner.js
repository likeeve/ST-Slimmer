/**
 * 深度存储瘦身与残留清理中心 (Storage & Orphan Cleaner)
 * 完全基于 SillyTavern 官方 release 真实后端接口构建：
 * 1. ⚙️ settings.json 僵尸配置瘦身：清理已删角色的 tag_map / 空标签 / charLore / 正则白名单 / QR 角色绑定 / 已删人设描述 / 已卸载插件残留配置；
 * 2. 🧹 备份与孤立文件 (对接官方 /api/data-maid)：中文可视化清理历史聊天备份（含裁剪产生的 chat_pre_overwrite_）、旧设置快照、废弃缩略图、无引用聊天图片/附件 + 一键清空向量库缓存 (/api/vector/purge-all)；
 * 3. ⚡ 快捷回复 (Quick Replies) 批量清理与同名系列查重；
 * 4. 🖼️ 闲置背景图 (/api/backgrounds/all + /delete) 批量清理。
 */

import {
    apiGet,
    apiPost,
    byteLength,
    escapeHtml,
    EXTENSION_ID,
    formatBytes,
    getSTContext,
    notify,
    safeAsync,
    safeImport,
} from '../core/context.js';
import { normalizeSkeletonName } from '../core/similarity.js';
import { confirmModal, openModal, renderMultiDeleteView } from '../core/ui-modal.js';
import { fetchAllChatCompletionPresets } from './preset-manager.js';

const WORLD_INFO_MODULE = '../../../../../world-info.js';
const QUICK_REPLY_MODULE = '../../../../quick-reply/index.js';
const BACKGROUNDS_MODULE = '../../../../../backgrounds.js';

// SillyTavern 官方 public/scripts/extensions.js 核心与内置扩展占用的 extension_settings 键名白名单
const CORE_EXTENSION_SETTING_KEYS = new Set([
    'apiUrl', 'apiKey', 'autoConnect', 'notifyUpdates', 'disabledExtensions',
    'expressionOverrides', 'memory', 'note', 'caption', 'expressions',
    'connectionManager', 'dice', 'regex', 'regex_presets', 'character_allowed_regex', 'preset_allowed_regex',
    'tts', 'sd', 'chromadb', 'translate', 'objective', 'quickReply', 'quickReplyV2',
    'randomizer', 'speech_recognition', 'rvc', 'hypebot', 'vectors', 'vectors_data_bank',
    'variables', 'attachments', 'character_attachments', 'disabled_attachments', 'gallery',
    'vrm', 'idle', 'presence', 'sillytavern', 'timelines', 'websearch', 'backgrounds',
    'comfyui', 'webllm', 'blip', 'ada', 'assets', 'floatingPrompt', 'floating_prompt',
    'infinityContext', 'infinity_context', 'tokenCounter', 'token_counter', 'characterCreator', 'character_creator',
    EXTENSION_ID, EXTENSION_ID.toLowerCase(),
]);

// 常见酒馆社区扩展「仓库目录名 -> extension_settings 内部键名」映射（避免把目录名与键名不一致的在用扩展误标为疑似卸载）
const KNOWN_PLUGIN_KEY_ALIASES = {
    jsslashrunner: ['tavernhelper', 'jsslashrunner', 'slashrunner'],
    littlewhitebox: ['littlewhitebox', 'xiaobaix', 'xbx'],
    stmemoryenhancement: ['memoryenhancement', 'stmemoryenhancement', 'tablememory'],
    memoryenhancement: ['memoryenhancement', 'stmemoryenhancement'],
    stpromptmanager: ['promptmanager', 'stpromptmanager'],
     topbar: ['topbar', 'sttopbar'],
};

function normKey(s) {
    return String(s || '').trim().toLowerCase().replace(/[^a-z0-9\u4e00-\u9fa5]/g, '');
}

// ============================================================================
// 1. settings.json 僵尸配置扫描与清理
// ============================================================================

async function scanSettingsBloat() {
    const ctx = getSTContext();
    const characters = Array.isArray(ctx?.characters) ? ctx.characters : [];
    const groups = Array.isArray(ctx?.groups) ? ctx.groups : [];
    // 安全防线：只有当角色列表已正常加载（非空）时才允许比对“已删除角色”外键，彻底杜绝酒馆尚未加载完角色时误判全员已删
    const hasLoadedCharacters = characters.length > 0;

    const validAvatars = new Set();
    const validBareAvatars = new Set();
    for (const c of characters) {
        if (!c?.avatar) continue;
        validAvatars.add(c.avatar);
        validBareAvatars.add(c.avatar.replace(/\.png$/i, ''));
    }

    // SillyTavern 的 tag_map 同时以 character.avatar 和 group.id 作为键名，必须把所有现存群聊 ID 一并纳入合法持有者！
    const validGroupIds = new Set();
    for (const g of groups) {
        if (g?.id !== undefined && g?.id !== null) {
            validGroupIds.add(String(g.id));
        }
    }
    const isValidTagOwner = (key) => validAvatars.has(key) || validGroupIds.has(String(key));

    // 读取真实存在的人设头像文件、已装扩展列表、对话预设名单
    const [userAvatarsRes, discoveredExts, presetsRes, wiMod] = await Promise.all([
        apiPost('/api/avatars/get', {}).catch(() => null),
        apiGet('/api/extensions/discover').catch(() => null),
        fetchAllChatCompletionPresets().catch(() => ({ list: [] })),
        safeImport(WORLD_INFO_MODULE),
    ]);

    const validPersonaAvatars = Array.isArray(userAvatarsRes) && userAvatarsRes.length > 0
        ? new Set(userAvatarsRes)
        : null;
    const presetNames = new Set((presetsRes?.list || []).map(p => p.name));

    const installedExtNorms = new Set();
    for (const k of CORE_EXTENSION_SETTING_KEYS) installedExtNorms.add(normKey(k));

    // 从页面当前实际挂载的扩展脚本标签兜底补充活跃扩展目录名
    if (typeof document !== 'undefined') {
        document.querySelectorAll('script[src*="/extensions/"], link[href*="/extensions/"]').forEach((el) => {
            const url = el.getAttribute('src') || el.getAttribute('href') || '';
            const m = url.match(/\/extensions\/(?:third-party\/)?([^/?#]+)/i);
            if (m?.[1]) {
                const decoded = decodeURIComponent(m[1]);
                const nk = normKey(decoded);
                installedExtNorms.add(nk);
                installedExtNorms.add(normKey(decoded.replace(/^(sillytavern|st)-/i, '')));
                for (const alias of KNOWN_PLUGIN_KEY_ALIASES[nk] || []) installedExtNorms.add(alias);
            }
        });
    }
    // 若酒馆助手等插件已在全局注入对象，直接将对应内部配置键纳入保护
    if (globalThis.TavernHelper) installedExtNorms.add('tavernhelper');

    const thirdPartyRawNames = [];
    if (Array.isArray(discoveredExts)) {
        for (const item of discoveredExts) {
            const raw = String((typeof item === 'string' ? item : item?.name) || '').trim();
            if (!raw) continue;
            const slug = raw.replace(/^third-party\//i, '');
            const nkSlug = normKey(slug);
            const nkStripped = normKey(slug.replace(/^(sillytavern|st)-/i, ''));
            installedExtNorms.add(normKey(raw));
            installedExtNorms.add(nkSlug);
            installedExtNorms.add(nkStripped);
            for (const alias of KNOWN_PLUGIN_KEY_ALIASES[nkSlug] || []) installedExtNorms.add(alias);
            for (const alias of KNOWN_PLUGIN_KEY_ALIASES[nkStripped] || []) installedExtNorms.add(alias);
            const isThirdParty = raw.startsWith('third-party/') || item?.type === 'local' || item?.type === 'global';
            if (isThirdParty) thirdPartyRawNames.push(raw);
        }
    }

    // 仅当 extension_settings 中确实存在尚未匹配到目录名的未知键时，才按需拉取第三方插件 manifest.json 比对 display_name
    const extSettingsObj = ctx?.extensionSettings;
    if (thirdPartyRawNames.length > 0 && extSettingsObj && typeof extSettingsObj === 'object') {
        const hasUnmatchedKey = Object.keys(extSettingsObj).some((key) => {
            if (!key || CORE_EXTENSION_SETTING_KEYS.has(key)) return false;
            const nk = normKey(key);
            const stripped = normKey(key.replace(/^(sillytavern|st)[-_]/i, ''));
            return Boolean(nk && !installedExtNorms.has(nk) && (!stripped || !installedExtNorms.has(stripped)));
        });
        if (hasUnmatchedKey) {
            await Promise.all(thirdPartyRawNames.map(async (raw) => {
                try {
                    const mp = raw.split('/').map(encodeURIComponent).join('/');
                    const mf = await apiGet(`/scripts/extensions/${mp}/manifest.json`, { timeoutMs: 5000 }).catch(() => null);
                    if (mf?.display_name) installedExtNorms.add(normKey(mf.display_name));
                } catch {}
            }));
        }
    }

    const items = [];

    // A. tag_map 中既不属于现存角色卡、也不属于现存群聊的死记录（100% 确定性外键失效）
    const tagMap = ctx?.tagMap;
    if (hasLoadedCharacters && tagMap && typeof tagMap === 'object') {
        const deadTagKeys = Object.keys(tagMap).filter(k => k && !isValidTagOwner(k));
        if (deadTagKeys.length > 0) {
            const bytes = byteLength(JSON.stringify(deadTagKeys.map(k => [k, tagMap[k]])));
            items.push({
                id: 'dead_tag_map',
                name: `已删除角色/群聊的标签映射残留 (${deadTagKeys.length} 条)`,
                sub: `100% 确定性残留 · 示例：${deadTagKeys.slice(0, 4).join('、')}${deadTagKeys.length > 4 ? '…' : ''}`,
                badges: [{ text: '确定性残留', type: 'good' }, { text: formatBytes(bytes), type: 'warn' }],
                bytes,
                apply: () => {
                    for (const k of deadTagKeys) delete tagMap[k];
                },
            });
        }
    }

    // B. 没有任何存活角色或群聊使用的空标签 (tags) —— 可能为用户预建的空分类夹，默认加锁防误删
    const tags = ctx?.tags;
    if (hasLoadedCharacters && Array.isArray(tags) && tagMap && typeof tagMap === 'object') {
        const usedTagIds = new Set();
        for (const [key, arr] of Object.entries(tagMap)) {
            if (isValidTagOwner(key) && Array.isArray(arr)) {
                for (const tid of arr) usedTagIds.add(tid);
            }
        }
        const unusedTags = tags.filter(t => t?.id && !usedTagIds.has(t.id));
        if (unusedTags.length > 0) {
            const bytes = byteLength(JSON.stringify(unusedTags));
            items.push({
                id: 'unused_empty_tags',
                name: `无任何角色或群聊使用的空标签 (${unusedTags.length} 个)`,
                sub: `可能为你预建的空分类夹，已默认上锁 · 标签：${unusedTags.slice(0, 6).map(t => t.name).join('、')}${unusedTags.length > 6 ? '…' : ''}`,
                badges: [{ text: '空分类保护 · 默认加锁', type: 'warn' }, { text: formatBytes(bytes) }],
                inUse: true,
                bytes,
                apply: () => {
                    const dropIds = new Set(unusedTags.map(t => t.id));
                    for (let i = tags.length - 1; i >= 0; i--) {
                        if (dropIds.has(tags[i]?.id)) tags.splice(i, 1);
                    }
                },
            });
        }
    }

    // C. world_info.charLore 中指向已删除角色的附加世界书记录（100% 确定性外键失效）
    const charLore = wiMod?.world_info?.charLore;
    if (hasLoadedCharacters && Array.isArray(charLore)) {
        const deadLore = charLore.filter((e) => {
            const n = String(e?.name || '');
            return n && !validAvatars.has(n) && !validBareAvatars.has(n.replace(/\.png$/i, ''));
        });
        if (deadLore.length > 0) {
            const bytes = byteLength(JSON.stringify(deadLore));
            items.push({
                id: 'dead_char_lore',
                name: `已删除角色的附加世界书绑定 (charLore · ${deadLore.length} 条)`,
                sub: `100% 确定性残留 · 示例：${deadLore.slice(0, 4).map(e => e.name).join('、')}${deadLore.length > 4 ? '…' : ''}`,
                badges: [{ text: '确定性残留', type: 'good' }, { text: formatBytes(bytes), type: 'warn' }],
                bytes,
                apply: () => {
                    const deadSet = new Set(deadLore);
                    for (let i = charLore.length - 1; i >= 0; i--) {
                        if (deadSet.has(charLore[i])) charLore.splice(i, 1);
                    }
                },
            });
        }
    }

    // D. extension_settings.character_allowed_regex & preset_allowed_regex 失效白名单（100% 确定性外键失效）
    const extSettings = ctx?.extensionSettings;
    if (extSettings && typeof extSettings === 'object') {
        const charAllowed = extSettings.character_allowed_regex;
        if (hasLoadedCharacters && Array.isArray(charAllowed)) {
            const deadAllowed = charAllowed.filter(av => av && !validAvatars.has(av));
            if (deadAllowed.length > 0) {
                const bytes = byteLength(JSON.stringify(deadAllowed));
                items.push({
                    id: 'dead_char_allowed_regex',
                    name: `局部正则白名单中的已删角色 (${deadAllowed.length} 条)`,
                    sub: `100% 确定性残留 · 示例：${deadAllowed.slice(0, 4).join('、')}${deadAllowed.length > 4 ? '…' : ''}`,
                    badges: [{ text: '确定性残留', type: 'good' }, { text: formatBytes(bytes) }],
                    bytes,
                    apply: () => {
                        for (let i = charAllowed.length - 1; i >= 0; i--) {
                            if (!validAvatars.has(charAllowed[i])) charAllowed.splice(i, 1);
                        }
                    },
                });
            }
        }

        const oaiAllowed = extSettings.preset_allowed_regex?.openai;
        if (Array.isArray(oaiAllowed) && presetNames.size > 0) {
            const deadPresets = oaiAllowed.filter(n => n && !presetNames.has(n));
            if (deadPresets.length > 0) {
                const bytes = byteLength(JSON.stringify(deadPresets));
                items.push({
                    id: 'dead_preset_allowed_regex',
                    name: `预设正则白名单中的已删预设 (${deadPresets.length} 条)`,
                    sub: `100% 确定性残留 · 示例：${deadPresets.slice(0, 4).join('、')}${deadPresets.length > 4 ? '…' : ''}`,
                    badges: [{ text: '确定性残留', type: 'good' }, { text: formatBytes(bytes) }],
                    bytes,
                    apply: () => {
                        for (let i = oaiAllowed.length - 1; i >= 0; i--) {
                            if (!presetNames.has(oaiAllowed[i])) oaiAllowed.splice(i, 1);
                        }
                    },
                });
            }
        }

        // E. quickReplyV2.characterConfigs 中指向已删除角色的配置（100% 确定性外键失效）
        const qrCharConfigs = extSettings.quickReplyV2?.characterConfigs;
        if (hasLoadedCharacters && qrCharConfigs && typeof qrCharConfigs === 'object') {
            const deadQrChars = Object.keys(qrCharConfigs).filter(av => av && !validAvatars.has(av));
            if (deadQrChars.length > 0) {
                const bytes = byteLength(JSON.stringify(deadQrChars.map(k => [k, qrCharConfigs[k]])));
                items.push({
                    id: 'dead_qr_char_configs',
                    name: `快捷回复 (QR) 中已删角色的绑定记录 (${deadQrChars.length} 条)`,
                    sub: `100% 确定性残留 · 示例：${deadQrChars.slice(0, 4).join('、')}${deadQrChars.length > 4 ? '…' : ''}`,
                    badges: [{ text: '确定性残留', type: 'good' }, { text: formatBytes(bytes) }],
                    bytes,
                    apply: () => {
                        for (const k of deadQrChars) delete qrCharConfigs[k];
                    },
                });
            }
        }

        // F. 疑似已卸载第三方插件遗留配置：因部分插件内部键名与文件夹名不同，属启发式匹配，一律默认上锁保护！
        if (Array.isArray(discoveredExts) && discoveredExts.length > 0) {
            for (const [key, val] of Object.entries(extSettings)) {
                if (!key || CORE_EXTENSION_SETTING_KEYS.has(key)) continue;
                const nk = normKey(key);
                const stripped = normKey(key.replace(/^(sillytavern|st)[-_]/i, ''));
                if (!nk || installedExtNorms.has(nk) || (stripped && installedExtNorms.has(stripped))) continue;
                const bytes = byteLength(JSON.stringify(val));
                if (bytes < 64) continue;
                items.push({
                    id: `orphan_ext_${key}`,
                    name: `未知/疑似已卸载插件配置：${key}`,
                    sub: `部分在用插件的内部键名与目录名不一致，已默认上锁；仅在你确认认出该已卸载插件时解锁清理`,
                    badges: [
                        { text: '需人工确认 · 默认加锁', type: 'warn' },
                        { text: formatBytes(bytes), type: bytes > 10240 ? 'danger' : '' },
                    ],
                    inUse: true,
                    bytes,
                    apply: () => {
                        delete extSettings[key];
                    },
                });
            }
        }
    }

    // G. power_user.persona_descriptions / personas 中头像文件已彻底不存在的孤立人设（排除当前人设与默认人设）
    const pus = ctx?.powerUserSettings;
    if (validPersonaAvatars && pus && typeof pus === 'object') {
        const protectedPersonas = new Set(
            [pus.default_persona, ctx?.userAvatar, globalThis.user_avatar].filter(Boolean),
        );
        const pDescs = pus.persona_descriptions;
        const personas = pus.personas;
        const deadPersonas = new Set();
        if (pDescs && typeof pDescs === 'object') {
            for (const k of Object.keys(pDescs)) {
                if (k && !validPersonaAvatars.has(k) && !protectedPersonas.has(k)) deadPersonas.add(k);
            }
        }
        if (personas && typeof personas === 'object') {
            for (const k of Object.keys(personas)) {
                if (k && !validPersonaAvatars.has(k) && !protectedPersonas.has(k)) deadPersonas.add(k);
            }
        }
        if (deadPersonas.size > 0) {
            const list = [...deadPersonas];
            const bytes = byteLength(JSON.stringify(list.map(k => [personas?.[k], pDescs?.[k]])));
            items.push({
                id: 'dead_personas',
                name: `头像文件已删除的人设残留 (${list.length} 个)`,
                sub: `100% 确定性残留 · 示例：${list.slice(0, 4).map(k => personas?.[k] || k).join('、')}`,
                badges: [{ text: '确定性残留', type: 'good' }, { text: formatBytes(bytes) }],
                bytes,
                apply: () => {
                    for (const k of list) {
                        if (pDescs) delete pDescs[k];
                        if (personas) delete personas[k];
                    }
                },
            });
        }
    }

    items.sort((a, b) => Number(Boolean(a.inUse)) - Number(Boolean(b.inUse)) || b.bytes - a.bytes);
    return items;
}

async function renderSettingsSlimTab(hostEl, footerEl, { onClose }) {
    hostEl.innerHTML = `<div class="sts-empty">正在扫描 settings.json 僵尸配置与已卸载插件残留…</div>`;
    footerEl.replaceChildren();

    let items = [];
    try {
        items = await scanSettingsBloat();
    } catch (err) {
        if (hostEl.isConnected) {
            hostEl.innerHTML = `<div class="sts-alert sts-alert-danger">扫描设置失败：${escapeHtml(err?.message || err)}</div>`;
        }
        return;
    }
    if (!hostEl.isConnected) return;

    const totalBytes = items.reduce((s, i) => s + i.bytes, 0);
    renderMultiDeleteView(hostEl, footerEl, {
        subtitle: items.length
            ? `共发现 <strong>${items.length}</strong> 项（合计约 <strong>${formatBytes(totalBytes)}</strong>）。标有「确定性残留」的已删角色/群聊/人设外键可放心全选；空标签与未知插件键已<strong>默认上锁保护</strong>，绝不自动误勾。`
            : '你的 settings.json 非常干净，未发现失效角色映射或孤立配置残留 🎉',
        items,
        onClose,
        onReload: () => renderSettingsSlimTab(hostEl, footerEl, { onClose }),
        onDelete: async (selectedIds, chosenItems) => {
            let freed = 0;
            for (const it of chosenItems) {
                it.apply?.();
                freed += it.bytes || 0;
            }
            getSTContext()?.saveSettingsDebounced?.();
            notify('success', `已清理 ${chosenItems.length} 项僵尸设置，精简约 ${formatBytes(freed)}`);
        },
    });
}

// ============================================================================
// 2. 磁盘备份与孤立文件清理（对接官方 /api/data-maid + /api/vector/purge-all）
// ============================================================================

// safeDirect: true 表示 100% 确定性缓存/历史快照（可直接全选清理）；
// safeDirect: false 表示存在引用盲区或可能为用户故意保留的数据，默认上锁保护 (inUse: true)
const DATA_MAID_CATEGORIES = [
    { key: 'avatarThumbnails', label: '废弃角色缩略图缓存', group: 'thumbs', safeDirect: true, desc: '原角色卡已不存在的缩略图（100% 安全，酒馆需要时会自动重建）' },
    { key: 'backgroundThumbnails', label: '废弃背景缩略图缓存', group: 'thumbs', safeDirect: true, desc: '原背景图已不存在的缩略图（100% 安全，需要时自动重建）' },
    { key: 'personaThumbnails', label: '废弃人设缩略图缓存', group: 'thumbs', safeDirect: true, desc: '原人设头像已不存在的缩略图（100% 安全，需要时自动重建）' },
    { key: 'chatBackups', label: '聊天自动备份 (.jsonl)', group: 'backups', safeDirect: true, desc: '历史自动快照与覆盖前生成的 chat_pre_overwrite_ 备份（不影响当前在用聊天）' },
    { key: 'settingsBackups', label: '设置历史快照 (.json)', group: 'backups', safeDirect: true, desc: '自动生成的历史 settings_*.json 快照（不影响当前设置）' },
    { key: 'chats', label: '已删角色的遗留聊天文件', group: 'orphans', safeDirect: false, lockBadge: '删卡保留档 · 默认加锁', desc: '删卡时未勾选“同时删除聊天”保留下来的记录，确认无需重导角色找回后再解锁清理' },
    { key: 'groupChats', label: '无归属的孤立群聊文件', group: 'orphans', safeDirect: false, lockBadge: '遗留群聊 · 默认加锁', desc: '现存群聊未引用的历史群聊文件，确认无需找回后再解锁清理' },
    { key: 'images', label: '未登记附件引用的图片', group: 'media', safeDirect: false, lockBadge: '未扫正文内链 · 默认加锁', desc: '酒馆底层仅检查 extra 附件栏与聊天背景，不扫描消息正文 HTML/Markdown <img> 或主题 CSS，默认加锁防误删' },
    { key: 'files', label: '未登记引用的上传附件', group: 'media', safeDirect: false, lockBadge: '需人工确认 · 默认加锁', desc: 'user/files 下未在消息附件栏或知识库登记的文件，默认加锁保护' },
];

async function renderDataMaidTab(hostEl, footerEl, { onClose, registerCleanup }) {
    hostEl.innerHTML = `<div class="sts-empty">正在调用酒馆底层扫描磁盘备份、孤立图片附件与废弃缩略图…</div>`;
    footerEl.replaceChildren();

    let maidToken = '';
    const finalizeToken = () => {
        if (!maidToken) return;
        const tk = maidToken;
        maidToken = '';
        apiPost('/api/data-maid/finalize', { token: tk }).catch(() => {});
    };
    registerCleanup?.(finalizeToken);

    let report = null;
    try {
        const res = await apiPost('/api/data-maid/report', {}, { timeoutMs: 60000 });
        report = res?.report || {};
        maidToken = res?.token || '';
    } catch (err) {
        if (hostEl.isConnected) {
            hostEl.innerHTML = `<div class="sts-alert sts-alert-danger">无法调用酒馆数据扫描接口 (/api/data-maid/report)：${escapeHtml(err?.message || err)}（请确认酒馆版本较新）</div>`;
        }
        return;
    }
    // 扫描期间若用户已切换到其他子标签或关闭了弹窗，立即释放服务端缓存令牌
    if (!hostEl.isConnected) {
        finalizeToken();
        return;
    }

    const items = [];
    const countsByGroup = { backups: 0, orphans: 0, media: 0, thumbs: 0 };

    for (const cat of DATA_MAID_CATEGORIES) {
        const arr = Array.isArray(report?.[cat.key]) ? report[cat.key] : [];
        for (const rec of arr) {
            if (!rec?.hash) continue;
            const size = Number(rec.size) || 0;
            const isPreOverwrite = cat.key === 'chatBackups' && String(rec.name || '').startsWith('chat_pre_overwrite_');
            const dateStr = rec.mtime ? new Date(rec.mtime).toLocaleString() : '';
            countsByGroup[cat.group] = (countsByGroup[cat.group] || 0) + 1;
            items.push({
                id: rec.hash,
                name: rec.parent ? `${rec.parent} / ${rec.name}` : String(rec.name || rec.hash),
                sub: `${cat.label}${dateStr ? ` ｜ ${dateStr}` : ''}${!cat.safeDirect ? ` · ${cat.desc}` : ''}`,
                badges: [
                    { text: formatBytes(size), type: size >= 1024 * 1024 ? 'danger' : size >= 200 * 1024 ? 'warn' : '' },
                    ...(cat.safeDirect ? [{ text: '安全缓存/备份', type: 'good' }] : [{ text: cat.lockBadge || '默认加锁', type: 'warn' }]),
                    ...(isPreOverwrite ? [{ text: '覆盖前快照', type: 'em' }] : []),
                ],
                inUse: !cat.safeDirect,
                size,
                filterGroup: cat.group,
            });
        }
    }

    items.sort((a, b) => Number(Boolean(a.inUse)) - Number(Boolean(b.inUse)) || b.size - a.size);
    const totalBytes = items.reduce((s, i) => s + i.size, 0);

    // 顶部附带「一键清空向量数据库缓存」快捷条
    const vectorBar = document.createElement('div');
    vectorBar.className = 'sts-card sts-row';
    vectorBar.style.justifyContent = 'space-between';
    vectorBar.innerHTML = `
        <div>
            <div style="font-weight:600;font-size:13px;">🧠 向量数据库索引缓存 (Vectors / RAG)</div>
            <div class="sts-hint">清空本地 vectors/ 目录下的全部嵌入索引缓存（不影响原聊天与世界书，需要时可随时重新向量化）。</div>
        </div>
    `;
    const purgeVecBtn = document.createElement('button');
    purgeVecBtn.type = 'button';
    purgeVecBtn.className = 'sts-btn sts-btn-sm sts-btn-danger';
    purgeVecBtn.textContent = '清空全部向量缓存';
    purgeVecBtn.onclick = safeAsync(async () => {
        const ok = await confirmModal({
            title: '⚠️ 清空全部向量索引缓存？',
            messageHtml: '将彻底删除服务器 <code>vectors/</code> 目录下的所有本地向量化缓存文件（不会删除任何聊天记录、知识库原文件或世界书）。确认继续？',
            confirmText: '确认清空',
            danger: true,
        });
        if (!ok) return;
        purgeVecBtn.disabled = true;
        try {
            await apiPost('/api/vector/purge-all', {});
            notify('success', '已清空全部本地向量数据库缓存');
        } finally {
            purgeVecBtn.disabled = false;
        }
    }, '清空向量缓存失败');
    vectorBar.appendChild(purgeVecBtn);

    renderMultiDeleteView(hostEl, footerEl, {
        subtitle: `共扫描出 <strong>${items.length}</strong> 个文件（合计 <strong>${formatBytes(totalBytes)}</strong>）。<strong>📦 历史备份</strong>与<strong>🗂️ 废弃缩略图</strong>为 100% 确定性安全清理项；孤立图片/附件与遗留聊天因可能被正文 HTML/主题 CSS 引用或属于删卡保留档，已<strong>默认上锁保护</strong>。`,
        extraHeaderActions: vectorBar,
        filters: [
            { value: 'all', label: `全部 (${items.length})` },
            { value: 'backups', label: `📦 历史备份 (${countsByGroup.backups})` },
            { value: 'thumbs', label: `🗂️ 废弃缩略图 (${countsByGroup.thumbs})` },
            { value: 'media', label: `🔒 图片/附件 (${countsByGroup.media})` },
            { value: 'orphans', label: `🔒 遗留聊天 (${countsByGroup.orphans})` },
        ],
        items,
        onClose: () => {
            finalizeToken();
            onClose?.();
        },
        onReload: () => {
            finalizeToken();
            return renderDataMaidTab(hostEl, footerEl, { onClose, registerCleanup });
        },
        onDelete: async (selectedHashes, chosenItems) => {
            await apiPost('/api/data-maid/delete', {
                token: maidToken,
                hashes: selectedHashes,
            }, { timeoutMs: 60000 });
            const freed = chosenItems.reduce((s, i) => s + (i.size || 0), 0);
            finalizeToken();
            notify('success', `已清理 ${selectedHashes.length} 个磁盘文件，释放空间 ${formatBytes(freed)}`);
        },
    });
}

// ============================================================================
// 3. 快捷回复 (Quick Replies v2) 批量清理与同名查重
// ============================================================================

async function renderQuickRepliesTab(hostEl, footerEl, { onClose }) {
    hostEl.innerHTML = `<div class="sts-empty">正在读取快捷回复 (Quick Replies) 列表与挂载状态…</div>`;
    footerEl.replaceChildren();

    let qrSets = [];
    try {
        const data = await apiPost('/api/settings/get', {});
        if (Array.isArray(data?.quickReplyPresets)) qrSets = data.quickReplyPresets;
    } catch (err) {
        if (hostEl.isConnected) {
            hostEl.innerHTML = `<div class="sts-alert sts-alert-danger">读取快捷回复失败：${escapeHtml(err?.message || err)}</div>`;
        }
        return;
    }
    if (!hostEl.isConnected) return;

    const ctx = getSTContext();
    const qrSettings = ctx?.extensionSettings?.quickReplyV2;
    const activeGlobal = new Set(
        (qrSettings?.config?.setList || []).map(x => (typeof x?.set === 'string' ? x.set : x?.set?.name)).filter(Boolean),
    );
    const activeChat = new Set(
        (ctx?.chatMetadata?.quickReply?.setList || []).map(x => (typeof x?.set === 'string' ? x.set : x?.set?.name)).filter(Boolean),
    );
    const charRefs = new Map(); // qrName -> count
    if (qrSettings?.characterConfigs && typeof qrSettings.characterConfigs === 'object') {
        for (const cfg of Object.values(qrSettings.characterConfigs)) {
            for (const item of cfg?.setList || []) {
                const sn = typeof item?.set === 'string' ? item.set : item?.set?.name;
                if (sn) charRefs.set(sn, (charRefs.get(sn) || 0) + 1);
            }
        }
    }

    // 递归追踪被活跃 QR 集作为右键/二级子菜单 (contextList / contextMenu) 或脚本命令联动调用的子集，防止把未直接挂在栏上的二级菜单误判为闲置！
    const setByName = new Map(qrSets.filter(s => s?.name).map(s => [s.name, s]));
    const chainedUsed = new Set();
    const bfsQueue = [...activeGlobal, ...activeChat, ...charRefs.keys()];
    const visited = new Set(bfsQueue);
    while (bfsQueue.length > 0) {
        const curName = bfsQueue.shift();
        const curSet = setByName.get(curName);
        if (!curSet) continue;
        const linked = new Set();
        for (const qr of curSet.qrList || []) {
            for (const ctxItem of qr?.contextList || []) {
                const sub = typeof ctxItem?.set === 'string' ? ctxItem.set : ctxItem?.set?.name;
                if (sub) linked.add(sub);
            }
            const msg = String(qr?.message || '');
            for (const otherName of setByName.keys()) {
                if (otherName !== curName && msg.includes(otherName)) linked.add(otherName);
            }
        }
        for (const slot of curSet.quickReplySlots || []) {
            for (const cm of slot?.contextMenu || []) {
                if (cm?.preset) linked.add(cm.preset);
            }
            const msg = String(slot?.mes || '');
            for (const otherName of setByName.keys()) {
                if (otherName !== curName && msg.includes(otherName)) linked.add(otherName);
            }
        }
        for (const subName of linked) {
            if (!setByName.has(subName)) continue;
            chainedUsed.add(subName);
            if (!visited.has(subName)) {
                visited.add(subName);
                bfsQueue.push(subName);
            }
        }
    }

    // 按去版本号骨架名统计同系列重复集
    const skelGroups = new Map();
    for (const s of qrSets) {
        if (!s?.name) continue;
        const sk = normalizeSkeletonName(s.name);
        if (sk && sk.length >= 2) {
            if (!skelGroups.has(sk)) skelGroups.set(sk, []);
            skelGroups.get(sk).push(s.name);
        }
    }

    const items = qrSets.filter(s => s?.name).map((s) => {
        const name = s.name;
        const isGlobal = activeGlobal.has(name);
        const isChat = activeChat.has(name);
        const cCount = charRefs.get(name) || 0;
        const isChained = !isGlobal && !isChat && cCount === 0 && chainedUsed.has(name);
        const inUse = isGlobal || isChat || cCount > 0 || isChained;
        const btnCount = Array.isArray(s.qrList) ? s.qrList.length : (Array.isArray(s.quickReplySlots) ? s.quickReplySlots.length : 0);
        const bytes = byteLength(JSON.stringify(s));
        const sk = normalizeSkeletonName(name);
        const isDup = Boolean(sk && (skelGroups.get(sk)?.length || 0) > 1);

        const badges = [{ text: `${btnCount} 个按钮` }, { text: formatBytes(bytes) }];
        if (isGlobal) badges.unshift({ text: '全局挂载', type: 'good' });
        if (isChat) badges.unshift({ text: '当前会话', type: 'em' });
        if (cCount > 0) badges.push({ text: `${cCount} 角色绑定`, type: 'good' });
        if (isChained) badges.unshift({ text: '子菜单/脚本联动', type: 'good' });
        if (isDup) badges.push({ text: '同系列多版本', type: 'warn' });

        return {
            id: name,
            name,
            sub: inUse ? '正在使用中（默认加锁保护）' : '未挂载闲置',
            badges,
            inUse,
            systemLocked: name === 'Default',
            filterGroup: isDup ? 'dup' : (inUse ? 'used' : 'idle'),
            bytes,
        };
    }).sort((a, b) => Number(a.inUse) - Number(b.inUse) || b.bytes - a.bytes);

    const idleCount = items.filter(i => !i.inUse).length;
    const dupCount = items.filter(i => i.filterGroup === 'dup').length;

    renderMultiDeleteView(hostEl, footerEl, {
        subtitle: `共 <strong>${items.length}</strong> 套快捷回复集（闲置未挂载 <strong>${idleCount}</strong> 套${dupCount ? ` · 同名多版本 <strong>${dupCount}</strong> 套` : ''}）。`,
        filters: [
            { value: 'all', label: `全部 (${items.length})` },
            { value: 'idle', label: `闲置未挂载 (${items.filter(i => i.filterGroup === 'idle').length})` },
            { value: 'dup', label: `🔁 同系列重复 (${dupCount})` },
            { value: 'used', label: `使用中 (${items.filter(i => i.inUse).length})` },
        ],
        items,
        onClose,
        onReload: () => renderQuickRepliesTab(hostEl, footerEl, { onClose }),
        onDelete: async (selectedNames) => {
            const qrMod = await safeImport(QUICK_REPLY_MODULE);
            const qrApi = qrMod?.quickReplyApi;
            let okCount = 0;
            for (const name of selectedNames) {
                try {
                    if (typeof qrApi?.deleteSet === 'function' && typeof qrApi?.getSetByName === 'function' && qrApi.getSetByName(name)) {
                        await qrApi.deleteSet(name);
                    } else {
                        await apiPost('/api/quick-replies/delete', { name });
                    }
                    okCount++;
                } catch (err) {
                    console.warn(`[ST-Slimmer] 删除快捷回复 ${name} 失败:`, err);
                }
            }
            if (okCount) notify('success', `已删除 ${okCount} 套快捷回复集`);
        },
    });
}

// ============================================================================
// 4. 闲置背景图 (/api/backgrounds/all + /delete) 批量清理
// ============================================================================

async function renderBackgroundsTab(hostEl, footerEl, { onClose }) {
    hostEl.innerHTML = `<div class="sts-empty">正在读取背景图列表…</div>`;
    footerEl.replaceChildren();

    let bgList = [];
    try {
        const res = await apiPost('/api/backgrounds/all', {});
        if (Array.isArray(res?.images)) bgList = res.images;
    } catch (err) {
        if (hostEl.isConnected) {
            hostEl.innerHTML = `<div class="sts-alert sts-alert-danger">读取背景图列表失败：${escapeHtml(err?.message || err)}</div>`;
        }
        return;
    }
    if (!hostEl.isConnected) return;

    const ctx = getSTContext();
    const bgMod = await safeImport(BACKGROUNDS_MODULE);
    const currentBg = String(bgMod?.background_settings?.name || '').trim();
    const chatLockedBg = String(ctx?.chatMetadata?.custom_background || '')
        .replace(/^.*\/backgrounds\//i, '')
        .replace(/\?.*$/, '');

    const items = bgList.filter(b => b?.filename && b.filename !== '__transparent.png').map((b) => {
        const fn = b.filename;
        const isCurrent = fn === currentBg || (chatLockedBg && decodeURIComponent(chatLockedBg) === fn);
        const badges = [];
        if (isCurrent) badges.push({ text: '当前使用', type: 'good' });
        if (b.isAnimated) badges.push({ text: '动态图/视频', type: 'warn' });
        return {
            id: fn,
            name: fn,
            sub: b.isAnimated ? '动态背景（通常占用体积较大）' : '静态背景图',
            badges,
            inUse: isCurrent,
            filterGroup: b.isAnimated ? 'anim' : 'static',
        };
    });

    const animCount = items.filter(i => i.filterGroup === 'anim').length;

    renderMultiDeleteView(hostEl, footerEl, {
        subtitle: `共 <strong>${items.length}</strong> 张用户背景壁纸（注意：此处为你的壁纸库而非临时缓存，当前背景已锁定，仅勾选你不再需要的大体积壁纸进行清理）。`,
        filters: [
            { value: 'all', label: `全部 (${items.length})` },
            { value: 'anim', label: `🎞️ 动态背景 (${animCount})` },
            { value: 'static', label: `静态图片 (${items.length - animCount})` },
        ],
        items,
        onClose,
        onReload: () => renderBackgroundsTab(hostEl, footerEl, { onClose }),
        onDelete: async (selectedFiles) => {
            let okCount = 0;
            for (const bg of selectedFiles) {
                try {
                    await apiPost('/api/backgrounds/delete', { bg }, { rawText: true });
                    okCount++;
                } catch (err) {
                    console.warn(`[ST-Slimmer] 删除背景图 ${bg} 失败:`, err);
                }
            }
            if (okCount) notify('success', `已删除 ${okCount} 张背景图（含对应缩略图缓存）`);
        },
    });
}

// ============================================================================
// 综合视图入口（支持嵌入总控台或独立弹窗打开）
// ============================================================================

export async function renderStorageCleanerView(bodyEl, footerEl, { initialSubTab = 'settings', onClose } = {}) {
    let subTab = initialSubTab;
    let subCleanup = null;
    let renderSeq = 0;

    bodyEl.replaceChildren();
    footerEl.replaceChildren();

    const navBar = document.createElement('div');
    navBar.className = 'sts-tabs';
    const subContent = document.createElement('div');
    bodyEl.append(navBar, subContent);

    const tabs = [
        ['settings', '⚙️ 设置档瘦身'],
        ['maid', '🧹 备份与孤立文件'],
        ['qr', '⚡ 快捷回复'],
        ['backgrounds', '🖼️ 背景图'],
    ];

    const switchSubTab = async (nextId) => {
        subTab = nextId;
        const mySeq = ++renderSeq;
        try { subCleanup?.(); } catch {}
        subCleanup = null;

        for (const btn of navBar.children) {
            btn.classList.toggle('active', btn.dataset.tab === subTab);
        }

        const slotBody = document.createElement('div');
        const slotFooter = document.createElement('div');
        slotFooter.style.display = 'contents';
        subContent.replaceChildren(slotBody);
        footerEl.replaceChildren(slotFooter);

        const registerCleanup = (fn) => {
            if (mySeq === renderSeq) subCleanup = fn;
            else fn?.();
        };

        if (subTab === 'maid') {
            await renderDataMaidTab(slotBody, slotFooter, { onClose, registerCleanup });
        } else if (subTab === 'qr') {
            await renderQuickRepliesTab(slotBody, slotFooter, { onClose });
        } else if (subTab === 'backgrounds') {
            await renderBackgroundsTab(slotBody, slotFooter, { onClose });
        } else {
            await renderSettingsSlimTab(slotBody, slotFooter, { onClose });
        }
    };

    for (const [id, label] of tabs) {
        const btn = document.createElement('button');
        btn.type = 'button';
        btn.className = `sts-tab ${id === subTab ? 'active' : ''}`;
        btn.dataset.tab = id;
        btn.textContent = label;
        btn.onclick = () => switchSubTab(id);
        navBar.appendChild(btn);
    }

    await switchSubTab(subTab);
    return () => {
        renderSeq++;
        try { subCleanup?.(); } catch {}
    };
}

export async function openStorageCleanerModal(initialSubTab = 'settings') {
    let cleanup = null;
    const { body, footer, close } = openModal({
        title: '🗄️ 深度缓存与残留清理',
        size: 'wide',
        onClose: () => {
            try { cleanup?.(); } catch {}
        },
    });
    cleanup = await renderStorageCleanerView(body, footer, { initialSubTab, onClose: close });
    return { close };
}
