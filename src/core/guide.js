/**
 * 使用指南（分步引导小窗）
 * - 扩展页折叠栏标题处的「❓ 指南」小按钮随时打开
 * - 初次载入插件（或指南版本更新）时自动弹出一次
 */

import { EXTENSION_DISPLAY_NAME } from './context.js';
import { GUIDE_VERSION, getSettings, saveSettings } from './settings.js';
import { openModal } from './ui-modal.js';

const GUIDE_PAGES = [
    {
        icon: '🧹',
        title: `欢迎使用${EXTENSION_DISPLAY_NAME}`,
        html: `
            <p class="sts-guide-lead">一站式给酒馆「减肥」：清理臃肿的聊天记录、重复的角色卡 / 世界书 / 预设 / 正则 / 美化主题，并排查插件冲突。</p>
            <div class="sts-guide-grid">
                <div class="sts-guide-tile"><b>✂️ 会话瘦身</b><span>裁剪冗余标签与 swipe、Base64 大图无损转存、滑动窗口自动裁剪</span></div>
                <div class="sts-guide-tile"><b>📖 小说导出</b><span>一键导出排版干净的纯文本 TXT</span></div>
                <div class="sts-guide-tile"><b>📊 存档管理</b><span>体积排行、免打开直剪、0~1 楼空废档一键清理</span></div>
                <div class="sts-guide-tile"><b>🗄️ 资产与缓存</b><span>角色 / 世界书 / 预设 / 正则 / 主题 / QR / 历史备份与僵尸设置清理</span></div>
            </div>
            <div class="sts-alert sts-alert-warn">🛡️ 所有「自动裁剪」开关出厂均为<b>关闭</b>，清理与删除前都会二次确认，可放心探索。</div>
        `,
    },
    {
        icon: '🚪',
        title: '从哪里打开？',
        html: `
            <ul class="sts-guide-list">
                <li><b>扩展页</b>：顶栏「扩展」→「🧹 ${EXTENSION_DISPLAY_NAME}」折叠栏 → <i>瘦身总控台</i>。</li>
                <li><b>输入栏快捷按钮</b>：进入聊天后显示 <code>✂️ 瘦身</code> 与 <code>📖 TXT</code>；在首页则显示 <code>📊 聊天管理</code>。</li>
                <li><b>🪄 魔棒菜单</b>：输入框左侧魔棒菜单内也有入口，美化隐藏了快捷栏时可用。</li>
                <li><b>斜杠命令</b>：<code>/slimmer</code>（总控台）、<code>/slimmer chat</code>、<code>/slimmer txt</code>、<code>/slimmer doctor</code>、<code>/slimmer guide</code>。</li>
                <li><b>快捷键</b>：在扩展页点击快捷键输入框后直接按下组合键即可录制（如 <code>Alt+S</code>）。</li>
            </ul>
        `,
    },
    {
        icon: '✂️',
        title: '会话瘦身 & 自动裁剪',
        html: `
            <ul class="sts-guide-list">
                <li>打开<b>当前会话瘦身</b>可按规则清理 AI / 用户楼层中的思维链、HTML 注释、自定义标签（删除 / 保留 / 去壳）。</li>
                <li>修改前会展示<b>前后对比预览</b>，确认后才写入；生成中会自动拒绝修改当前会话。</li>
                <li><b>滑动窗口自动裁剪</b>：开启后每次生成结束只保留最近 N 楼的完整内容，可全局开启，也可对单个角色卡独立设置。</li>
                <li>快捷按钮上出现 <span class="sts-auto-dot"></span> 绿点，表示当前会话已启用自动裁剪。</li>
            </ul>
        `,
    },
    {
        icon: '🗂️',
        title: '资产清理与导入查重',
        html: `
            <ul class="sts-guide-list">
                <li>预设、世界书、角色列表、正则、美化主题面板的原生按钮旁会多出一个<b>同风格小图标</b>，点开即是多选清理窗。</li>
                <li>清理窗<b>默认零勾选</b>；正在使用 / 已上锁的项目需先勾选「解除保护」才能选中。</li>
                <li>导入预设、角色卡、世界书、主题时会自动<b>查重</b>：可迁移旧预设开关、无损覆盖同名卡（保留全部聊天）、合并重复世界书条目。</li>
                <li>删除角色时可顺带清理其<b>独占绑定</b>的世界书。</li>
            </ul>
        `,
    },
    {
        icon: '🩺',
        title: '插件体检 & 小贴士',
        html: `
            <ul class="sts-guide-list">
                <li><b>插件体检</b>会检测重复安装与已知冲突的扩展，支持仅禁用或物理删除。</li>
                <li>弹窗配色会自动跟随酒馆主题，并在背景全透明或前背景色差过小时自动补实底色、拉开文字对比度。</li>
                <li>扩展页折叠栏内的复选框可单独关闭任意快捷图标或导入拦截，按需精简界面。</li>
                <li>插件完全运行在前端并做了异常隔离，出现问题时在「管理扩展」中停用即可完全还原。</li>
            </ul>
            <div class="sts-alert">💡 随时点击扩展页标题旁的 <b>❓ 指南</b> 或输入 <code>/slimmer guide</code> 再次查看本指南。</div>
        `,
    },
];

let guideOpen = false;

function markGuideSeen() {
    const settings = getSettings();
    if (settings.guideSeenVersion !== GUIDE_VERSION) {
        settings.guideSeenVersion = GUIDE_VERSION;
        saveSettings();
    }
}

/**
 * 打开使用指南
 * @param {{ onClose?: Function }} [options]
 */
export function openGuideModal({ onClose = null } = {}) {
    if (guideOpen) return;
    guideOpen = true;

    let page = 0;
    const { body, footer, close, setTitle } = openModal({
        id: 'sts-guide-modal',
        title: '',
        size: 'compact',
        onClose: () => {
            guideOpen = false;
            markGuideSeen();
            if (typeof onClose === 'function') onClose();
        },
    });

    const dots = document.createElement('div');
    dots.className = 'sts-guide-dots';
    const dotEls = GUIDE_PAGES.map((_, i) => {
        const d = document.createElement('button');
        d.type = 'button';
        d.className = 'sts-guide-dot';
        d.setAttribute('aria-label', `第 ${i + 1} 页`);
        d.onclick = () => go(i);
        dots.appendChild(d);
        return d;
    });

    const actions = document.createElement('div');
    actions.className = 'sts-footer-actions';
    const prevBtn = document.createElement('button');
    prevBtn.type = 'button';
    prevBtn.className = 'sts-btn';
    prevBtn.textContent = '上一步';
    prevBtn.onclick = () => go(page - 1);
    const nextBtn = document.createElement('button');
    nextBtn.type = 'button';
    nextBtn.className = 'sts-btn sts-btn-primary';
    nextBtn.onclick = () => (page >= GUIDE_PAGES.length - 1 ? close() : go(page + 1));
    actions.append(prevBtn, nextBtn);
    footer.append(dots, actions);

    function go(index) {
        page = Math.max(0, Math.min(GUIDE_PAGES.length - 1, index));
        const p = GUIDE_PAGES[page];
        setTitle(`<span>${p.icon}</span><span>${p.title}</span><span class="sts-guide-step">${page + 1} / ${GUIDE_PAGES.length}</span>`);
        body.innerHTML = `<div class="sts-view-stage sts-guide-page">${p.html}</div>`;
        body.scrollTop = 0;
        dotEls.forEach((d, i) => d.classList.toggle('active', i === page));
        prevBtn.disabled = page === 0;
        nextBtn.textContent = page >= GUIDE_PAGES.length - 1 ? '开始使用 🎉' : '下一步';
    }

    // 指南内支持左右方向键翻页
    body.closest('.sts-modal')?.addEventListener('keydown', (e) => {
        if (e.key === 'ArrowRight') go(page + 1);
        else if (e.key === 'ArrowLeft') go(page - 1);
    });

    go(0);
}

/**
 * 是否需要在本次载入时自动弹出指南
 */
export function shouldAutoShowGuide() {
    const seen = Number(getSettings().guideSeenVersion) || 0;
    return seen < GUIDE_VERSION;
}
