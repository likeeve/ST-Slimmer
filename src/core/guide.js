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
            <p class="sts-guide-lead">给酒馆减负，顺手解决日常使用中的各种小麻烦。</p>
            <div class="sts-guide-grid">
                <div class="sts-guide-tile"><i class="fa-solid fa-bolt"></i><b>便捷操作</b><span>导入查重、旧版合并、异常正则提醒、删卡联动清理。</span></div>
                <div class="sts-guide-tile"><i class="fa-solid fa-scissors"></i><b>会话瘦身</b><span>裁掉思维链、状态栏、废稿 swipe 与内嵌大图。</span></div>
                <div class="sts-guide-tile"><i class="fa-solid fa-layer-group"></i><b>资产管理</b><span>批量清理、存档排行、小说导出、正则与美化体检。</span></div>
                <div class="sts-guide-tile"><i class="fa-solid fa-stethoscope"></i><b>优化与诊断</b><span>一键优化、插件管理、缓存清理与卡顿排查。</span></div>
            </div>
            <div class="sts-alert sts-alert-good">1.2.12 首次加载会重置管家配置。运行监测和「报」悬浮球默认开启，自动裁剪默认关闭。可在扩展面板调整，刷新后保留。</div>
        `,
    },
    {
        icon: 'fa-bolt',
        title: '装上就能用',
        html: `
            <ul class="sts-guide-steps">
                ${step('fa-sliders', '<b>预设导入</b>　更新预设时，可迁移旧版的条目开关与自建条目，不用重新调一遍。')}
                ${step('fa-id-card', '<b>同名角色卡</b>　更新角色卡时可直接覆盖旧卡，保留全部聊天记录。')}
                ${step('fa-book-atlas', '<b>世界书导入</b>　自动识别内容相似的世界书，支持查重合并。')}
                ${step('fa-palette', '<b>美化导入</b>　支持批量导入、识别同源美化和无效文件，默认保留当前美化。')}
                ${step('fa-link-slash', '<b>删卡清世界书</b>　删除角色时可顺带清理它独占的世界书，共用的世界书会自动保护。')}
                ${step('fa-code', '<b>异常正则</b>　切换预设时自动检测失效及高危正则。')}
            </ul>
            <div class="sts-alert">以上功能均可在扩展页「便捷功能」中单独关闭。</div>
        `,
    },
    {
        icon: 'fa-door-open',
        title: '快捷入口与诊断',
        html: `
            <ul class="sts-guide-steps">
                ${step('fa-copy', '<b>悬浮「报」按钮</b>　遇到卡顿或报错？双击复制诊断报告，粘贴给 AI 并描述问题。小球可自由拖动，自动记住位置。')}
                ${step('fa-box-archive', '<b>后台运行记录</b>　本地保留最近约 30 分钟的运行记录，疑似卡死后刷新页面，有机会找回上次的诊断报告。')}
                ${step('fa-bolt', '<b>QR 与魔棒</b>　快捷回复栏和输入框旁的魔棒菜单均可打开总控台。使用 QR 助手时可将「总控台」加入白名单。')}
                ${step('fa-list-check', '<b>面板小图标</b>　预设、世界书、角色列表、美化主题旁新增快捷清理图标，正则面板新增「体检」按钮。')}
                ${step('fa-terminal', '<b>斜杠命令</b>　输入 <code>/slimmer</code> 打开总控台，后接 <code>chat</code> 会话瘦身、<code>txt</code> 小说导出、<code>storage</code> 缓存清理、<code>doctor</code> 插件管理、<code>guide</code> 使用指南。例如 <code>/slimmer txt</code>。')}
            </ul>
            <div class="sts-alert">诊断报告含插件及脚本名称，不会自动发送，请自行决定是否分享。</div>
        `,
    },
    {
        icon: 'fa-scissors',
        title: '会话瘦身与存档管理',
        html: `
            <ul class="sts-guide-steps">
                ${step('fa-crosshairs', '<b>立即裁剪</b>　选好范围与清理内容，下方预览会用红线标出剪掉了哪里，点「查看原文」可对照楼层真实格式。')}
                ${step('fa-tags', '<b>自动识别标签</b>　点标签胶囊即可切换「删 / 留 / 去壳」，剪完正文会变空的楼层自动拦截。')}
                ${step('fa-image', '<b>内嵌大图转存</b>　把聊天里的 Base64 大图转存成独立图片文件，图照常显示，存档立马变小。')}
                ${step('fa-rotate', '<b>自动裁剪</b>　保留最近指定楼层，每次 AI 回复后自动清理旧楼层，支持单卡独立设置。')}
                ${step('fa-ranking-star', '<b>全馆存档</b>　查看体积排行，筛选空废档，无需切进角色即可查看原文、批量裁剪或删除旧档。')}
                ${step('fa-book-open', '<b>导出小说 TXT</b>　当前聊天和旧档都能导出，支持自定义清理规则、排版与实时预览。')}
            </ul>
        `,
    },
    {
        icon: 'fa-layer-group',
        title: '资产清理与一键优化',
        html: `
            <ul class="sts-guide-steps">
                ${step('fa-square-check', '<b>批量清理</b>　集中清理角色卡、预设、世界书与美化主题，正在使用或已上锁的项目默认受到保护。')}
                ${step('fa-code', '<b>正则体检</b>　点「开始扫描」查看五项结果。全局查重可跨全局、预设和角色卡比对规则，点「检测外链」才会访问链接。')}
                ${step('fa-palette', '<b>美化体检</b>　试穿主题、检测图片或字体链接，剥离失效外链。')}
                ${step('fa-database', '<b>缓存残留清理</b>　清理失效的角色关联、可重建的缓存、旧快照与缩略图。')}
                ${step('fa-bolt', '<b>一键优化</b>　根据设备和使用习惯选择优化方案，勾选想修改的酒馆设置，不习惯还能恢复上次配置。')}
                ${step('fa-cloud', '<b>酒馆版本检查</b>　打开一键优化时若联网会自动检查酒馆稳定版，提供更新建议。')}
            </ul>
        `,
    },
    {
        icon: 'fa-puzzle-piece',
        title: '插件管理与排查',
        html: `
            <ul class="sts-guide-steps">
                ${step('fa-puzzle-piece', '<b>全部插件/拓展</b>　点「开始扫描」查看第三方拓展和酒馆助手脚本，支持体积排行与批量管理。')}
                ${step('fa-layer-group', '<b>插件分组管理</b>　自动分类或自建分组，支持整组保护，仅管理第三方拓展。')}
                ${step('fa-trash-can', '<b>卸载残留</b>　清理已卸载插件留下的配置，无法核实归属的数据锁定只读。')}
                ${step('fa-stethoscope', '<b>分组排查</b>　不知道哪个插件引起了问题？跟随引导分组测试，逐步缩小范围，结束后记得恢复原开关。')}
                ${step('fa-bell', '<b>免梯更新提醒</b>　管家发布新版本时自动提醒，也可在扩展页随时「检查更新」。')}
                ${step('fa-circle-question', '<b>随处小问号</b>　看不懂的地方点旁边的「?」就有简短白话说明。')}
            </ul>
            <div class="sts-alert">点扩展页标题旁的「?」或输入 <code>/slimmer guide</code> 可再次查看指南。</div>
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

    let page = 0;
    const { modal, body, footer, close, setTitle } = openModal({
        id: 'sts-guide-modal',
        title: '',
        onClose: () => {
            guideOpen = false;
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
    guideOpen = true;
    // 成功展示即记录，避免用户在关闭前刷新导致重复弹出。
    markGuideSeen();
}
