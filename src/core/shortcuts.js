/**
 * 快捷栏同行按钮 + 🪄 魔棒菜单入口 + /slimmer 斜杠命令 + 各原生面板 1:1 克隆微图标
 * v1.2 关键修复与路由拆分：
 * 1. 移除之前导致弹窗背景立即误触发 click 秒关的双事件冲突，改为标准捕获保护 + 全局坐标命中兜底（穿透部分美化在 #send_form 上盖的透明装饰伪元素）；
 * 2. 同时挂载 🪄 魔棒菜单 (#extensionsMenu) 与 /slimmer 斜杠命令，哪怕极端美化彻底隐藏了快捷栏也能随时一键打开；
 * 3. 精准入口拆分：
 *    - 未进聊天时的快捷按钮 & 扩展页总控按钮 → 打开完整总控台（带全模块平滑切换导航）
 *    - 其他所有原位按钮（会话内瘦身/TXT、预设、世界书、角色、正则、美化）→ 仅打开对应的纯粹单功能小窗口！
 */

import { getActiveChatTarget, getSTContext, isGenerating, notify, safeAsync } from './context.js';
import { getEffectiveChatSlimConfig, getSettings } from './settings.js';

let registeredHandlers = {};
let domObserver = null;
let lastQrSignature = '';
let globalCaptureBound = false;
let hotkeyBound = false;
let slashRegistered = false;

/**
 * 绑定高可靠点击 + 全局捕获层防遮罩拦截兜底
 * 部分美化主题会在 #send_form / #qr--bar 上覆盖 pointer-events 或装饰层拦截冒泡；
 * 这里同时支持正常 click 与 document 捕获阶段命中检测（260ms 去重）。
 */
const trackedButtons = new Map(); // element -> callback

function bindBulletproofClick(el, handler, label = '操作失败') {
    const safeHandler = safeAsync(handler, label);
    let lastFired = 0;
    const invoke = (e) => {
        const now = Date.now();
        if (now - lastFired < 260) return;
        lastFired = now;
        e?.preventDefault?.();
        e?.stopPropagation?.();
        safeHandler(e);
    };

    el.addEventListener('click', invoke);
    el.addEventListener('keydown', (e) => {
        if (e.key === 'Enter' || e.key === ' ') invoke(e);
    });
    trackedButtons.set(el, { invoke });
}

function hasVisibleBlockingModal() {
    if (document.querySelector('.sts-modal-overlay, dialog.popup[open]')) return true;
    for (const el of document.querySelectorAll('.popup:not(dialog), #dialogue_popup')) {
        if (el.getClientRects().length > 0) {
            const cs = getComputedStyle(el);
            if (cs.display !== 'none' && cs.visibility !== 'hidden') return true;
        }
    }
    return false;
}

function ensureGlobalCaptureHitFallback() {
    if (globalCaptureBound || typeof document === 'undefined') return;
    globalCaptureBound = true;

    // 当某些重度美化主题在输入框区域叠了透明伪元素导致按钮收不到直接 click 时，
    // 在捕获阶段通过真实屏幕坐标判断是否点在了可见的快捷按钮矩形上（排除已有弹窗遮挡的情况）
    let downPos = null;
    document.addEventListener('pointerdown', (e) => {
        if (e.button !== undefined && e.button !== 0) return;
        downPos = { x: e.clientX, y: e.clientY };
    }, true);

    document.addEventListener('click', (e) => {
        // 若当前已有任何可见弹窗遮罩层打开，交给弹窗自身监听处理
        if (hasVisibleBlockingModal()) return;
        for (const [el, meta] of trackedButtons) {
            if (!el.isConnected) {
                trackedButtons.delete(el);
                continue;
            }
            // 事件已直接命中按钮自身时，交给按钮自身的 click 监听处理
            if (el.contains(e.target)) return;
            // 仅对快捷输入栏按钮做矩形穿透补偿（应对美化主题透明渐变遮罩盖住 #send_form 边缘）
            if (!el.classList.contains('sts-inline-qr-btn')) continue;
            const cs = getComputedStyle(el);
            if (cs.display === 'none' || cs.visibility === 'hidden' || Number(cs.opacity) === 0) continue;
            const rect = el.getBoundingClientRect();
            if (rect.width < 8 || rect.height < 8) continue;
            const hitUp = e.clientX >= rect.left && e.clientX <= rect.right && e.clientY >= rect.top && e.clientY <= rect.bottom;
            const hitDown = !downPos || (downPos.x >= rect.left - 6 && downPos.x <= rect.right + 6 && downPos.y >= rect.top - 6 && downPos.y <= rect.bottom + 6);
            if (hitUp && hitDown) {
                // 确认点击目标不是魔棒弹出菜单等悬浮弹层
                if (e.target?.closest?.('#extensionsMenu, #options, .list-group')) continue;
                meta.invoke(e);
                return;
            }
        }
    }, true);
}

/**
 * 寻找同行快捷容器（绝不单独撑出一整行）
 */
function resolveInlineShortcutHost() {
    const qrBar = document.getElementById('qr--bar');
    if (qrBar && getComputedStyle(qrBar).display !== 'none') {
        const rows = qrBar.querySelectorAll('.qr--buttons');
        for (const row of rows) {
            if (getComputedStyle(row).display === 'none') continue;
            const hasOtherBtn = [...row.children].some(ch => !ch.classList?.contains('sts-inline-qr-btn'));
            if (hasOtherBtn) {
                return { container: row, mode: 'qr_row' };
            }
        }
    }

    const leftForm = document.getElementById('leftSendForm');
    if (leftForm && getComputedStyle(leftForm).display !== 'none') {
        return { container: leftForm, mode: 'left_form' };
    }

    const rightForm = document.getElementById('rightSendForm');
    if (rightForm && getComputedStyle(rightForm).display !== 'none') {
        return { container: rightForm, mode: 'right_form' };
    }

    const sendForm = document.getElementById('send_form');
    return sendForm ? { container: sendForm, mode: 'fallback' } : null;
}

function removeExistingInlineButtons() {
    document.querySelectorAll('.sts-inline-qr-btn').forEach((el) => {
        trackedButtons.delete(el);
        el.remove();
    });
    document.getElementById('sts-qr-bar')?.remove();
}

/**
 * 同步输入框旁 🪄 魔棒扩展菜单 (#extensionsMenu) 里的兜底入口（借鉴《美化分诊台》与 TokenLens）
 */
export function syncMagicWandMenuEntry() {
    if (typeof document === 'undefined') return;
    const menu = document.getElementById('extensionsMenu');
    if (!menu) return;

    const active = getActiveChatTarget();
    let entry = document.getElementById('sts-wand-menu-entry');
    if (!entry) {
        entry = document.createElement('div');
        entry.id = 'sts-wand-menu-entry';
        entry.className = 'list-group-item flex-container flexGap5 interactable';
        entry.setAttribute('role', 'button');
        entry.tabIndex = 0;
        bindBulletproofClick(entry, () => {
            // 捕获阶段阻止了冒泡，酒馆自身的「点外部收起菜单」不会触发，这里主动收起魔棒菜单
            const $ = globalThis.jQuery;
            if (typeof $ === 'function') $(menu).fadeOut?.(150);
            else menu.style.display = 'none';
            if (getActiveChatTarget()) registeredHandlers.openCurrentChatSlim?.();
            else registeredHandlers.openDashboard?.('chats');
        }, '打开酒馆瘦身管家');
        menu.appendChild(entry);
    }

    // 仅在状态真正变化时才重写内容：否则每次 innerHTML 都会触发 MutationObserver，形成 750ms 一次的无限刷新循环
    const state = active ? 'chat' : 'home';
    if (entry.dataset.stsState === state) return;
    entry.dataset.stsState = state;
    entry.innerHTML = active
        ? `<div class="fa-solid fa-scissors extensionsMenuExtensionButton"></div><span>当前会话瘦身</span>`
        : `<div class="fa-solid fa-broom extensionsMenuExtensionButton"></div><span>酒馆瘦身总控台</span>`;
}

/**
 * 注册 /slimmer 斜杠命令（即使所有界面按钮都被美化隐藏也可直接输入 /slimmer 呼出）
 */
function registerSlashCommands() {
    if (slashRegistered) return;
    try {
        const ctx = getSTContext();
        const parser = ctx?.SlashCommandParser;
        const SlashCommand = ctx?.SlashCommand;
        if (!parser?.addCommandObject || !SlashCommand?.fromProps) return;
        parser.addCommandObject(SlashCommand.fromProps({
            name: 'slimmer',
            aliases: ['slim'],
            callback: (_args, val) => {
                const sub = String(val || '').trim().toLowerCase();
                if (sub === 'txt') {
                    if (getActiveChatTarget()) registeredHandlers.openNovelExport?.();
                    else {
                        notify('info', '当前未进入聊天会话，已打开全馆存档列表（点击任意存档右侧 📖 TXT 即可导出）');
                        registeredHandlers.openDashboard?.('chats');
                    }
                } else if (sub === 'chat') {
                    if (getActiveChatTarget()) registeredHandlers.openCurrentChatSlim?.();
                    else {
                        notify('info', '当前未进入聊天会话，已打开全馆存档管理');
                        registeredHandlers.openDashboard?.('chats');
                    }
                } else if (sub === 'guide' || sub === 'help') {
                    registeredHandlers.openGuide?.();
                } else if (sub === 'doctor') {
                    registeredHandlers.openPluginDoctor?.();
                } else if (sub === 'storage' || sub === 'cache') {
                    registeredHandlers.openStorageCleaner?.();
                } else {
                    registeredHandlers.openDashboard?.('chats');
                }
                return '';
            },
            helpString: '打开酒馆瘦身管家（/slimmer 总控台，/slimmer chat 当前会话瘦身，/slimmer txt 导出小说TXT，/slimmer storage 缓存残留清理，/slimmer doctor 插件体检，/slimmer guide 使用指南）',
        }));
        slashRegistered = true;
    } catch {}
}

/**
 * 刷新快捷栏同行按钮
 * - 未进入聊天时：点击打开【完整总控台】
 * - 已进入聊天时：点击只打开【当前会话瘦身】或【导出TXT】独立单功能窗口！
 */
export function refreshQuickInputBarButtons(force = false) {
    if (typeof document === 'undefined') return;
    syncMagicWandMenuEntry();

    const settings = getSettings();
    if (!settings.showQrBarButtons) {
        removeExistingInlineButtons();
        lastQrSignature = 'off';
        return;
    }

    const targetHost = resolveInlineShortcutHost();
    if (!targetHost) return;

    const active = getActiveChatTarget();
    const eff = active ? getEffectiveChatSlimConfig(active.profileKey) : null;
    const sig = active
        ? `chat:${active.profileKey}:${active.chatId}:auto=${Boolean(eff?.autoEnabled)}:host=${targetHost.mode}`
        : `home:host=${targetHost.mode}`;

    const existingBtns = targetHost.container.querySelectorAll(':scope > .sts-inline-qr-btn');
    if (!force && sig === lastQrSignature && existingBtns.length > 0) {
        return;
    }

    removeExistingInlineButtons();
    lastQrSignature = sig;

    const createInlinePill = ({ id, html, title, onTap }) => {
        const el = document.createElement('div');
        el.id = id;
        el.className = targetHost.mode === 'qr_row'
            ? 'qr--button menu_button interactable sts-inline-qr-btn'
            : 'menu_button interactable sts-inline-qr-btn';
        el.tabIndex = 0;
        el.setAttribute('role', 'button');
        el.title = title;
        el.innerHTML = `<span class="sts-pill-inner">${html}</span>`;
        bindBulletproofClick(el, onTap, title);
        return el;
    };

    if (active) {
        const slimBtn = createInlinePill({
            id: 'sts-qr-slim-btn',
            html: `${eff?.autoEnabled ? '<span class="sts-auto-dot"></span>' : ''}✂️ 瘦身`,
            title: eff?.autoEnabled
                ? `当前会话瘦身（自动滑动裁剪已开启：留最近 ${eff.keepFloors} 楼）`
                : '当前会话瘦身',
            onTap: () => registeredHandlers.openCurrentChatSlim?.(),
        });

        const txtBtn = createInlinePill({
            id: 'sts-qr-txt-btn',
            html: '📖 TXT',
            title: '导出纯净小说 TXT',
            onTap: () => registeredHandlers.openNovelExport?.(),
        });

        targetHost.container.append(slimBtn, txtBtn);
    } else {
        // 仅在未进入聊天时，快捷按钮打开完整总控台！
        const manageBtn = createInlinePill({
            id: 'sts-qr-manage-btn',
            html: '📊 聊天管理',
            title: '打开酒馆瘦身总控台与全馆聊天管理',
            onTap: () => registeredHandlers.openDashboard?.('chats'),
        });
        targetHost.container.appendChild(manageBtn);
    }
}

/**
 * 1:1 克隆相邻原生按钮结构注入微图标，且点击时只打开对应单一功能小窗口！
 */
function ensureMicroButton({ id, enabled, anchorSelectors, iconName, text = '', title, onClick }) {
    const existing = document.getElementById(id);
    if (!enabled) {
        if (existing) {
            trackedButtons.delete(existing);
            existing.remove();
        }
        return;
    }
    if (existing?.isConnected) return;

    let anchor = null;
    for (const sel of anchorSelectors) {
        const el = document.querySelector(sel);
        if (el && el.parentElement) {
            anchor = el;
            break;
        }
    }
    if (!anchor) return;

    const btn = document.createElement(anchor.tagName.toLowerCase());
    btn.id = id;
    for (const cls of anchor.classList) {
        if (cls.startsWith('fa-') || cls === 'fa' || cls === 'fas' || cls === 'far') continue;
        if (cls.includes('delete') || cls.includes('danger') || cls.includes('red')) continue;
        btn.classList.add(cls);
    }
    if (!btn.classList.contains('menu_button')) {
        btn.classList.add('menu_button');
    }
    btn.classList.add('sts-micro-btn');
    btn.title = title;
    btn.setAttribute('role', 'button');
    btn.tabIndex = 0;

    const innerIcon = anchor.querySelector('i[class*="fa-"]');
    if (innerIcon && !text) {
        const iconChild = document.createElement('i');
        for (const ic of innerIcon.classList) {
            if (ic === 'fa-fw') iconChild.classList.add('fa-fw');
        }
        iconChild.classList.add('fa-solid', iconName);
        iconChild.style.pointerEvents = 'none';
        btn.appendChild(iconChild);
    } else if (!text) {
        if (anchor.classList.contains('fa-fw')) btn.classList.add('fa-fw');
        btn.classList.add('fa-solid', iconName);
    } else {
        btn.classList.add('sts-micro-btn-text');
        btn.innerHTML = `<i class="fa-solid ${iconName}"></i><span>${text}</span>`;
    }

    bindBulletproofClick(btn, onClick, title);
    anchor.insertAdjacentElement('afterend', btn);
}

/**
 * 同步各原生面板的跟手微图标（点击仅弹出对应单功能窗口，不弹完整总控台）
 */
export function syncContextualMicroButtons() {
    if (typeof document === 'undefined') return;
    const settings = getSettings();

    ensureMicroButton({
        id: 'sts-micro-preset-btn',
        enabled: settings.showPresetMicroBtn,
        anchorSelectors: ['#delete_oai_preset', '#export_oai_preset', '#import_oai_preset'],
        iconName: 'fa-list-check',
        title: '预设多选删除',
        onClick: () => registeredHandlers.openPresetCleanup?.(),
    });

    ensureMicroButton({
        id: 'sts-micro-world-btn',
        enabled: settings.showWorldMicroBtn,
        anchorSelectors: ['#world_popup_delete', '#world_popup_export', '#world_import_button'],
        iconName: 'fa-broom',
        title: '世界书批量清理',
        onClick: () => registeredHandlers.openWorldbookCleanup?.(),
    });

    ensureMicroButton({
        id: 'sts-micro-char-btn',
        enabled: settings.showCharMicroBtn,
        anchorSelectors: ['#bulkEditButton', '#character_import_button', '#char_import_button', '#rm_button_create'],
        iconName: 'fa-user-check',
        title: '角色卡多选删除',
        onClick: () => registeredHandlers.openCharacterCleanup?.(),
    });

    ensureMicroButton({
        id: 'sts-micro-regex-btn',
        enabled: settings.showRegexMicroBtn,
        anchorSelectors: ['#open_regex_editor', '#import_regex', '#open_preset_editor'],
        iconName: 'fa-clone',
        text: '查重',
        title: '正则查重与体检',
        onClick: () => registeredHandlers.openRegexCleanup?.(),
    });

    ensureMicroButton({
        id: 'sts-micro-theme-btn',
        enabled: settings.showThemeMicroBtn,
        anchorSelectors: ['#ui-preset-delete-button', '#ui_preset_export_button', '#ui-preset-export-button', '#ui-preset-save-button'],
        iconName: 'fa-list-check',
        title: '美化主题清理与体检',
        onClick: () => registeredHandlers.openThemeCleanup?.(),
    });
}

function matchHotkeyString(event, hotkeySpec) {
    if (!hotkeySpec) return false;
    const parts = hotkeySpec.toLowerCase().split('+').map(s => s.trim()).filter(Boolean);
    if (!parts.length) return false;
    const needAlt = parts.includes('alt') || parts.includes('option');
    const needCtrl = parts.includes('ctrl') || parts.includes('control');
    const needShift = parts.includes('shift');
    const needMeta = parts.some(p => ['meta', 'cmd', 'command', 'win'].includes(p));
    if (event.altKey !== needAlt || event.ctrlKey !== needCtrl || event.shiftKey !== needShift || event.metaKey !== needMeta) return false;
    const mainKey = parts.find(p => !['alt', 'option', 'ctrl', 'control', 'shift', 'meta', 'cmd', 'command', 'win'].includes(p));
    if (!mainKey) return false;
    const code = event.code?.toLowerCase() || '';
    // 优先按物理键位匹配（macOS 下 Option 组合会改变 event.key 的字符）
    return code === mainKey || code === `key${mainKey}` || code === `digit${mainKey}` || event.key?.toLowerCase() === mainKey;
}

/**
 * 将键盘事件格式化为快捷键字符串（供设置面板「按键录制」使用），如 Alt+S
 * 仅按下修饰键时返回空串
 */
export function formatHotkeyFromEvent(e) {
    if (['Control', 'Alt', 'Shift', 'Meta'].includes(e.key)) return '';
    const parts = [];
    if (e.ctrlKey) parts.push('Ctrl');
    if (e.altKey) parts.push('Alt');
    if (e.shiftKey) parts.push('Shift');
    if (e.metaKey) parts.push('Meta');
    let main = '';
    if (/^Key[A-Z]$/.test(e.code)) main = e.code.slice(3);
    else if (/^Digit\d$/.test(e.code)) main = e.code.slice(5);
    else if (/^F\d{1,2}$/.test(e.code)) main = e.code;
    else main = e.key?.length === 1 ? e.key.toUpperCase() : (e.key || '');
    if (!main) return '';
    parts.push(main);
    return parts.join('+');
}

export function initShortcutsAndMicroButtons(handlers) {
    registeredHandlers = handlers || {};
    ensureGlobalCaptureHitFallback();
    registerSlashCommands();
    refreshQuickInputBarButtons(true);
    syncContextualMicroButtons();

    if (!domObserver && typeof MutationObserver !== 'undefined') {
        let scheduled = false;
        domObserver = new MutationObserver((mutations) => {
            // 流式生成回复时每帧都在高频刷新聊天文字，期间无需重扫按钮，生成结束有独立事件兜底
            if (scheduled || isGenerating()) return;
            // 忽略本插件弹窗/按钮自身引起的 DOM 变动，减少无意义的重复同步
            const relevant = mutations.some(m => {
                const t = m.target;
                return !(t instanceof Element) || !t.closest('.sts-modal-overlay, .sts-inline-qr-btn, .sts-micro-btn, #sts-wand-menu-entry');
            });
            if (!relevant) return;
            scheduled = true;
            setTimeout(() => {
                scheduled = false;
                if (isGenerating()) return;
                try {
                    syncContextualMicroButtons();
                    refreshQuickInputBarButtons(false);
                } catch (err) {
                    console.warn('[ST-Slimmer] 快捷按钮同步异常:', err);
                }
            }, 900);
        });
        domObserver.observe(document.body, { childList: true, subtree: true });
    }

    if (hotkeyBound) return;
    hotkeyBound = true;
    document.addEventListener('keydown', (e) => {
        if (e.repeat || e.isComposing) return;
        const settings = getSettings();
        if (!settings.hotkeyChatSlim && !settings.hotkeyTxtExport) return;
        const el = document.activeElement;
        // 快捷键录制输入框本身不触发
        if (el?.dataset?.stsHotkeyInput) return;
        const tag = el?.tagName;
        const typing = tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT' || el?.isContentEditable;
        if (typing && !e.altKey && !e.ctrlKey && !e.metaKey) return;
        // 已有本插件弹窗打开时不重复弹出
        if (document.querySelector('.sts-modal-overlay')) return;

        if (settings.hotkeyChatSlim && matchHotkeyString(e, settings.hotkeyChatSlim)) {
            e.preventDefault();
            if (getActiveChatTarget()) registeredHandlers.openCurrentChatSlim?.();
            else registeredHandlers.openDashboard?.('chats');
        } else if (settings.hotkeyTxtExport && matchHotkeyString(e, settings.hotkeyTxtExport)) {
            if (getActiveChatTarget()) {
                e.preventDefault();
                registeredHandlers.openNovelExport?.();
            }
        }
    });
}
