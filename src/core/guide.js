/**
 * 使用指南（分步引导小窗）
 * - 扩展页折叠栏标题处的「?」（使用指南）图标随时打开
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
            <p class="sts-guide-lead">给酒馆减负：清理臃肿的聊天记录，合并重复的角色卡、世界书、预设、正则与美化主题，并梳理插件占用与残留缓存。</p>
            <div class="sts-guide-grid">
                <div class="sts-guide-tile"><i class="fa-solid fa-scissors"></i><b>会话瘦身</b><span>裁掉思维链、状态栏、废稿 swipe 与内嵌大图</span></div>
                <div class="sts-guide-tile"><i class="fa-solid fa-box-archive"></i><b>存档与导出</b><span>全馆存档体积排行、免打开裁剪、导出纯净 TXT</span></div>
                <div class="sts-guide-tile"><i class="fa-solid fa-layer-group"></i><b>资产清理</b><span>批量删除与导入查重合并，使用中的项目自动加锁</span></div>
                <div class="sts-guide-tile"><i class="fa-solid fa-stethoscope"></i><b>缓存与插件</b><span>僵尸配置、浏览器缓存残留、插件体检与体积排行</span></div>
            </div>
            <div class="sts-alert sts-alert-good">自动裁剪出厂<b>全部关闭</b>；任何删除、裁剪前都会汇总确认，可以放心探索。</div>
        `,
    },
    {
        icon: 'fa-door-open',
        title: '从哪里打开',
        html: `
            <ul class="sts-guide-steps">
                ${step('fa-puzzle-piece', `<b>扩展页</b>：「${EXTENSION_DISPLAY_NAME}」折叠栏 → <b>总控台</b>。下方可直接开关「QR 按钮」与「悬浮球」，或点开「面板图标」「查重与联动」分组按需关闭各个入口。`)}
                ${step('fa-bolt', '<b>QR 快捷按钮</b>：所有页面统一显示「总控台」。使用 QR 助手时，可将「总控台」加入白名单，固定显示在输入栏。')}
                ${step('fa-wand-magic-sparkles', '<b>魔棒菜单</b>：输入框左侧魔棒内同样有总控台入口。')}
                ${step('fa-list-check', '<b>原生面板小图标</b>：预设、世界书、角色列表、美化主题按钮旁的同风格图标，正则面板的「体检」按钮，点开即是对应清理窗。')}
                ${step('fa-terminal', '<b>斜杠命令</b>：<code>/slimmer</code>，可加 <code>chat</code> <code>txt</code> <code>storage</code> <code>doctor</code> <code>guide</code>。')}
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
                ${step('fa-code', '<b>正则体检</b>点一次「开始扫描」即可查看五项结果。「全局查重」一起比对全局、当前预设已启用的绑定规则和当前角色卡规则。点「检测外链」才会访问链接。')}
                ${step('fa-palette', '<b>美化体检</b>可试穿主题、检测图片或字体链接并剥离坏链。')}
            </ul>
        `,
    },
    {
        icon: 'fa-stethoscope',
        title: '缓存残留与插件体检',
        html: `
            <ul class="sts-guide-steps">
                ${step('fa-database', '<b>缓存残留清理</b>：清理删角色或卸插件后留下的死记录、浏览器 5MB 缓存、旧快照与缩略图。拿不准的项目默认上锁防误删。')}
                ${step('fa-heart-pulse', '<b>插件体检</b>在「冲突与占用」点「开始扫描」。展开需要核对的项目，先看和故障有关的提示。点「占用分析」查看占比。想查卡顿或报错，请切到「运行排查」。')}
                ${step('fa-stopwatch', '<b>聊天卡顿检测</b>等酒馆加载好，选 30 秒或 60 秒，关掉面板，重复会卡的操作。查闲置卡顿时，保持酒馆在前台即可。没找到原因？重测前勾选「同时排查插件影响」。想做对比，测满后点「保存这次做对比」，手动改一个插件开关，在同一标签页刷新再测。试完记得恢复开关。')}
                ${step('fa-stethoscope', '<b>智能分组排查</b>卡顿、按钮失灵或界面错位时，先保存内容，在「运行排查」选择可暂停的插件。刷新后重复同一操作，不确定就点「没试出来」。快速排查找到一组后，还可以继续查找冲突插件。结束时记得恢复原开关。')}
                ${step('fa-bug', '<b>页面异常记录</b>点异常数量查看处理建议。需要帮忙时，点「复制异常摘要给 AI」并粘贴到 AI 对话里。')}
                ${step('fa-bell', '<b>免梯更新提醒</b>：发布新版本时会自动弹窗提醒一次（不开梯子也能检测），也可随时点扩展页「检查更新」。')}
                ${step('fa-circle-question', '<b>随处小问号</b>：看不懂的地方点旁边的 <b>?</b> 就有简短白话说明。')}
            </ul>
            <div class="sts-alert">随时点扩展页标题旁的「?」（使用指南）图标或输入 <code>/slimmer guide</code> 再次查看。插件纯前端运行，遇到问题在「管理扩展」中停用即可完全还原。</div>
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
