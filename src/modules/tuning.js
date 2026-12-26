import { escapeHtml, safeAsync } from '../core/context.js';
import { confirmModal, createNumberStepper, openModal } from '../core/ui-modal.js';
import { commitTuning, readTuning, readUndo, recommendedRange, suggestedValue, tuningFields, validTarget } from '../core/tuning.js';

import { getSettings, saveSettings } from '../core/settings.js';
import { baseline, checkRelease, compareVersions, releaseCache, stableVersion } from '../core/tavern-version.js';

const modes = ['均衡推荐', '轻量流畅', '极简省电', '自定义'];

function format(field, value) {
    if (typeof value === 'boolean') return value ? '开' : '关';
    if (field.key === 'chat_truncation') return value ? value + ' 条' : '全部';
    return value + ' FPS';
}

export function versionNote(raw, cache = {}, live = false) {
    const local = stableVersion(raw);
    if (!local) return '未识别为官方稳定版，请通过原发布渠道检查更新';
    const prefix = '酒馆 ' + local + ' · ';
    if (cache.version && cache.checkedAt) {
        const delta = compareVersions(local, cache.version);
        if (live) {
            if (delta < 0) return prefix + '有新版本 ' + cache.version;
            if (delta === 0) return prefix + '已是最新稳定版';
            return prefix + '高于官方稳定版 ' + cache.version;
        }
        if (delta < 0) return prefix + '上次检测到新版本 ' + cache.version;
        if (cache.fresh) return prefix + '上次检查未发现更新';
    }
    return prefix + (compareVersions(local, baseline) < 0
        ? '低于参考版 ' + baseline + '，建议检查更新' : '暂未确认最新版本');
}

function mountVersion(body) {
    const raw = document.getElementById('version_display')?.textContent;
    const panel = body.querySelector('.sts-tune-version');
    const note = panel.querySelector('summary span');
    const info = panel.querySelector('small');
    const reminder = panel.querySelector('.sts-tune-save-reminder');
    const check = panel.querySelector('button');
    const toggle = panel.querySelector('input');
    toggle.checked = getSettings().checkTavernVersion;
    const local = stableVersion(raw);
    if (!local) {
        note.textContent = versionNote(raw);
        panel.querySelector('div').hidden = true;
        return;
    }

    function show(cache, live = false) {
        note.textContent = versionNote(raw, cache, live);
        reminder.hidden = !cache.checkedAt || !cache.version || compareVersions(local, cache.version) >= 0;
        const last = cache.checkedAt ? '上次成功检查 ' + new Date(cache.checkedAt).toLocaleString() : '';
        info.textContent = (cache.failed ? '暂时无法联网。' : '') + last;
    }
    async function refresh(manual) {
        const request = checkRelease(manual);
        if (!request) return;
        check.disabled = true;
        info.textContent = '正在查询 GitHub…';
        const result = await request;
        if (!panel.isConnected) return;
        check.disabled = false;
        show(releaseCache(), !result.failedAt);
    }
    show(releaseCache());
    check.onclick = () => refresh(true);
    toggle.onchange = () => {
        const drawer = document.querySelector('#st-slimmer-settings-drawer [data-sts-key="checkTavernVersion"]');
        if (drawer) {
            drawer.checked = toggle.checked;
            drawer.dispatchEvent(new Event('change'));
        } else {
            getSettings().checkTavernVersion = toggle.checked;
            saveSettings();
        }
        if (toggle.checked) refresh(false);
    };
    if (toggle.checked) refresh(false);
}

export function openTuning() {
    const { body, footer } = openModal({
        id: 'sts-tuning', title: '<i class="fa-solid fa-bolt"></i><span>宝宝配置</span>',
    });
    body.innerHTML = `
        <strong>选择一套设置，先看看会改什么。</strong>
        <div class="sts-hint">只调整酒馆界面和启动设置，不删除存档，不改变发给 AI 的上下文。</div>
        <details class="sts-tune-version">
            <summary><span aria-live="polite"></span></summary>
            <div>
                <label><input type="checkbox"> 打开时自动向 GitHub 检查酒馆版本</label>
                成功后缓存 24 小时。离线参考版 ${baseline} 可能落后于官方发布。不会自动安装更新。
                <small></small>
                <div class="sts-tune-save-reminder" hidden>请等回复生成结束，确认聊天记录已保存后再更新。</div>
                <a href="https://github.com/SillyTavern/SillyTavern/releases" target="_blank" rel="noopener noreferrer">查看更新内容 ↗</a>
                <button type="button">重新检查</button>
            </div>
        </details>
        <div class="sts-tune-modes"></div>
        <div class="sts-tune-status" role="status"></div>
        <div class="sts-tune-list"></div>`;
    mountVersion(body);
    const tabs = body.querySelector('.sts-tune-modes');
    const list = body.querySelector('.sts-tune-list');
    const status = body.querySelector('.sts-tune-status');
    footer.innerHTML = `
        <button type="button" class="sts-btn">恢复上次配置</button>
        <button type="button" class="sts-btn sts-btn-primary"></button>`;
    const [restore, apply] = footer.children;
    let mode = 0;
    let changes = {};

    function render(message = '') {
        const current = readTuning();
        const undo = readUndo();
        const custom = mode === 3;
        const restoring = mode === -1;
        restore.disabled = !restoring && !Object.keys(undo).length;
        restore.textContent = restoring ? '返回调优' : '恢复上次配置';
        status.textContent = message || (restoring ? '预览上次修改，之后手动改过的项目会跳过。'
            : custom ? '点 − 或 ＋ 每次调整 5，改动后自动勾选。'
                : ['适合日常聊天，保留当前主题效果。', '减少加载和刷新，适合手机或复杂美化。', '尽量减少动画和刷新，文字更新间隔更长。'][mode]);
        tabs.hidden = restoring;
        for (const [i, btn] of Array.from(tabs.children).entries()) btn.setAttribute('aria-pressed', String(i === mode));
        list.replaceChildren();
        const rows = [];
        const unavailable = [];
        const matched = [];
        const protectedNames = [];
        function update() {
            changes = {};
            let invalid = false;
            for (const { field, checkbox, target, input } of rows) {
                if (!checkbox.checked) continue;
                const after = input ? input.valueAsNumber : target;
                if (!validTarget(field, after, restoring)) invalid = true;
                else if (after !== current[field.key]) changes[field.key] = { before: current[field.key], after };
            }
            const count = Object.keys(changes).length;
            apply.disabled = invalid || !count;
            apply.textContent = invalid ? '请检查数值' : (restoring ? '确认恢复' : '应用所选') + '（' + count + '）';
        }

        for (const field of tuningFields) {
            const { key, label, hint } = field;
            if (restoring && !undo[key]) continue;
            const value = current[key];
            if (value === undefined) { unavailable.push(label); continue; }
            if (restoring && value !== undo[key].after) { protectedNames.push(label); continue; }
            if (!restoring && !custom && field.targets[mode] == null) continue;
            const target = restoring ? undo[key].before : custom && field.min == null ? !value : suggestedValue(field, value, mode);
            if (!custom && value === target) { matched.push(label); continue; }
            const row = document.createElement('div');
            row.className = 'sts-tune-row';
            row.innerHTML = `<label><input type="checkbox"><span>${label}</span></label>
                <div class="sts-tune-diff">${format(field, value)} → </div><small>${hint}</small>`;
            const checkbox = row.querySelector('input');
            checkbox.checked = !custom && !field.optional?.includes(mode);
            checkbox.onchange = update;
            const diff = row.querySelector('.sts-tune-diff');
            let input;
            if (custom && field.min != null) {
                const { min, max } = recommendedRange(field);
                const stepper = createNumberStepper({
                    value: value === 0 ? max : value, min, max, step: 5,
                    onChange(next) {
                        checkbox.checked = next !== value;
                        update();
                    },
                });
                input = stepper.input;
                input.step = 5;
                input.readOnly = true;
                input.setAttribute('aria-label', label + '目标值');
                stepper.el.firstElementChild.setAttribute('aria-label', '减少' + label);
                stepper.el.lastElementChild.setAttribute('aria-label', '增加' + label);
                diff.replaceChildren(stepper.el);
                row.querySelector('small').textContent = '当前 ' + format(field, value)
                    + ' · 推荐 ' + min + '～' + format(field, max) + '。' + hint;
            } else {
                const result = document.createElement('b');
                result.textContent = format(field, target);
                diff.append(result);
            }
            rows.push({ field, checkbox, target, input });
            list.append(row);
        }
        for (const [title, names] of [['已符合建议', matched], ['已另行修改，跳过', protectedNames], ['当前不可用', unavailable]]) {
            if (!names.length) continue;
            const details = document.createElement('details');
            details.innerHTML = '<summary>' + title + '（' + names.length + '）</summary>';
            details.append(names.join('、'));
            list.append(details);
        }
        update();
    }

    for (const [i, name] of modes.entries()) {
        const btn = document.createElement('button');
        btn.type = 'button';
        btn.className = 'sts-btn';
        btn.textContent = name;
        btn.onclick = () => { mode = i; render(); };
        tabs.append(btn);
    }
    restore.onclick = () => { mode = mode === -1 ? 0 : -1; render(); body.scrollTop = 0; };
    apply.onclick = safeAsync(async () => {
        const restoring = mode === -1;
        const selected = changes;
        const summary = tuningFields.filter(f => selected[f.key]).map(field => {
            const { before, after } = selected[field.key];
            return field.label + '　' + format(field, before) + ' → ' + format(field, after);
        });
        if (!summary.length) return;
        const note = restoring ? '只恢复勾选项。' : '可恢复本次修改。' +
            (Object.keys(readUndo()).length ? '应用后将替换上一次恢复记录。' : '');
        const ok = await confirmModal({
            title: restoring ? '恢复选中的设置？' : '应用选中的设置？',
            messageHtml: summary.map(s => escapeHtml(s)).join('<br>') + '<br><br>' + note,
            confirmText: restoring ? '恢复' : '应用',
        });
        if (!ok || !body.isConnected) return;
        const { count, skipped, reloadChat } = commitTuning(selected, restoring);
        if (restoring && !Object.keys(readUndo()).length) mode = 0;
        render((restoring ? '已恢复 ' : '已应用 ') + count + ' 项。'
            + (reloadChat ? '重新打开聊天后按新数量加载。' : '')
            + (skipped.length ? '设置已变化或未生效，已跳过：' + skipped.join('、') : ''));
        body.scrollTop = 0;
    }, '修改酒馆设置失败');
    render();
}
