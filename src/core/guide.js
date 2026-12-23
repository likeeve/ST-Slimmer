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
                ${step('fa-crosshairs', '<b>立即裁剪</b>：选范围 → 勾选裁剪项 → 看底部预计释放体积与差异预览 → 执行。生成中会自动拒绝修改。')}
                ${step('fa-tags', '<b>标签规则</b>：点「扫描标签」后，点按标签胶囊在 <b>删除 / 保留 / 去壳</b> 间切换；也可添加前后标签区间。')}
                ${step('fa-shield', '<b>致空保护</b>：某楼裁完会变空时自动拦截并把对应规则标红。')}
                ${step('fa-image', '<b>内嵌大图</b>：Base64 图片可无损转存为本地文件，图片照常显示，存档体积大幅下降。')}
                ${step('fa-weight-hanging', '<b>体积最大的楼层</b>：可一键跳转查看，或只裁剪这一楼。')}
                ${step('fa-rotate', '<b>自动裁剪</b>：每次回复后只保留最近 K 楼完整内容。可对单张卡开启，也可设全局默认；本卡还能保存独立规则。')}
            </ul>
        `,
    },
    {
        icon: 'fa-box-archive',
        title: '全馆存档与 TXT 导出',
        html: `
            <ul class="sts-guide-steps">
                ${step('fa-ranking-star', '<b>存档体积排行</b>：总控台「全馆存档」按需扫描，可筛出空废档与大体积存档。')}
                ${step('fa-scissors', '<b>免打开裁剪</b>：选中旧档后按整档、保留最近 N 楼或指定区间直接裁剪。')}
                ${step('fa-trash-can', '<b>删整档</b>：角色当前使用的存档会自动保护跳过。')}
                ${step('fa-book-open', '<b>导出 TXT</b>：当前会话或任意旧档都能导出，支持排版清洗、区间裁剪、去标签保留正文，导出前可预览。')}
            </ul>
        `,
    },
    {
        icon: 'fa-layer-group',
        title: '资产清理与导入查重',
        html: `
            <ul class="sts-guide-steps">
                ${step('fa-square-check', '<b>批量清理</b>：清理窗默认不勾选任何项；使用中或已上锁的项目需先勾选「解除保护」。')}
                ${step('fa-clone', '<b>导入查重</b>：导入预设、角色卡、世界书、美化主题时识别旧版本，可迁移开关、无损覆盖同名卡（保留全部聊天）、合并重复条目。')}
                ${step('fa-link-slash', '<b>删卡联动</b>：删除角色时可顺带清理它独占绑定的世界书。')}
                ${step('fa-code', '<b>正则体检</b>：区分全局与预设正则，查重并检测失效 / 高危写法。')}
                ${step('fa-palette', '<b>美化主题</b>：试穿预览、上锁保护、ZIP 打包备份、外链图床体检。')}
            </ul>
        `,
    },
    {
        icon: 'fa-stethoscope',
        title: '缓存残留与插件体检',
        html: `
            <ul class="sts-guide-steps">
                ${step('fa-database', '<b>缓存残留</b>：清理 settings.json 里已删角色 / 已卸载插件的配置、浏览器 localStorage 与 IndexedDB 遗留、历史备份、缩略图、闲置快捷回复与背景图。疑似数据默认加锁并附脱敏预览。')}
                ${step('fa-heart-pulse', '<b>插件体检</b>：检测重复安装与冲突，按资源、配置、缓存体积排行；卸载时可选连带清理其数据。')}
                ${step('fa-arrows-rotate', '<b>检查更新</b>：扩展页折叠栏顶部的「检查更新」按钮。')}
                ${step('fa-circle-half-stroke', '弹窗配色自动跟随美化主题，透明或对比度不足时会自动补底色。')}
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
