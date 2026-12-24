/**
 * 快捷回复栏 (#qr--bar) 原生跟随按钮 + QR助手 (qr-assistant) 注册联动 + 旧版 QuickReply 兼容 + 魔棒菜单 + /slimmer 斜杠命令 + 原生面板微图标
 */

import { EXTENSION_DISPLAY_NAME, getActiveChatTarget, getSTContext, notify, safeAsync, safeImport } from './context.js';
import { getEffectiveChatSlimConfig, getSettings } from './settings.js';

const NATIVE_QR_SET_NAME = 'ST-Slimmer';
const STS_QR_BAR_FALLBACK_CLASS = 'sts-qr-bar';
const STS_QR_COMBINED_WRAP_ATTR = 'data-sts-qr-combined-wrap';
const STS_QR_GROUP_ID = 'sts-qr-buttons';
const QUICK_ACTION_SPECS = [
    {
        id: 'sts-qr-btn-manage',
        cmd: '/slimmer',
        label: '聊天管理',
        title: '打开酒馆瘦身总控台与全馆聊天管理',
        chatOnly: false,
    },
    {
        id: 'sts-qr-btn-slim',
        cmd: '/slimmer chat',
        label: '瘦身',
        title: '当前会话瘦身',
        chatOnly: true,
    },
    {
        id: 'sts-qr-btn-txt',
        cmd: '/slimmer txt',
        label: '导出TXT',
        title: '导出纯净小说 TXT',
        chatOnly: true,
    },
];
const STS_QR_BTN_IDS = new Set(QUICK_ACTION_SPECS.map(spec => spec.id));

let registeredHandlers = {};
let lazyDrawerSyncBound = false;
let postReadyRetryTimer = null;
let slashRegistered = false;
let qrSyncInFlight = null;
let qrWaitTimer = null;
let qrWaitAttempts = 0;
let qrEnableWatchBound = false;
let sendFormObserver = null;
let observedSendFormEl = null;
let popoutHostObserver = null;
let qrRemountScheduled = false;
let qrGroupEl = null;
let legacyQrMigrated = false;
let legacyDomCleaned = false;
const qrExecutionBridges = new WeakMap();

function getStandaloneSlimmerCommand(message) {
    const match = /^\/(?:slimmer|slim)(?:\s+(chat|txt|storage|cache|doctor|guide|help))?$/i.exec(String(message || '').trim());
    return match ? (match[1] || '').toLowerCase() : null;
}

function bridgeNativeQrExecution(qr) {
    if (typeof qr?.onExecute !== 'function') return;
    const previous = qrExecutionBridges.get(qr);
    if (previous?.bridge === qr.onExecute) return;
    const nativeExecute = qr.onExecute;
    // 原生执行入口也可能由快捷回复弹出栏或其他扩展调用，不能只依赖页面点击捕获。
    const bridge = function (...args) {
        const command = getStandaloneSlimmerCommand(args[1]?.message ?? qr.message);
        if (command !== null) return dispatchSlimmerCommand(command);
        return nativeExecute.apply(this, args);
    };
    qrExecutionBridges.set(qr, { bridge });
    qr.onExecute = bridge;
}

function bindQrEnableWatchOnce() {
    if (qrEnableWatchBound || typeof document === 'undefined') return;
    qrEnableWatchBound = true;
    const watchedIds = new Set(['qr--isEnabled', 'qr--isCombined', 'qr--showPopoutButton']);
    document.addEventListener('change', (e) => {
        const targetId = e.target?.id;
        if (!watchedIds.has(targetId)) return;
        setTimeout(() => mountQuickInputActions(), 30);
        // 覆盖原生 QuickReply Settings.save 200ms 防抖后的 ButtonUi.refresh 重建时机
        setTimeout(() => refreshQuickInputBarButtons(true), 260);
    });
}

function bindSafeButtonClick(el, handler, label = '操作失败') {
    const safeHandler = safeAsync(handler, label);
    let lastFired = 0;
    const invoke = (e) => {
        const now = Date.now();
        if (now - lastFired < 240) return;
        lastFired = now;
        e?.preventDefault?.();
        e?.stopPropagation?.();
        safeHandler(e);
    };
    el.addEventListener('click', invoke);
    el.addEventListener('keydown', (e) => {
        if (e.key === 'Enter' || e.key === ' ') invoke(e);
    });
}

/**
 * 清理旧版可能残留在 DOM 中的独立按钮栏与非原生内联按钮（单次页面会话仅执行一次，避免每次切聊天全页扫描 DOM）
 */
function cleanupLegacyInlineDom() {
    if (legacyDomCleaned || typeof document === 'undefined') return;
    legacyDomCleaned = true;
    document.querySelectorAll('.sts-inline-qr-btn').forEach(el => el.remove());
    document.getElementById('sts-qr-bar')?.remove();
    document.getElementById('sts-quick-actions')?.remove();
    document.getElementById('sts-wand-menu-entry')?.remove();
}

/**
 * 🪄 输入框扩展程序菜单 (#extensionsMenu)：始终仅显示单一「酒馆瘦身总控台」按钮
 */
let wandNodes = null;

export function syncMagicWandMenuEntry() {
    if (typeof document === 'undefined') return;
    const menu = document.getElementById('extensionsMenu');
    if (!menu) return;

    if (wandNodes?.home?.isConnected) return;

    const closeWandMenu = () => {
        const $ = globalThis.jQuery;
        if (typeof $ === 'function') $(menu).fadeOut?.(150);
        else menu.style.display = 'none';
    };

    document.getElementById('sts-wand-menu-entry')?.remove();
    document.querySelectorAll('.sts-wand-item').forEach(el => el.remove());

    const el = document.createElement('div');
    el.id = 'sts-wand-home';
    el.className = 'list-group-item flex-container flexGap5 interactable sts-wand-item';
    el.setAttribute('role', 'button');
    el.tabIndex = 0;
    el.innerHTML = `<div class="fa-solid fa-broom extensionsMenuExtensionButton"></div><span>酒馆瘦身总控台</span>`;
    bindSafeButtonClick(el, () => {
        closeWandMenu();
        registeredHandlers.openDashboard?.('overview');
    }, '酒馆瘦身总控台');
    menu.appendChild(el);
    wandNodes = { home: el };
}

const SLIMMER_HELP_TEXT = '打开酒馆瘦身管家（/slimmer 总控台，/slimmer chat 当前会话瘦身，/slimmer txt 导出小说TXT，/slimmer storage 缓存残留清理，/slimmer doctor 插件体检，/slimmer guide 使用指南）';

/**
 * 统一执行 /slimmer 各子指令（供斜杠命令与原生 QR 按钮点击直连桥接共用）
 */
const dispatchSlimmerCommand = safeAsync(async (rawInput = '') => {
    const sub = String(rawInput || '')
        .trim()
        .replace(/^\/(?:slimmer|slim)\b/i, '')
        .trim()
        .toLowerCase();
    if (sub === 'txt') {
        if (getActiveChatTarget()) await registeredHandlers.openNovelExport?.();
        else {
            notify('info', '未进入聊天，已打开全馆存档（点存档右侧「TXT」即可导出）');
            await registeredHandlers.openDashboard?.('chats');
        }
    } else if (sub === 'chat') {
        if (getActiveChatTarget()) await registeredHandlers.openCurrentChatSlim?.();
        else {
            notify('info', '当前未进入聊天会话，已打开全馆存档管理');
            await registeredHandlers.openDashboard?.('chats');
        }
    } else if (sub === 'guide' || sub === 'help') {
        await registeredHandlers.openGuide?.();
    } else if (sub === 'doctor') {
        await registeredHandlers.openPluginDoctor?.();
    } else if (sub === 'storage' || sub === 'cache') {
        await registeredHandlers.openStorageCleaner?.();
    } else {
        await registeredHandlers.openDashboard?.('overview');
    }
    return '';
}, '执行瘦身快捷指令异常');

let slashRegisterPromise = null;

/**
 * 注册 /slimmer 斜杠命令（兼容 ctx.SlashCommandParser、内部模块直导以及旧版 registerSlashCommand 兜底）
 */
function registerSlashCommands() {
    if (slashRegistered) return;
    const mountWithParser = (parser, SlashCommand, SlashCommandArgument, ARGUMENT_TYPE) => {
        if (!parser?.addCommandObject || !SlashCommand?.fromProps) return false;
        const props = {
            name: 'slimmer',
            aliases: ['slim'],
            callback: async (_args, val) => {
                await dispatchSlimmerCommand(val);
                return '';
            },
            helpString: SLIMMER_HELP_TEXT,
        };
        if (typeof SlashCommandArgument?.fromProps === 'function') {
            props.unnamedArgumentList = [
                SlashCommandArgument.fromProps({
                    description: '子命令：chat / txt / storage / doctor / guide（留空打开总控台）',
                    typeList: ARGUMENT_TYPE?.STRING ? [ARGUMENT_TYPE.STRING] : undefined,
                    isRequired: false,
                }),
            ];
        }
        parser.addCommandObject(SlashCommand.fromProps(props));
        slashRegistered = true;
        return true;
    };

    try {
        const ctx = getSTContext();
        if (mountWithParser(ctx?.SlashCommandParser, ctx?.SlashCommand, ctx?.SlashCommandArgument, ctx?.ARGUMENT_TYPE)) {
            return;
        }
        if (typeof ctx?.registerSlashCommand === 'function') {
            ctx.registerSlashCommand('slimmer', async (_args, val) => {
                await dispatchSlimmerCommand(val);
                return '';
            }, ['slim'], SLIMMER_HELP_TEXT);
            slashRegistered = true;
            return;
        }
    } catch (err) {
        console.warn('[ST-Slimmer] 通过 context 注册 /slimmer 命令失败，尝试模块兜底:', err);
    }

    if (!slashRegisterPromise) {
        slashRegisterPromise = (async () => {
            try {
                const [pMod, cMod, aMod] = await Promise.all([
                    safeImport('../../../../../slash-commands/SlashCommandParser.js'),
                    safeImport('../../../../../slash-commands/SlashCommand.js'),
                    safeImport('../../../../../slash-commands/SlashCommandArgument.js'),
                ]);
                if (!slashRegistered) {
                    mountWithParser(pMod?.SlashCommandParser, cMod?.SlashCommand, aMod?.SlashCommandArgument, aMod?.ARGUMENT_TYPE);
                }
            } catch {}
        })().finally(() => { slashRegisterPromise = null; });
    }
}

let quickActionClickBound = false;

function bindQuickActionEvents() {
    if (quickActionClickBound) return;
    quickActionClickBound = true;
    let lastQuickFiredAt = 0;

    const triggerQuickButton = safeAsync(async (event, button) => {
        const command = button.dataset.stsQuickCommand;
        if (!QUICK_ACTION_SPECS.some(spec => spec.cmd === command)) return;
        const now = Date.now();
        if (now - lastQuickFiredAt < 240) {
            event.preventDefault();
            event.stopImmediatePropagation();
            return;
        }
        lastQuickFiredAt = now;
        event.preventDefault();
        event.stopImmediatePropagation();
        await dispatchSlimmerCommand(command);
    }, '执行瘦身快捷指令异常');

    const resolveTargetQuickButton = (event) => {
        const t = event.target;
        if (!(t instanceof Element)) return null;
        const btn = t.closest('[data-sts-quick-command]');
        if (!btn) return null;
        const group = qrGroupEl?.isConnected ? qrGroupEl : document.getElementById(STS_QR_GROUP_ID);
        return group?.contains(btn) ? btn : null;
    };

    // 对齐酒馆助手 @pointerdown.prevent：点击快捷栏按钮时不抢夺聊天输入框焦点，避免手机端软键盘闪退
    document.addEventListener('pointerdown', (event) => {
        if (resolveTargetQuickButton(event)) event.preventDefault();
    });

    // 通过自身的 DOM 标记派发事件，按钮被主题重绘或克隆后仍可使用
    document.addEventListener('click', (event) => {
        const button = resolveTargetQuickButton(event);
        if (!button || button.getAttribute('aria-disabled') === 'true') return;
        triggerQuickButton(event, button);
    }, true);

    document.addEventListener('keydown', (event) => {
        if (event.key !== 'Enter' && event.key !== ' ') return;
        const button = resolveTargetQuickButton(event);
        if (!button || button.getAttribute('aria-disabled') === 'true') return;
        triggerQuickButton(event, button);
    }, true);
}

function getQuickReplyV2Settings() {
    const qrV2 = getSTContext()?.extensionSettings?.quickReplyV2;
    const isCombinedDom = document.getElementById('qr--isCombined');
    const isEnabledDom = document.getElementById('qr--isEnabled');
    return {
        isEnabled: Boolean(qrV2?.isEnabled ?? isEnabledDom?.checked),
        isCombined: Boolean(qrV2?.isCombined ?? isCombinedDom?.checked),
        isPopout: Boolean(qrV2?.isPopout),
    };
}

function isOwnQrNode(node) {
    if (!(node instanceof Element)) return false;
    return node.id === STS_QR_GROUP_ID
        || node.classList.contains(STS_QR_BAR_FALLBACK_CLASS)
        || node.hasAttribute(STS_QR_COMBINED_WRAP_ATTR)
        || node.hasAttribute('data-sts-quick-command');
}

/**
 * 仅对 #send_form 建立极轻量级观察器（对齐酒馆助手 use_button_destination_element.ts）：
 * 聊天消息流式渲染发生在 #chat，不会触发 #send_form 的 childList 变动；
 * 而当原生 QuickReply 刷新重建 #qr--bar 或切换独立浮动窗时，能在同一微任务内无闪烁重挂按钮。
 */
function ensureSendFormQrObserver() {
    if (typeof document === 'undefined' || typeof MutationObserver === 'undefined') return;
    const sendForm = document.getElementById('send_form');
    if (!sendForm) return;
    if (sendFormObserver && observedSendFormEl === sendForm) return;

    sendFormObserver?.disconnect();
    observedSendFormEl = sendForm;
    sendFormObserver = new MutationObserver((mutations) => {
        if (qrRemountScheduled || !getSettings().showQrBarButtons) return;
        const shouldUpdate = mutations.some((mutation) => {
            if (mutation.type !== 'childList') return false;
            const target = mutation.target;
            // O(1) 忽略输入框字数统计、发送/停止按钮与第三方输入小组件的子树变动，仅关注 #send_form 与快捷回复栏容器
            if (
                target !== sendForm
                && target?.id !== 'qr--bar'
                && !target?.classList?.contains('qr--buttons')
            ) {
                return false;
            }
            for (const node of mutation.addedNodes) {
                if (!(node instanceof Element) || isOwnQrNode(node)) continue;
                if (
                    node.id === 'qr--bar'
                    || node.classList.contains('qr--buttons')
                    || node.classList.contains('qr--button')
                ) {
                    return true;
                }
            }
            for (const node of mutation.removedNodes) {
                if (!(node instanceof Element)) continue;
                if (
                    (!isOwnQrNode(node) && (node.id === 'qr--bar' || node.classList.contains('qr--buttons')))
                    || (node.id === STS_QR_GROUP_ID && !node.isConnected)
                ) {
                    return true;
                }
            }
            return false;
        });

        if (!shouldUpdate) return;
        qrRemountScheduled = true;
        queueMicrotask(() => {
            qrRemountScheduled = false;
            mountQuickInputActions();
        });
    });
    sendFormObserver.observe(sendForm, { childList: true, subtree: true });
}

function syncPopoutHostObserver(active) {
    if (!active || typeof document === 'undefined' || typeof MutationObserver === 'undefined' || !document.body) {
        if (popoutHostObserver) {
            popoutHostObserver.disconnect();
            popoutHostObserver = null;
        }
        return;
    }
    if (popoutHostObserver) return;
    // 仅在开启浮动快捷窗时监听 body 顶层子节点（subtree: false，绝不触碰聊天消息流），捕获 #qr--popout 重建或关闭
    popoutHostObserver = new MutationObserver((mutations) => {
        if (qrRemountScheduled) return;
        const touchedPopout = mutations.some(m =>
            [...m.addedNodes, ...m.removedNodes].some(n => n instanceof Element && n.id === 'qr--popout'),
        );
        if (!touchedPopout) return;
        qrRemountScheduled = true;
        queueMicrotask(() => {
            qrRemountScheduled = false;
            mountQuickInputActions();
        });
    });
    popoutHostObserver.observe(document.body, { childList: true, subtree: false });
}

/**
 * 对接「QR助手 (qr-assistant)」开放第三方按钮注册表 window.qrAssistantExtensionApi：
 * 注册三个快捷按钮的 dom_id / group_name / button_name，让开启 QR助手的用户可在小火箭菜单与白名单管理中正常使用本插件按钮。
 */
function syncQrAssistantRegistry(enabled, slimLabel = '瘦身') {
    const win = globalThis.window || globalThis;
    if (!win) return;
    if (!enabled) {
        if (Array.isArray(win.qrAssistantExtensionApi)) {
            const api = win.qrAssistantExtensionApi;
            for (let i = api.length - 1; i >= 0; i--) {
                if (STS_QR_BTN_IDS.has(api[i]?.dom_id)) api.splice(i, 1);
            }
        }
        return;
    }
    if (!Array.isArray(win.qrAssistantExtensionApi)) {
        win.qrAssistantExtensionApi = [];
    }
    const api = win.qrAssistantExtensionApi;
    for (const spec of QUICK_ACTION_SPECS) {
        const buttonName = spec.cmd === '/slimmer chat' ? slimLabel : spec.label;
        const existing = api.find(item => item?.dom_id === spec.id);
        if (existing) {
            existing.group_name = EXTENSION_DISPLAY_NAME;
            existing.button_name = buttonName;
        } else {
            api.push({
                dom_id: spec.id,
                group_name: EXTENSION_DISPLAY_NAME,
                button_name: buttonName,
            });
        }
    }
}

/**
 * 若「QR助手」当前处于启用态，在按钮刚插入 DOM 时即同步预标其显隐类，避免等待其 200ms 防抖观察器导致首帧闪烁
 */
function applyInitialQrAssistantClass(btn, domId) {
    if (typeof document === 'undefined' || !document.body?.classList?.contains('qra-enabled')) return;
    const qraSettings = getSTContext()?.extensionSettings?.['qr-assistant'];
    if (qraSettings?.enabled === false) return;
    const whitelist = Array.isArray(qraSettings?.whitelist) ? qraSettings.whitelist : [];
    btn.classList.add(whitelist.includes(domId) ? 'qrq-whitelisted-original' : 'qrq-hidden-by-plugin');
}

function notifyQrAssistantRefresh() {
    const qrm = (globalThis.window || globalThis)?.quickReplyMenu;
    if (!qrm) return;
    try {
        qrm.applyWhitelistDOMChanges?.();
        if (typeof document !== 'undefined' && document.getElementById('qrq-non-whitelisted-list')) {
            qrm.populateWhitelistManagementUI?.();
        }
    } catch {}
}

function unmountQuickInputActions() {
    syncQrAssistantRegistry(false);
    if (typeof document === 'undefined') return;
    syncPopoutHostObserver(false);
    if (sendFormObserver) {
        sendFormObserver.disconnect();
        sendFormObserver = null;
        observedSendFormEl = null;
    }
    const group = document.getElementById(STS_QR_GROUP_ID) || qrGroupEl;
    const hadGroup = Boolean(group);
    const parent = group?.parentElement;
    group?.remove();
    qrGroupEl = null;
    if (parent?.hasAttribute?.(STS_QR_COMBINED_WRAP_ATTR) && parent.children.length === 0) {
        parent.remove();
    }
    document.querySelectorAll(`div[id="qr--bar"].${STS_QR_BAR_FALLBACK_CLASS}`).forEach((bar) => {
        if (bar.children.length === 0) bar.remove();
    });
    if (hadGroup) notifyQrAssistantRefresh();
}

/**
 * 解析真正的快捷回复栏挂载目标（对齐酒馆助手 JS-Slash-Runner 的 #qr--bar 融入方案）：
 * 1. 若原生快捷回复开启了浮动窗 (#qr--popout > .qr--body)，跟随挂载至浮动窗；
 * 2. 否则全局查找真正的 #qr--bar（兼容被美化主题挪出 #send_form 的 #qr--bar 与酒馆助手 .TH--qr--bar，并清理多余兜底栏）；
 * 3. 若未开启原生快捷回复且页面尚无 #qr--bar，则在 #send_form 内创建同构的 #qr--bar.flex-container.flexGap5；
 * 4. 若勾选了「合并快捷回复集为一行 (isCombined)」，则挂载进外层 .qr--buttons 容器以通过原生 display:contents 同行混排。
 */
function resolveQrButtonDestination(existingGroup = null) {
    const { isEnabled, isCombined, isPopout } = getQuickReplyV2Settings();
    let qrRoot = null;

    const popoutBody = isEnabled && isPopout
        ? document.querySelector('#qr--popout > .qr--body')
        : null;
    syncPopoutHostObserver(Boolean(isEnabled && isPopout));

    if (popoutBody) {
        qrRoot = popoutBody;
    } else {
        const sendForm = document.getElementById('send_form');
        const allBars = [...document.querySelectorAll('div[id="qr--bar"]')];
        const externalBars = allBars.filter(el => !el.classList.contains(STS_QR_BAR_FALLBACK_CLASS));

        if (externalBars.length > 0) {
            qrRoot = externalBars.find(el => !el.classList.contains('TH--qr--bar')) || externalBars[0];
        } else if (allBars.length > 0) {
            qrRoot = allBars[0];
        } else if (sendForm) {
            const fallbackBar = document.createElement('div');
            fallbackBar.id = 'qr--bar';
            fallbackBar.className = `${STS_QR_BAR_FALLBACK_CLASS} flex-container flexGap5`;
            sendForm.insertBefore(fallbackBar, sendForm.firstChild);
            qrRoot = fallbackBar;
        }
    }

    if (!qrRoot) return null;

    let destination = qrRoot;
    if (isCombined) {
        let combinedWrap = [...qrRoot.children].find(
            el => el.classList?.contains('qr--buttons') && !el.id,
        );
        if (!combinedWrap) {
            combinedWrap = document.createElement('div');
            combinedWrap.className = 'qr--buttons';
            combinedWrap.setAttribute(STS_QR_COMBINED_WRAP_ATTR, '1');
            const popoutTrigger = qrRoot.querySelector(':scope > #qr--popoutTrigger');
            if (popoutTrigger) popoutTrigger.insertAdjacentElement('afterend', combinedWrap);
            else qrRoot.insertBefore(combinedWrap, qrRoot.firstChild);
        }
        destination = combinedWrap;
    }

    if (existingGroup && existingGroup.parentElement !== destination) {
        destination.appendChild(existingGroup);
    }

    if (!isCombined) {
        [...qrRoot.children]
            .filter(el => el.hasAttribute?.(STS_QR_COMBINED_WRAP_ATTR) && el.children.length === 0)
            .forEach(el => el.remove());
    }

    document.querySelectorAll(`div[id="qr--bar"].${STS_QR_BAR_FALLBACK_CLASS}`).forEach((bar) => {
        if (bar !== qrRoot) bar.remove();
    });

    return destination;
}

function createQrActionButton(spec) {
    const btn = document.createElement('div');
    btn.id = spec.id;
    btn.className = 'qr--button menu_button interactable sts-qr-btn';
    btn.setAttribute('role', 'button');
    btn.tabIndex = 0;
    btn.dataset.stsQuickCommand = spec.cmd;
    btn.title = spec.title;
    applyInitialQrAssistantClass(btn, spec.id);

    const label = document.createElement('div');
    label.className = 'qr--button-label';
    label.textContent = spec.label;
    btn.appendChild(label);
    return btn;
}

function mountQuickInputActions() {
    if (typeof document === 'undefined') return;
    document.documentElement.classList.add('sts-direct-quick-actions');
    cleanupLegacyInlineDom();

    if (!getSettings().showQrBarButtons) {
        unmountQuickInputActions();
        return;
    }

    const active = getActiveChatTarget();
    const inChat = Boolean(active);
    const eff = active ? getEffectiveChatSlimConfig(active.profileKey) : null;
    const autoEnabled = Boolean(eff?.autoEnabled);
    const slimLabel = autoEnabled ? '瘦身 · 自动' : '瘦身';
    syncQrAssistantRegistry(true, slimLabel);

    ensureSendFormQrObserver();
    bindQuickActionEvents();

    let group = document.getElementById(STS_QR_GROUP_ID) || qrGroupEl;
    const prevParent = group?.parentElement || null;
    const destination = resolveQrButtonDestination(group);
    if (!destination) return;

    let structureChanged = false;
    if (!group) {
        group = document.createElement('div');
        group.id = STS_QR_GROUP_ID;
        group.className = 'qr--buttons sts-qr-buttons';
        structureChanged = true;
    }
    qrGroupEl = group;
    if (group.parentElement !== destination) {
        destination.appendChild(group);
        structureChanged = true;
    } else if (prevParent !== destination) {
        structureChanged = true;
    }

    const visibleSpecs = QUICK_ACTION_SPECS.filter(spec => (spec.chatOnly ? inChat : !inChat));
    const modeKey = inChat ? 'chat' : 'home';

    if (group.dataset.stsMode !== modeKey || group.children.length !== visibleSpecs.length) {
        group.replaceChildren(...visibleSpecs.map(spec => createQrActionButton(spec)));
        group.dataset.stsMode = modeKey;
        structureChanged = true;
    }

    for (const spec of visibleSpecs) {
        const button = [...group.children].find(el => el.dataset?.stsQuickCommand === spec.cmd);
        if (!button) continue;
        const nextLabel = spec.cmd === '/slimmer chat' ? slimLabel : spec.label;
        const nextTitle = spec.cmd === '/slimmer chat' && autoEnabled
            ? `当前会话瘦身（自动滑动裁剪已开启：保留最近 ${eff.keepFloors} 楼）`
            : spec.title;
        const labelEl = button.querySelector('.qr--button-label') || button;
        if (labelEl.textContent !== nextLabel) labelEl.textContent = nextLabel;
        if (button.title !== nextTitle) button.title = nextTitle;
    }

    if (structureChanged) notifyQrAssistantRefresh();
}

/** 迁移旧版自动创建的快捷回复；保留集合和用户自行加入的脚本。 */
async function syncNativeQuickReplySet(force = false) {
    if (legacyQrMigrated && !force) return;
    const qrApi = globalThis.quickReplyApi;
    if (typeof qrApi?.getSetByName !== 'function') {
        if (qrWaitAttempts < 4 && !qrWaitTimer) {
            qrWaitAttempts++;
            qrWaitTimer = setTimeout(() => {
                qrWaitTimer = null;
                syncNativeQuickReplySet(false).catch(() => {});
            }, qrWaitAttempts * 800);
        } else if (qrWaitAttempts >= 4) {
            legacyQrMigrated = true;
        }
        return;
    }
    qrWaitAttempts = 0;
    legacyQrMigrated = true;
    const set = qrApi.getSetByName(NATIVE_QR_SET_NAME);
    if (!Array.isArray(set?.qrList)) return;
    let changed = false;
    for (const qr of set.qrList) {
        bridgeNativeQrExecution(qr);
        if (QUICK_ACTION_SPECS.some(spec => spec.cmd === String(qr.message || '').trim().toLowerCase()) && !qr.isHidden) {
            qr.isHidden = true;
            changed = true;
        }
    }
    if (changed) set.rerender?.();
    const hasCustomReplies = set.qrList.some(qr => !QUICK_ACTION_SPECS.some(spec => spec.cmd === String(qr.message || '').trim().toLowerCase()));
    if (!hasCustomReplies && qrApi.listGlobalSets?.().includes(NATIVE_QR_SET_NAME)) {
        qrApi.removeGlobalSet?.(NATIVE_QR_SET_NAME);
    }
}

/**
 * 刷新快捷回复栏与魔棒菜单状态
 * @param {boolean} [force=false] 保留旧调用签名；每次刷新均同步快捷入口
 */
export function refreshQuickInputBarButtons(force = false) {
    if (typeof document === 'undefined') return;
    registerSlashCommands();
    mountQuickInputActions();
    syncMagicWandMenuEntry();

    if (legacyQrMigrated && !force) return;
    const pending = (qrSyncInFlight || Promise.resolve())
        .then(() => syncNativeQuickReplySet(force))
        .catch(err => console.warn('[ST-Slimmer] 同步原生快捷回复异常:', err))
        .finally(() => {
            if (qrSyncInFlight === pending) qrSyncInFlight = null;
        });
    qrSyncInFlight = pending;
    return pending;
}

/**
 * 1:1 克隆相邻原生按钮结构注入微图标，且点击时只打开对应单一功能小窗口
 */
function ensureMicroButton({ id, enabled, anchorSelectors, iconName, text = '', title, onClick }) {
    const existing = document.getElementById(id);
    if (!enabled) {
        existing?.remove();
        return true;
    }
    if (existing?.isConnected) return true;

    let anchor = null;
    for (const sel of anchorSelectors) {
        const el = document.querySelector(sel);
        if (el && el.parentElement) {
            anchor = el;
            break;
        }
    }
    if (!anchor) return false;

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

    bindSafeButtonClick(btn, onClick, title);
    anchor.insertAdjacentElement('afterend', btn);
    return true;
}

const MICRO_BUTTON_IDS = [
    ['showPresetMicroBtn', 'sts-micro-preset-btn'],
    ['showWorldMicroBtn', 'sts-micro-world-btn'],
    ['showCharMicroBtn', 'sts-micro-char-btn'],
    ['showRegexMicroBtn', 'sts-micro-regex-btn'],
    ['showThemeMicroBtn', 'sts-micro-theme-btn'],
];

export function areAllMicroButtonsMounted() {
    const settings = getSettings();
    for (const [key, id] of MICRO_BUTTON_IDS) {
        if (settings[key] && !document.getElementById(id)?.isConnected) return false;
    }
    return true;
}

function areAllEnabledAnchorsMounted() {
    if (!wandNodes?.home?.isConnected) return false;
    const settings = getSettings();
    if (settings.showQrBarButtons && !document.getElementById(STS_QR_GROUP_ID)?.isConnected) return false;
    return areAllMicroButtonsMounted();
}

/**
 * 零 document.body MutationObserver 懒补挂方案（对齐酒馆原生面板生命周期）：
 * 1. 所有核心面板在 APP_READY 时已加载就绪，APP_READY 后仅在空闲时补检一次以兼容晚加载美化脚本；
 * 2. 若个别面板（如内置正则被禁用后又开启、或动态顶栏折叠抽屉）尚未挂载，在用户点开顶栏抽屉时按需补挂，
 *    彻底杜绝在聊天渲染/切卡期间对 document.body 开启 subtree:true 全局 DOM 监听！
 */
function bindLazyDrawerAnchorSyncOnce() {
    if (lazyDrawerSyncBound || typeof document === 'undefined') return;
    lazyDrawerSyncBound = true;
    document.addEventListener('click', (e) => {
        if (areAllEnabledAnchorsMounted()) return;
        const t = e.target;
        if (!(t instanceof Element)) return;
        const topHolder = document.getElementById('top-settings-holder');
        if (!topHolder || !topHolder.contains(t)) return;
        if (t.closest('.drawer-toggle, .inline-drawer-toggle')) {
            requestAnimationFrame(() => {
                syncMagicWandMenuEntry();
                syncContextualMicroButtons();
            });
        }
    });
}

export function schedulePostReadyAnchorSync() {
    clearTimeout(postReadyRetryTimer);
    postReadyRetryTimer = setTimeout(() => {
        postReadyRetryTimer = null;
        if (areAllEnabledAnchorsMounted()) return;
        const run = () => {
            if (!slashRegistered) registerSlashCommands();
            syncMagicWandMenuEntry();
            mountQuickInputActions();
            syncContextualMicroButtons();
        };
        if (typeof globalThis.requestIdleCallback === 'function') {
            globalThis.requestIdleCallback(run, { timeout: 1500 });
        } else {
            run();
        }
    }, 1200);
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
        iconName: 'fa-palette',
        title: '美化主题清理与体检',
        onClick: () => registeredHandlers.openThemeCleanup?.(),
    });
}

export function initShortcutsAndMicroButtons(handlers) {
    registeredHandlers = handlers || {};
    bindQrEnableWatchOnce();
    bindLazyDrawerAnchorSyncOnce();
    registerSlashCommands();
    refreshQuickInputBarButtons(false);
    syncContextualMicroButtons();
}
