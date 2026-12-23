/**
 * 深度存储瘦身与残留清理中心 (Storage & Orphan Cleaner)
 * 完全基于 SillyTavern 官方 release 真实接口与 JS 源码静态归属反查构建：
 * 1. ⚙️ settings.json 僵尸配置瘦身：清理已删角色的 tag_map / 空标签 / charLore / 正则白名单 / QR 角色绑定 / 已删人设描述 / 本管家内已删角色配置 / 经源码反查无任何已装插件认领的卸载残留配置；
 * 2. 🌐 浏览器缓存瘦身 (localStorage & IndexedDB)：可视化展示站点 5MB 配额占用，区分「安全无损探测缓存」「源码反查无归属的疑似卸载插件残留（含脱敏预览+默认加锁）」与「在用插件存储占用排行」；
 * 3. 🧹 备份与孤立文件 (对接官方 /api/data-maid + /api/vector/purge-all)；
 * 4. ⚡ 快捷回复 (Quick Replies) 批量清理与同名系列查重；
 * 5. 🖼️ 闲置背景图 (/api/backgrounds/all + /delete) 批量清理。
 */

import {
    apiPost,
    bumpArchiveCacheEpoch,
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
import {
    CORE_EXTENSION_SETTING_KEYS,
    KNOWN_PLUGIN_KEY_ALIASES,
    normPluginKey,
    scanAllInstalledExtensions,
    scanInstalledPluginStorageOwnership,
} from './plugin-doctor.js';
import { fetchAllChatCompletionPresets } from './preset-manager.js';

const WORLD_INFO_MODULE = '../../../../../world-info.js';
const QUICK_REPLY_MODULE = '../../../../quick-reply/index.js';
const QUICK_REPLY_SET_MODULE = '../../../../quick-reply/src/QuickReplySet.js';
const BACKGROUNDS_MODULE = '../../../../../backgrounds.js';

// 本插件自身的 extension_settings 键始终受核心白名单保护（内部死角色子项由专项条目精细清理）
const PROTECTED_SETTING_ROOT_KEYS = new Set([
    ...CORE_EXTENSION_SETTING_KEYS,
    EXTENSION_ID,
    EXTENSION_ID.toLowerCase(),
]);

function summarizeSettingObjectPreview(val) {
    if (val === null || val === undefined) return '空值';
    if (Array.isArray(val)) return `数组 (${val.length} 项)`;
    if (typeof val === 'object') {
        const keys = Object.keys(val);
        if (!keys.length) return '空对象 {}';
        const sample = keys.slice(0, 5).join(', ');
        return `包含字段：{ ${sample}${keys.length > 5 ? ` …共${keys.length}项` : ''} }`;
    }
    return sanitizeStorageValuePreview('', String(val));
}

const SENSITIVE_KEY_NAME_RE = /(?:api[_-]?key|secret|token|password|passwd|authorization|bearer|cookie|credential)/i;
const SENSITIVE_VALUE_TOKEN_RE = /\b(?:sk-[A-Za-z0-9_-]{16,}|gh[pousr]_[A-Za-z0-9]{20,}|AIza[0-9A-Za-z_-]{28,}|eyJ[A-Za-z0-9_-]{16,}\.[A-Za-z0-9_-]{16,})\b/g;

function sanitizeStorageValuePreview(key, rawVal) {
    if (SENSITIVE_KEY_NAME_RE.test(String(key || ''))) {
        return '***疑似凭证字段已自动脱敏***';
    }
    const clean = String(rawVal ?? '')
        .replace(SENSITIVE_VALUE_TOKEN_RE, '***已脱敏***')
        .replace(/\s+/g, ' ')
        .trim();
    if (!clean) return '（空字符串）';
    return clean.length > 88 ? `${clean.slice(0, 88)}…` : clean;
}

// ============================================================================
// 1. settings.json 僵尸配置扫描与清理
// ============================================================================

export async function scanSettingsBloat() {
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

    // 读取真实存在的人设头像文件、已装扩展清单（优先零请求走内存 extensions.js）、对话预设名单
    const [userAvatarsRes, extReport, presetsRes, wiMod] = await Promise.all([
        apiPost('/api/avatars/get', {}).catch(() => null),
        scanAllInstalledExtensions().catch(() => null),
        fetchAllChatCompletionPresets().catch(() => ({ list: [] })),
        safeImport(WORLD_INFO_MODULE),
    ]);

    const installedExts = Array.isArray(extReport?.extensions) ? extReport.extensions : [];
    const validPersonaAvatars = Array.isArray(userAvatarsRes) && userAvatarsRes.length > 0
        ? new Set(userAvatarsRes)
        : null;
    const presetNames = new Set((presetsRes?.list || []).map(p => p.name));

    const installedExtExactKeys = new Set(PROTECTED_SETTING_ROOT_KEYS);
    const installedExtNorms = new Set();
    for (const k of PROTECTED_SETTING_ROOT_KEYS) installedExtNorms.add(normPluginKey(k));

    // 从页面当前实际挂载的扩展脚本标签兜底补充活跃扩展目录名
    if (typeof document !== 'undefined') {
        document.querySelectorAll('script[src*="/extensions/"], link[href*="/extensions/"]').forEach((el) => {
            const url = el.getAttribute('src') || el.getAttribute('href') || '';
            const m = url.match(/\/extensions\/(?:third-party\/)?([^/?#]+)/i);
            if (m?.[1]) {
                const decoded = decodeURIComponent(m[1]);
                const nk = normPluginKey(decoded);
                installedExtNorms.add(nk);
                installedExtNorms.add(normPluginKey(decoded.replace(/^(sillytavern|st)-/i, '')));
                for (const alias of KNOWN_PLUGIN_KEY_ALIASES[nk] || []) installedExtNorms.add(normPluginKey(alias));
            }
        });
    }
    if (globalThis.TavernHelper) installedExtNorms.add('tavernhelper');

    for (const ext of installedExts) {
        const nkSlug = normPluginKey(ext.folderSlug);
        const nkStripped = normPluginKey(ext.folderSlug.replace(/^(sillytavern|st)-/i, ''));
        installedExtNorms.add(normPluginKey(ext.rawName));
        installedExtNorms.add(nkSlug);
        installedExtNorms.add(nkStripped);
        if (ext.displayName) installedExtNorms.add(normPluginKey(ext.displayName));
        for (const alias of KNOWN_PLUGIN_KEY_ALIASES[nkSlug] || []) installedExtNorms.add(normPluginKey(alias));
        for (const alias of KNOWN_PLUGIN_KEY_ALIASES[nkStripped] || []) installedExtNorms.add(normPluginKey(alias));
    }

    // 仅当 extension_settings 中确实存在目录名/显示名/别名均未命中的未知键时，才触发已装插件 JS 源码静态反查（含已禁用插件！）
    const extSettingsObj = ctx?.extensionSettings;
    if (installedExts.length > 0 && extSettingsObj && typeof extSettingsObj === 'object') {
        const hasUnmatchedKey = Object.keys(extSettingsObj).some((key) => {
            if (!key || installedExtExactKeys.has(key)) return false;
            const nk = normPluginKey(key);
            const stripped = normPluginKey(key.replace(/^(sillytavern|st)[-_]/i, ''));
            return Boolean(nk && !installedExtNorms.has(nk) && (!stripped || !installedExtNorms.has(stripped)));
        });
        if (hasUnmatchedKey) {
            const ownershipMap = await scanInstalledPluginStorageOwnership(installedExts).catch(() => null);
            if (ownershipMap) {
                for (const [, own] of ownershipMap) {
                    for (const sk of own.settingsKeys || []) {
                        installedExtExactKeys.add(sk);
                        const nsk = normPluginKey(sk);
                        if (nsk) installedExtNorms.add(nsk);
                    }
                }
            }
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

        // E2. 本瘦身管家自身的 characterProfiles 中指向已删除角色或已删除群聊的独立配置（严于律己，绝不留自身僵尸键）
        const slimmerProfiles = extSettings[EXTENSION_ID]?.characterProfiles;
        if (hasLoadedCharacters && slimmerProfiles && typeof slimmerProfiles === 'object') {
            const deadProfileKeys = Object.keys(slimmerProfiles).filter((pk) => {
                if (pk.startsWith('char:')) return !validAvatars.has(pk.slice(5));
                if (pk.startsWith('group:')) return !validGroupIds.has(pk.slice(6));
                return false;
            });
            if (deadProfileKeys.length > 0) {
                const bytes = byteLength(JSON.stringify(deadProfileKeys.map(k => [k, slimmerProfiles[k]])));
                items.push({
                    id: 'dead_slimmer_char_profiles',
                    name: `本管家内已删角色/群聊的独立裁剪配置 (${deadProfileKeys.length} 条)`,
                    sub: `100% 确定性残留 · 示例：${deadProfileKeys.slice(0, 4).join('、')}${deadProfileKeys.length > 4 ? '…' : ''}`,
                    badges: [{ text: '确定性残留', type: 'good' }, { text: formatBytes(bytes) }],
                    bytes,
                    apply: () => {
                        for (const k of deadProfileKeys) delete slimmerProfiles[k];
                    },
                });
            }
        }

        // F. 疑似已卸载第三方插件遗留配置（已通过全部现存及已关闭插件的 JS 源码反查排除在用键，仍默认上锁附带结构预览防误删）
        if (installedExts.length > 0) {
            for (const [key, val] of Object.entries(extSettings)) {
                if (!key || installedExtExactKeys.has(key)) continue;
                const nk = normPluginKey(key);
                const stripped = normPluginKey(key.replace(/^(sillytavern|st)[-_]/i, ''));
                if (!nk || installedExtNorms.has(nk) || (stripped && installedExtNorms.has(stripped))) continue;
                const bytes = byteLength(JSON.stringify(val));
                if (bytes < 64) continue;
                const preview = summarizeSettingObjectPreview(val);
                items.push({
                    id: `orphan_ext_${key}`,
                    name: `疑似已卸载插件残留配置：${key}`,
                    sub: `经 JS 源码反查无任何现存扩展（含已禁用扩展）认领 · ${preview} · 默认上锁保护`,
                    badges: [
                        { text: '源码无认领 · 默认加锁', type: 'warn' },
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
            ? `共 <strong>${items.length}</strong> 项，约 <strong>${formatBytes(totalBytes)}</strong>。「确定性残留」可放心清理；空标签与未知插件键已默认加锁。`
            : 'settings.json 很干净，未发现残留。',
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
            <div class="sts-section-title"><i class="fa-solid fa-diagram-project"></i><span>向量索引缓存</span></div>
            <div class="sts-hint">清空 vectors/ 下的嵌入索引，不影响聊天与世界书，可重新向量化。</div>
        </div>
    `;
    const purgeVecBtn = document.createElement('button');
    purgeVecBtn.type = 'button';
    purgeVecBtn.className = 'sts-btn sts-btn-sm sts-btn-danger';
    purgeVecBtn.textContent = '清空全部向量缓存';
    purgeVecBtn.onclick = safeAsync(async () => {
        const ok = await confirmModal({
            title: '清空全部向量索引缓存？',
            messageHtml: '将删除服务器 <code>vectors/</code> 下的全部向量缓存。聊天、知识库原文件与世界书不受影响。',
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
        subtitle: `共 <strong>${items.length}</strong> 个文件，合计 <strong>${formatBytes(totalBytes)}</strong>。历史备份与废弃缩略图可安全清理；图片/附件与遗留聊天可能仍被引用，已默认加锁。`,
        extraHeaderActions: vectorBar,
        filters: [
            { value: 'all', label: `全部 (${items.length})` },
            { value: 'backups', label: `历史备份 (${countsByGroup.backups})` },
            { value: 'thumbs', label: `废弃缩略图 (${countsByGroup.thumbs})` },
            { value: 'media', label: `图片/附件 (${countsByGroup.media})` },
            { value: 'orphans', label: `遗留聊天 (${countsByGroup.orphans})` },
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
            bumpArchiveCacheEpoch();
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
        // 优先直接读取酒馆内存已载入的 QuickReplySet.list，避免反复拉取数 MB 的 /api/settings/get
        const qrsMod = await safeImport(QUICK_REPLY_SET_MODULE);
        const liveList = qrsMod?.QuickReplySet?.list;
        if (Array.isArray(liveList) && liveList.length > 0) {
            qrSets = liveList.map(s => (typeof s?.toJSON === 'function' ? s.toJSON() : s));
        } else {
            const data = await apiPost('/api/settings/get', {});
            if (Array.isArray(data?.quickReplyPresets)) qrSets = data.quickReplyPresets;
        }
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

    // 递归追踪被活跃 QR 集作为右键/二级子菜单 (contextList / contextMenu) 或 /qr /run 命令调用的子集
    const setByName = new Map(qrSets.filter(s => s?.name).map(s => [s.name, s]));
    const nameMatchReMap = new Map();
    for (const n of setByName.keys()) {
        const esc = n.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
        nameMatchReMap.set(n, new RegExp(`(?:^|[\\s"'=|.,;:/])(${esc})(?=$|[\\s"'=|.,;:/])`));
    }
    const collectReferencedSetsInCommand = (rawMsg, curName, linkedSet) => {
        const msg = String(rawMsg || '');
        if (!msg || !/(?:^|[|\s])\/(?:qr(?:-[a-z0-9-]+)?|run)\b/i.test(msg)) return;
        for (const [otherName, re] of nameMatchReMap) {
            if (otherName !== curName && re.test(msg)) linkedSet.add(otherName);
        }
    };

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
            collectReferencedSetsInCommand(qr?.message, curName, linked);
        }
        for (const slot of curSet.quickReplySlots || []) {
            for (const cm of slot?.contextMenu || []) {
                if (cm?.preset) linked.add(cm.preset);
            }
            collectReferencedSetsInCommand(slot?.mes, curName, linked);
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
            isDup,
            systemLocked: name === 'Default',
            filterGroup: isDup ? 'dup' : (inUse ? 'used' : 'idle'),
            bytes,
        };
    }).sort((a, b) => Number(a.inUse) - Number(b.inUse) || b.bytes - a.bytes);

    const idleCount = items.filter(i => !i.inUse).length;
    const dupCount = items.filter(i => i.isDup).length;
    const usedCount = items.filter(i => i.inUse).length;

    renderMultiDeleteView(hostEl, footerEl, {
        subtitle: `共 <strong>${items.length}</strong> 套快捷回复集（闲置未挂载 <strong>${idleCount}</strong> 套${dupCount ? ` · 同名多版本 <strong>${dupCount}</strong> 套` : ''}）。`,
        filters: [
            { value: 'all', label: `全部 (${items.length})` },
            { value: 'idle', label: `闲置未挂载 (${idleCount})`, match: i => !i.inUse },
            { value: 'dup', label: `同系列重复 (${dupCount})`, match: i => i.isDup },
            { value: 'used', label: `使用中 (${usedCount})`, match: i => i.inUse },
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
        if (Array.isArray(res?.images)) {
            bgList = res.images;
        } else if (Array.isArray(res)) {
            bgList = res.map(b => (typeof b === 'string'
                ? { filename: b, isAnimated: /\.(?:mp4|webm|gif|webp|avif)$/i.test(b) }
                : b));
        }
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
        subtitle: `共 <strong>${items.length}</strong> 张背景壁纸。这是你的壁纸库而非缓存，当前背景已锁定，只勾选不再需要的。`,
        filters: [
            { value: 'all', label: `全部 (${items.length})` },
            { value: 'anim', label: `动态背景 (${animCount})` },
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
            if (okCount) {
                try { await bgMod?.getBackgrounds?.(); } catch {}
                notify('success', `已删除 ${okCount} 张背景图（含对应缩略图缓存）`);
            }
        },
    });
}

// ============================================================================
// 5. 浏览器本地存储 (localStorage & IndexedDB) 配额分析与卸载插件残留清理
// ============================================================================

// SillyTavern AccountStorage.js 原生偏好键与基础鉴权/国际化键（系统锁定，绝不允许误删）
const CORE_PROTECTED_LS_PATTERNS = [
    /^AlertRegex_/,
    /^AlertWI_/,
    /^Assets_SkipConfirm_/,
    /^Characters_PerPage$/,
    /^DataBank_sort(?:Field|Order)$/,
    /^extensions_sortByName$/,
    /^FeatherlessModels_PerPage$/,
    /^Group(?:Members|Candidates)_PerPage$/,
    /^L?Nav(?:LockOn|Opened)$/,
    /^mediaWarningShown:/,
    /^Personas_(?:PerPage|GridView)$/,
    /^Proxy_SkipConfirm_/,
    /^qr--(?:executeShortcut|syntax|tabSize|wrap)$/,
    /^RegenerateWithCtrlEnter$/,
    /^SelectedNavTab$/,
    /^sendAsNamelessWarningShown$/,
    /^WINavOpened$/,
    /^WI_PerPage$/,
    /^world_info_sort_order$/,
    /^(?:sillytavern|i18next|loglevel|debug|csrf|auth[_-]?token|access[_-]?token|session[_-]?id|onboarding)/i,
];

// 100% 无损可随时自动重建的纯临时缓存键（可直接勾选清理）
const SAFE_EPHEMERAL_LS_DESC = new Map([
    ['st_slimmer_url_hash_cache_v2', '瘦身管家 · 外链图床/字体连通性探测哈希缓存（清理无损，下次外链体检按需重测）'],
    ['st_slimmer_theme_url_cache_v1', '瘦身管家 · 旧版 v1 外链探测缓存遗留（可安全清理）'],
    ['StoryStringValidationCache', '酒馆原生 · 模板字符串校验临时缓存（清理无损，自动重建）'],
    ['extension_update_nag', '酒馆原生 · 扩展更新提醒时间戳缓存（清理无损）'],
]);

// 多插件/系统共享的默认 IndexedDB 数据库名（系统锁定保护，禁止单方面整库删除）
const SYSTEM_PROTECTED_IDB_RE = /^(?:localforage|keyval-store|sillytavern|firebase|workbox)/i;

function isCoreProtectedLocalStorageKey(key) {
    const k = String(key || '');
    if (!k || k.toLowerCase().startsWith('st_slimmer_')) return false;
    return CORE_PROTECTED_LS_PATTERNS.some(re => re.test(k));
}

function deleteIndexedDbDatabase(dbName) {
    return new Promise((resolve) => {
        const idb = globalThis.indexedDB;
        if (!idb || typeof idb.deleteDatabase !== 'function') {
            resolve({ ok: false, blocked: false });
            return;
        }
        let settled = false;
        const finish = (res) => {
            if (settled) return;
            settled = true;
            clearTimeout(timer);
            resolve(res);
        };
        const timer = setTimeout(() => finish({ ok: false, blocked: true }), 3500);
        try {
            const req = idb.deleteDatabase(dbName);
            req.onsuccess = () => finish({ ok: true, blocked: false });
            req.onerror = () => finish({ ok: false, blocked: false });
            req.onblocked = () => finish({ ok: false, blocked: true });
        } catch {
            finish({ ok: false, blocked: false });
        }
    });
}

/**
 * 扫描浏览器当前域名下的 localStorage 与 IndexedDB，结合全部现存插件（含已禁用插件）JS 源码反查精确判定归属
 */
export async function scanBrowserStorageItems() {
    const extReport = await scanAllInstalledExtensions().catch(() => ({ extensions: [] }));
    const installedExts = Array.isArray(extReport?.extensions) ? extReport.extensions : [];
    const thirdParties = installedExts.filter(e => e.isThirdParty);
    const ownershipMap = await scanInstalledPluginStorageOwnership(installedExts).catch(() => new Map());

    const selfExt = thirdParties.find(e => e.isSelf) || { displayName: '酒馆瘦身管家', isSelf: true, isDisabled: false };
    const pluginMatchers = thirdParties.map((ext) => {
        const own = ownershipMap.get(ext.rawName) || {};
        const nkSlug = normPluginKey(ext.folderSlug);
        const nkStripped = normPluginKey(ext.folderSlug.replace(/^(?:sillytavern|st)-/i, ''));
        const nkDisp = normPluginKey(ext.displayName);
        const tokens = new Set([
            ext.folderSlug.toLowerCase(),
            ext.folderSlug.toLowerCase().replace(/-/g, '_'),
            nkSlug,
            nkStripped,
            nkDisp,
            ...(KNOWN_PLUGIN_KEY_ALIASES[nkSlug] || []).map(s => String(s).toLowerCase()),
            ...(KNOWN_PLUGIN_KEY_ALIASES[nkStripped] || []).map(s => String(s).toLowerCase()),
            ...(own.settingsKeys || []).map(s => String(s).toLowerCase()),
        ].filter(t => t && t.length >= 3));

        return {
            ext,
            exactLsLower: new Set((own.localStorageKeys || []).map(k => k.toLowerCase())),
            lsPrefixesLower: (own.localStoragePrefixes || []).map(p => p.toLowerCase()),
            exactIdbLower: new Set((own.indexedDbNames || []).map(n => n.toLowerCase())),
            idbPrefixesLower: (own.indexedDbPrefixes || []).map(p => p.toLowerCase()),
            tokens: [...tokens],
            normTokens: [...tokens].map(normPluginKey).filter(t => t.length >= 3),
        };
    });

    const matchLsOwner = (key) => {
        const kLower = key.toLowerCase();
        if (kLower.startsWith('st_slimmer_')) return selfExt;
        for (const pm of pluginMatchers) {
            if (pm.exactLsLower.has(kLower)) return pm.ext;
        }
        for (const pm of pluginMatchers) {
            if (pm.lsPrefixesLower.some(p => kLower.startsWith(p))) return pm.ext;
        }
        const kNorm = normPluginKey(key);
        for (const pm of pluginMatchers) {
            for (const tk of pm.tokens) {
                if (kLower === tk
                    || kLower.startsWith(`${tk}_`)
                    || kLower.startsWith(`${tk}:`)
                    || kLower.startsWith(`${tk}-`)
                    || kLower.startsWith(`${tk}.`)) {
                    return pm.ext;
                }
            }
            if (kNorm && pm.normTokens.some(nt => nt.length >= 4 && (kNorm === nt || kNorm.startsWith(nt)))) {
                return pm.ext;
            }
        }
        if (globalThis.TavernHelper && /^(?:th_|tavernhelper)/i.test(key)) {
            return { displayName: '酒馆助手 (TavernHelper)', isDisabled: false };
        }
        return null;
    };

    const matchIdbOwner = (dbName) => {
        const dLower = dbName.toLowerCase();
        const dNorm = normPluginKey(dbName);
        for (const pm of pluginMatchers) {
            if (pm.exactIdbLower.has(dLower)) return pm.ext;
            if (pm.idbPrefixesLower.some(p => dLower.startsWith(p))) return pm.ext;
        }
        for (const pm of pluginMatchers) {
            if (pm.tokens.some(tk => dLower === tk || dLower.startsWith(`${tk}_`) || dLower.startsWith(`${tk}-`))) {
                return pm.ext;
            }
            if (dNorm && pm.normTokens.some(nt => nt.length >= 4 && (dNorm === nt || dNorm.includes(nt)))) {
                return pm.ext;
            }
        }
        if (globalThis.TavernHelper && /^(?:th_|tavernhelper)/i.test(dbName)) {
            return { displayName: '酒馆助手 (TavernHelper)', isDisabled: false };
        }
        return null;
    };

    const items = [];
    let totalLsBytes = 0;

    // 1. 枚举 localStorage
    try {
        const ls = globalThis.localStorage;
        if (ls && typeof ls.length === 'number') {
            for (let i = 0; i < ls.length; i++) {
                const key = ls.key(i);
                if (!key) continue;
                const val = ls.getItem(key) ?? '';
                const bytes = byteLength(key) + byteLength(val);
                totalLsBytes += bytes;

                if (SAFE_EPHEMERAL_LS_DESC.has(key)) {
                    items.push({
                        id: `ls:${key}`,
                        kind: 'ls',
                        rawKey: key,
                        name: `[localStorage] ${key}`,
                        sub: SAFE_EPHEMERAL_LS_DESC.get(key),
                        badges: [{ text: '安全无损缓存', type: 'good' }, { text: formatBytes(bytes) }],
                        inUse: false,
                        filterGroup: 'safe',
                        bytes,
                        remove: async () => { ls.removeItem(key); return { ok: true }; },
                    });
                    continue;
                }

                if (isCoreProtectedLocalStorageKey(key)) {
                    items.push({
                        id: `ls:${key}`,
                        kind: 'ls',
                        rawKey: key,
                        name: `[localStorage] ${key}`,
                        sub: '酒馆原生偏好或基础会话状态（系统锁定保护）',
                        badges: [{ text: '酒馆核心 · 系统锁定', type: 'good' }, { text: formatBytes(bytes) }],
                        inUse: true,
                        systemLocked: true,
                        filterGroup: 'active',
                        bytes,
                    });
                    continue;
                }

                const owner = matchLsOwner(key);
                const preview = sanitizeStorageValuePreview(key, val);
                const sizeType = bytes >= 250 * 1024 ? 'danger' : (bytes >= 60 * 1024 ? 'warn' : '');

                if (owner) {
                    const selfHint = key === 'st_slimmer_asset_baselines_v1'
                        ? '导入美化/正则原始 CSS 基线指纹（保留可辅助后续同源合并识别手改项）'
                        : `归属插件存储（默认加锁保护） · 预览：${preview}`;
                    items.push({
                        id: `ls:${key}`,
                        kind: 'ls',
                        rawKey: key,
                        name: `[localStorage] ${key}`,
                        sub: selfHint,
                        badges: [
                            { text: `归属：${owner.displayName}${owner.isDisabled ? ' (已关闭)' : ''}`, type: owner.isDisabled ? 'warn' : 'good' },
                            { text: formatBytes(bytes), type: sizeType },
                        ],
                        inUse: true,
                        filterGroup: 'active',
                        bytes,
                        remove: async () => { ls.removeItem(key); return { ok: true }; },
                    });
                } else {
                    items.push({
                        id: `ls:${key}`,
                        kind: 'ls',
                        rawKey: key,
                        name: `[localStorage] ${key}`,
                        sub: `经 JS 源码反查无任何已装扩展认领 · 预览：${preview}`,
                        badges: [
                            { text: '疑似卸载残留 · 默认加锁', type: 'warn' },
                            { text: formatBytes(bytes), type: sizeType },
                        ],
                        inUse: true,
                        filterGroup: 'orphan',
                        bytes,
                        remove: async () => { ls.removeItem(key); return { ok: true }; },
                    });
                }
            }
        }
    } catch {}

    // 2. 枚举 IndexedDB 数据库（浏览器支持 indexedDB.databases() 时生效）
    let idbCount = 0;
    let idbSupported = false;
    try {
        if (typeof globalThis.indexedDB?.databases === 'function') {
            idbSupported = true;
            const dbs = await globalThis.indexedDB.databases();
            for (const db of (Array.isArray(dbs) ? dbs : [])) {
                const dbName = String(db?.name || '').trim();
                if (!dbName) continue;
                idbCount++;

                if (SYSTEM_PROTECTED_IDB_RE.test(dbName)) {
                    items.push({
                        id: `idb:${dbName}`,
                        kind: 'idb',
                        rawKey: dbName,
                        name: `[IndexedDB] ${dbName}`,
                        sub: dbName.toLowerCase() === 'localforage'
                            ? '酒馆全局共享 localforage 默认数据库（多插件共用，系统锁定防误删）'
                            : '系统/核心共享数据库（系统锁定保护）',
                        badges: [{ text: '共享数据库 · 系统锁定', type: 'good' }, { text: `v${db.version || 1}` }],
                        inUse: true,
                        systemLocked: true,
                        filterGroup: 'active',
                        bytes: 0,
                    });
                    continue;
                }

                const owner = matchIdbOwner(dbName);
                if (owner) {
                    items.push({
                        id: `idb:${dbName}`,
                        kind: 'idb',
                        rawKey: dbName,
                        name: `[IndexedDB] ${dbName}`,
                        sub: `已安装扩展专属 IndexedDB 数据库（默认加锁保护）`,
                        badges: [
                            { text: `归属：${owner.displayName}${owner.isDisabled ? ' (已关闭)' : ''}`, type: owner.isDisabled ? 'warn' : 'good' },
                            { text: `IndexedDB v${db.version || 1}` },
                        ],
                        inUse: true,
                        filterGroup: 'active',
                        bytes: 0,
                        remove: () => deleteIndexedDbDatabase(dbName),
                    });
                } else {
                    items.push({
                        id: `idb:${dbName}`,
                        kind: 'idb',
                        rawKey: dbName,
                        name: `[IndexedDB] ${dbName}`,
                        sub: '经 JS 源码反查无任何已装扩展认领的独立 IndexedDB 数据库（确认已卸载对应插件后再解锁删除）',
                        badges: [
                            { text: '疑似卸载残留库 · 默认加锁', type: 'warn' },
                            { text: `IndexedDB v${db.version || 1}` },
                        ],
                        inUse: true,
                        filterGroup: 'orphan',
                        bytes: 0,
                        remove: () => deleteIndexedDbDatabase(dbName),
                    });
                }
            }
        }
    } catch {}

    const groupRank = { safe: 0, orphan: 1, active: 2 };
    items.sort((a, b) => (
        (groupRank[a.filterGroup] ?? 9) - (groupRank[b.filterGroup] ?? 9)
        || Number(Boolean(a.systemLocked)) - Number(Boolean(b.systemLocked))
        || (b.bytes || 0) - (a.bytes || 0)
        || a.name.localeCompare(b.name)
    ));

    return { items, totalLsBytes, idbCount, idbSupported };
}

async function renderBrowserStorageTab(hostEl, footerEl, { onClose }) {
    hostEl.innerHTML = `<div class="sts-empty">正在扫描浏览器 localStorage / IndexedDB 配额与插件源码归属…</div>`;
    footerEl.replaceChildren();

    let scanRes;
    try {
        scanRes = await scanBrowserStorageItems();
    } catch (err) {
        if (hostEl.isConnected) {
            hostEl.innerHTML = `<div class="sts-alert sts-alert-danger">扫描浏览器本地存储失败：${escapeHtml(err?.message || err)}</div>`;
        }
        return;
    }
    if (!hostEl.isConnected) return;

    const { items, totalLsBytes, idbCount, idbSupported } = scanRes;
    const quotaBytes = 5 * 1024 * 1024;
    const pct = Math.min(100, Math.round((totalLsBytes / quotaBytes) * 1000) / 10);
    const barColor = pct >= 85 ? 'var(--sts-danger, #e05252)' : (pct >= 60 ? 'var(--sts-warn, #d99b26)' : 'var(--sts-accent, #5b8def)');

    const quotaCard = document.createElement('div');
    quotaCard.className = 'sts-card';
    quotaCard.innerHTML = `
        <div class="sts-row" style="justify-content:space-between;margin-bottom:6px;">
            <span style="font-weight:600;font-size:13px;">localStorage 占用 <strong>${formatBytes(totalLsBytes)}</strong> / ~5 MB（${pct}%）</span>
            <span class="sts-badge">${idbSupported ? `IndexedDB 库：${idbCount} 个` : '当前浏览器不支持枚举 IndexedDB'}</span>
        </div>
        <div style="height:7px;border-radius:999px;background:rgba(128,128,128,0.2);overflow:hidden;">
            <div style="height:100%;width:${Math.max(pct, totalLsBytes > 0 ? 1 : 0)}%;background:${barColor};transition:width .25s;"></div>
        </div>
        <div class="sts-hint" style="margin-top:6px;" title="浏览器为同源域名分配的 localStorage 上限通常约 5MB，写满后全馆会报 QuotaExceededError。">超过上限会导致 QuotaExceededError。疑似残留与在用插件存储均默认加锁，预览已脱敏。</div>
    `;

    const safeCount = items.filter(i => i.filterGroup === 'safe').length;
    const orphanCount = items.filter(i => i.filterGroup === 'orphan').length;
    const activeCount = items.filter(i => i.filterGroup === 'active').length;

    renderMultiDeleteView(hostEl, footerEl, {
        subtitle: items.length
            ? `共 <strong>${items.length}</strong> 项：安全缓存 <strong>${safeCount}</strong> · 疑似残留 <strong>${orphanCount}</strong> · 在用/系统 <strong>${activeCount}</strong>。`
            : '当前域名下没有 localStorage 或 IndexedDB 记录。',
        extraHeaderActions: quotaCard,
        filters: [
            { value: 'all', label: `全部 (${items.length})` },
            { value: 'safe', label: `安全缓存 (${safeCount})` },
            { value: 'orphan', label: `疑似卸载残留 (${orphanCount})` },
            { value: 'active', label: `在用/核心 (${activeCount})` },
        ],
        items,
        onClose,
        onReload: () => renderBrowserStorageTab(hostEl, footerEl, { onClose }),
        onDelete: async (selectedIds, chosenItems) => {
            let freed = 0;
            let okCount = 0;
            let blockedDbs = 0;
            for (const it of chosenItems) {
                if (typeof it.remove !== 'function') continue;
                const res = await it.remove();
                if (res?.ok) {
                    okCount++;
                    freed += it.bytes || 0;
                } else if (res?.blocked) {
                    blockedDbs++;
                }
            }
            if (okCount > 0) {
                notify('success', `已清理 ${okCount} 项浏览器存储${freed > 0 ? `（释放 localStorage ${formatBytes(freed)}）` : ''}`);
            }
            if (blockedDbs > 0) {
                notify('warning', `有 ${blockedDbs} 个 IndexedDB 数据库当前仍被页面脚本持有连接，刷新网页后即可完成释放或再次清理`);
            }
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
        ['settings', '设置档瘦身'],
        ['browser', '浏览器缓存'],
        ['maid', '备份与孤立文件'],
        ['qr', '快捷回复'],
        ['backgrounds', '背景图'],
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

        if (subTab === 'browser') {
            await renderBrowserStorageTab(slotBody, slotFooter, { onClose });
        } else if (subTab === 'maid') {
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
        id: 'sts-modal-storage',
        title: '<i class="fa-solid fa-broom"></i><span>缓存与残留清理</span>',
        size: 'wide',
        onClose: () => {
            try { cleanup?.(); } catch {}
        },
    });
    cleanup = await renderStorageCleanerView(body, footer, { initialSubTab, onClose: close });
    return { close };
}
