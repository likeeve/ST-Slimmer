/**
 * 使用指南（分步引导小窗）
 * - 扩展页折叠栏标题处的「指南」小按钮随时打开
 * - 初次载入插件（或指南版本更新）时自动弹出一次
 */

import { EXTENSION_DISPLAY_NAME } from './context.js';
import { GUIDE_VERSION, getSettings, saveSettings } from './settings.js';
import { openModal } from './ui-modal.js';

const step = (icon, html) => `<li><i class="fa-solid ${icon}"></i><div>${html}</div></li>`;

const GUIDE_PAGES = [
    {
        icon: 'fa-broom',
        title: `欢迎使用${EXTENSION_DISPLAY_NAME}`,
        html: `
            <p class="sts-guide-lead">给酒馆减负：清理臃肿的聊天记录，合并重复的角色卡、世界书、预设、正则与美化主题，并排查插件冲突和残留缓存。</p>
            <div class="sts-guide-grid">
                <div class="sts-guide-tile"><i class="fa-solid fa-scissors"></i><b>会话瘦身</b><span>裁掉思维链、状态栏、废稿 swipe 与内嵌大图</span></div>
                <div class="sts-guide-tile"><i class="fa-solid fa-box-archive"></i><b>存档与导出</b><span>全馆存档体积排行、免打开裁剪、导出纯净 TXT</span></div>
                <div class="sts-guide-tile"><i class="fa-solid fa-layer-group"></i><b>资产清理</b><span>批量删除与导入查重合并，使用中的项目自动加锁</span></div>
                <div class="sts-guide-tile"><i class="fa-solid fa-stethoscope"></i><b>缓存与插件</b><span>僵尸配置、浏览器缓存残留、插件冲突与负载</span></div>
            </div>
            <div class="sts-alert sts-alert-good">自动裁剪出厂<b>全部关闭</b>；任何删除、裁剪前都会汇总确认，可以放心探索。</div>
        `,
    },
    {
        icon: 'fa-door-open',
        title: '从哪里打开',
        html: `
            <ul class="sts-guide-steps">
                ${step('fa-puzzle-piece', `<b>扩展页</b>：「${EXTENSION_DISPLAY_NAME}」折叠栏 → <b>打开总控台</b>。下方分组可点开，按需关闭各个入口。`)}
                ${step('fa-bolt', '<b>快捷输入栏</b>：聊天内显示「瘦身」「导出TXT」，首页显示「聊天管理」。按钮变成「瘦身 · 自动」表示本会话已开启自动裁剪。')}
                ${step('fa-wand-magic-sparkles', '<b>魔棒菜单</b>：输入框左侧魔棒内同样有对应入口。')}
                ${step('fa-list-check', '<b>原生面板小图标</b>：预设、世界书、角色列表、美化主题按钮旁的同风格图标，正则面板的「查重」按钮，点开即是对应清理窗。')}
                ${step('fa-terminal', '<b>斜杠命令</b>：<code>/slimmer</code>，可加 <code>chat</code> <code>txt</code> <code>storage</code> <code>doctor</code> <code>guide</code>。')}
                ${step('fa-keyboard', '<b>快捷键</b>：在扩展页「快捷键」分组里点输入框，直接按下组合键（如 <span class="sts-kbd">Alt+S</span>）即可录制。')}
            </ul>
        `,
    },
    {
        icon: 'fa-scissors',
        title: '会话瘦身',
        html: `
            <ul class="sts-guide-steps">
                ${step('fa-crosshairs', '<b>立即裁剪</b>：选好范围与要清理的内容 → 下方单框预览会用<b>红线删除标记</b>直接标出剪掉了哪里，点「查看原文」还能随时看楼层真实格式。')}
                ${step('fa-tags', '<b>自动识标签</b>：打开面板会自动找出聊天里的成对标签，点标签胶囊就能在 <b>删 / 留 / 去壳</b> 间切换，不用自己手敲。')}
                ${step('fa-shield', '<b>防空保护</b>：如果某一楼剪完正文会变空，会自动拦住不剪并标红提醒。')}
                ${step('fa-image', '<b>内嵌大图转存</b>：把聊天里塞着的 Base64 大图转存成独立图片文件，<b>图照常显示，存档立马变小</b>。')}
                ${step('fa-rotate', '<b>自动裁剪</b>：聊满设定楼层后，每次 AI 回复完自动帮早期旧楼层清掉思考草稿和状态栏（默认关闭，按需开启）。')}
            </ul>
        `,
    },
    {
        icon: 'fa-box-archive',
        title: '全馆存档与 TXT 导出',
        html: `
            <ul class="sts-guide-steps">
                ${step('fa-ranking-star', '<b>存档体积排行</b>：总控台「全馆存档」可一键筛出只有开场白的<b>空废档</b>和占空间的大存档。')}
                ${step('fa-scissors', '<b>免打开裁剪 & 看原文</b>：勾选旧档点「配置裁剪」，不用切进角色就能直接看楼层原文、预览标红裁剪效果并批量瘦身。')}
                ${step('fa-trash-can', '<b>删整档防误删</b>：每个角色当前正在用的默认存档会自动保护跳过。')}
                ${step('fa-book-open', '<b>导出小说 TXT</b>：当前聊天或任意旧档都能一键导出干净好读的 TXT，导出前可实时预览。')}
            </ul>
        `,
    },
    {
        icon: 'fa-layer-group',
        title: '资产清理与导入查重',
        html: `
            <ul class="sts-guide-steps">
                ${step('fa-square-check', '<b>防误删保护</b>：所有清理窗默认不勾选任何项；正在用或已上锁的项目默认锁住，真要删时需手动点解锁。')}
                ${step('fa-clone', '<b>导入查重合并</b>：导入预设、角色卡、世界书、美化主题时自动识别旧版本，支持迁移条目开关、无损覆盖同名卡（保留全部聊天）。')}
                ${step('fa-link-slash', '<b>删卡清世界书</b>：删除角色时可顺带清理只属于它的世界书（和其他卡共用的世界书会自动保护）。')}
                ${step('fa-code', '<b>正则与美化体检</b>：查重合并、试穿主题、检测失效卡顿的网图或字体链接并一键剥离坏链。')}
            </ul>
        `,
    },
    {
        icon: 'fa-stethoscope',
        title: '缓存残留与插件体检',
        html: `
            <ul class="sts-guide-steps">
                ${step('fa-database', '<b>缓存残留清理</b>：清理删角色或卸插件后留下的死记录、浏览器 5MB 缓存、旧快照与缩略图。拿不准的项目默认上锁防误删。')}
                ${step('fa-heart-pulse', '<b>插件体检（人话版）</b>：列出重复安装和功能有交叉的插件作排查参考——<b>平时聊天正常就完全不用管</b>；也可查看各插件占用并一键开关或卸载。')}
                ${step('fa-bell', '<b>免梯更新提醒</b>：发布新版本时会自动弹窗提醒一次（不开梯子也能检测），也可随时点扩展页「检查更新」。')}
                ${step('fa-circle-question', '<b>随处小问号</b>：看不懂的地方点旁边的 <b>?</b> 就有简短白话说明。')}
            </ul>
            <div class="sts-alert">随时点扩展页标题旁的「指南」或输入 <code>/slimmer guide</code> 再次查看。插件纯前端运行，遇到问题在「管理扩展」中停用即可完全还原。</div>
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
    const { modal, body, footer, close, setTitle } = openModal({
        id: 'sts-guide-modal',
        title: '',
        onClose: () => {
            guideOpen = false;
            markGuideSeen();
            if (typeof onClose === 'function') onClose();
        },
    });
    modal.style.maxWidth = '560px';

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
    prevBtn.className = 'sts-btn sts-btn-ghost';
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
        setTitle(`<i class="fa-solid ${p.icon}"></i><span>${p.title}</span><span class="sts-guide-step">${page + 1} / ${GUIDE_PAGES.length}</span>`);
        body.innerHTML = `<div class="sts-view-stage sts-guide-page">${p.html}</div>`;
        body.scrollTop = 0;
        dotEls.forEach((d, i) => d.classList.toggle('active', i === page));
        prevBtn.disabled = page === 0;
        nextBtn.textContent = page >= GUIDE_PAGES.length - 1 ? '开始使用' : '下一步';
    }

    // 指南内支持左右方向键翻页
    body.closest('.sts-modal')?.addEventListener('keydown', (e) => {
        if (e.key === 'ArrowRight') go(page + 1);
        else if (e.key === 'ArrowLeft') go(page - 1);
    });

    go(0);
}
