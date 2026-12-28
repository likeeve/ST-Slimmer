import { formatBytes } from './context.js';

import { chatStamp } from './trim-backup.js';

export function createReview() {
    return { excluded: new Set(), approved: new Map() };
}

export function isLargeCut(edit) {
    return !edit.isUser && edit.beforeMes?.length >= 100
        && typeof edit.afterMes === 'string' && edit.afterMes.length * 10 <= edit.beforeMes.length;
}

export function setReviewed(review, edit, checked) {
    const { floor, beforeMes, afterMes } = edit;
    if (checked) review.excluded.delete(floor);
    else review.excluded.add(floor);
    if (checked && isLargeCut(edit)) review.approved.set(floor, chatStamp([beforeMes, afterMes]));
    else review.approved.delete(floor);
}

function included(review, edit) {
    if (review?.excluded.has(edit.floor)) return false;
    if (!isLargeCut(edit)) return true;
    const approval = review?.approved.get(edit.floor);
    return approval != null && approval === chatStamp([edit.beforeMes, edit.afterMes]);
}

// 在上传媒体和写盘前筛掉整楼。未预览的批量存档同样默认跳过大幅删减。
export function reviewedPlan(plan, review) {
    const edits = plan.edits.filter(edit => included(review, edit));
    return {
        ...plan, edits, changedFloors: edits.length,
        savedBytes: edits.reduce((total, edit) => total + edit.deltaBytes, 0),
        heldFloors: plan.edits.length - edits.length,
    };
}

function button(text, onClick) {
    const el = document.createElement('button');
    el.type = 'button';
    el.className = 'sts-btn sts-btn-sm';
    el.textContent = text;
    el.onclick = onClick;
    return el;
}

export function createArchiveChoices(items, omitted, onChange) {
    const choices = document.createElement('details');
    const title = document.createElement('summary');
    const rows = document.createElement('div');
    rows.className = 'sts-list sts-review-archives';
    const updateCount = () => {
        const count = items.length - omitted.size;
        title.textContent = `参与裁剪的存档 · 已选 ${count} / ${items.length} 份`;
        onChange(count);
    };
    for (const item of items) {
        const label = document.createElement('label');
        label.className = 'sts-check-item';
        const box = document.createElement('input');
        box.type = 'checkbox';
        box.checked = !omitted.has(item.uid);
        box.onchange = () => {
            if (box.checked) omitted.delete(item.uid);
            else omitted.add(item.uid);
            updateCount();
        };
        label.append(box, `${item.charName} · ${item.chatId}`);
        rows.append(label);
    }
    updateCount();
    choices.append(title, rows);
    return choices;
}

export function createReviewList({ inspect, onSelection }) {
    const el = document.createElement('div');
    el.className = 'sts-review-list';
    let page = 0;
    let riskyOnly = false;
    let plan, review, risky;
    const pageSize = 10;

    let changedFloors, savedBytes;
    function refresh() {
        onSelection({ changedFloors, savedBytes, heldFloors: plan.edits.length - changedFloors,
            emptyBlockedFloors: plan.emptyBlockedFloors });
        paint();
    }

    function toggle(edit, checked) {
        if (included(review, edit) !== checked) {
            changedFloors += checked ? 1 : -1;
            savedBytes += checked ? edit.deltaBytes : -edit.deltaBytes;
        }
        setReviewed(review, edit, checked);
    }

    function paint() {
        el.replaceChildren();
        if (!plan?.edits.length) return;
        const rows = riskyOnly ? risky : plan.edits;
        const pages = Math.max(1, Math.ceil(rows.length / pageSize));
        page = Math.min(page, pages - 1);
        const bulk = checked => {
            for (const edit of rows) toggle(edit, checked);
            refresh();
        };
        const tools = document.createElement('div');
        tools.className = 'sts-row';
        tools.append(button('全选', () => bulk(true)), button('全不选', () => bulk(false)));
        if (risky.length) {
            tools.append(button(riskyOnly ? '显示全部' : `仅看异常 (${risky.length})`, () => {
                riskyOnly = !riskyOnly;
                page = 0;
                paint();
            }));
        }
        const hint = document.createElement('div');
        hint.className = 'sts-hint';
        hint.textContent = '取消勾选可保留整楼。全选和全不选作用于当前筛选的所有页。'
            + (risky.length ? ' ⚠ AI 正文原长至少 100 字且删减至少 90%，默认保留。' : '');
        el.append(tools, hint);
        for (const edit of rows.slice(page * pageSize, (page + 1) * pageSize)) {
            const row = document.createElement('div');
            row.className = 'sts-review-row';
            const label = document.createElement('label');
            const box = document.createElement('input');
            box.type = 'checkbox';
            box.checked = included(review, edit);
            box.onchange = () => {
                toggle(edit, box.checked);
                refresh();
            };
            label.append(box, `#${edit.floor} · ${edit.isUser ? 'User' : 'AI'}${isLargeCut(edit) ? ' ⚠' : ''}`);
            const size = document.createElement('span');
            size.textContent = box.checked ? '−' + formatBytes(edit.deltaBytes) : '保留';
            row.append(label, size, button('查看差异', () => inspect(edit)));
            el.append(row);
        }
        if (pages > 1) {
            const nav = document.createElement('div');
            nav.className = 'sts-row';
            const prev = button('上一页', () => { page--; paint(); });
            const next = button('下一页', () => { page++; paint(); });
            prev.disabled = !page;
            next.disabled = page === pages - 1;
            nav.append(prev, `${page + 1} / ${pages}`, next);
            el.append(nav);
        }
    }

    return {
        el,
        isSelected: edit => included(review, edit),
        select(edit, checked) {
            toggle(edit, checked);
            refresh();
        },
        update(nextPlan, nextReview) {
            if (review !== nextReview) { page = 0; riskyOnly = false; }
            plan = nextPlan;
            review = nextReview;
            risky = [];
            changedFloors = savedBytes = 0;
            for (const edit of plan?.edits || []) {
                if (isLargeCut(edit)) risky.push(edit);
                if (included(review, edit)) {
                    changedFloors++;
                    savedBytes += edit.deltaBytes;
                }
            }
            if (!risky.length) riskyOnly = false;
            if (plan) refresh();
            else el.replaceChildren();
        },
    };
}
