import { createCustomSelect, createNumberStepper } from './ui-modal.js';

let groupId = 0;
const defaultCount = batch => batch ? 50 : 100;

// 只保留在本次操作中，封存时关闭保护不会影响下次裁剪或自动裁剪。
export function createTrimRange(batch, purpose) {
    return {
        purpose,
        scope: 'all',
        rangeText: '',
        protect: purpose === 'continue',
        count: defaultCount(batch),
    };
}

export function trimRangeOptions(range) {
    return {
        scope: range.scope,
        rangeText: range.rangeText,
        protectRecentFloors: range.protect ? range.count : 0,
    };
}

export function describeTrimRange({ scope, rangeText, protectRecentFloors }) {
    const target = scope === 'custom' ? `指定区间 ${rangeText}` : '全部楼层';
    return target + (protectRecentFloors ? `，保护最近 ${protectRecentFloors} 楼` : '，未开启近期楼层保护');
}

export function createPurposePicker({ batch = false, count, initial = 'continue', onNext }) {
    const el = document.createElement('div');
    el.className = 'sts-radio-cards';
    const heading = document.createElement('strong');
    heading.textContent = batch ? `这 ${count} 份存档以后还会继续玩吗？` : '这个会话以后还会继续玩吗？';
    el.append(heading);
    let purpose = initial;
    const group = 'sts-trim-purpose-' + ++groupId;
    for (const [value, title] of [['continue', '继续游玩'], ['archive', '封存归档']]) {
        const card = document.createElement('label');
        card.className = 'sts-radio-card';
        const line = document.createElement('span');
        line.className = 'sts-radio-card-label';
        const radio = document.createElement('input');
        radio.type = 'radio';
        radio.name = group;
        radio.value = value;
        radio.checked = purpose === value;
        radio.onchange = () => { if (radio.checked) purpose = value; };
        line.append(radio, title);
        const hint = document.createElement('span');
        hint.className = 'sts-hint';
        hint.textContent = value === 'continue'
            ? `默认保护${batch ? '每份存档' : ''}最近 ${defaultCount(batch)} 楼，下一步可调整。`
            : '适合只留作回顾的记录。默认不保护近期楼层，下一步可开启。';
        card.append(line, hint);
        el.append(card);
    }
    const warning = document.createElement('div');
    warning.className = 'sts-alert sts-alert-warn';
    warning.textContent = '数据库、MVU 等扩展可能把剧情进度或变量保存在聊天楼层里。若还要继续玩，建议保留近期楼层，以免影响状态恢复。'
        + (batch && count > 1 ? '本批共用一套设置，用途不同的存档建议分批处理。' : '');
    el.append(warning);
    const next = document.createElement('button');
    next.type = 'button';
    next.className = 'sts-btn sts-btn-primary';
    next.textContent = '下一步';
    next.onclick = () => onNext(createTrimRange(batch, purpose));
    return { el, next };
}

export function createRangeCard(range, { batch = false, floors, onChange, onBack }) {
    const el = document.createElement('div');
    el.className = 'sts-card sts-chat-range-card';
    const head = document.createElement('div');
    head.className = 'sts-radio-card-head';
    const back = document.createElement('button');
    back.type = 'button';
    back.className = 'sts-btn sts-btn-sm';
    back.textContent = '更改用途';
    back.onclick = onBack;
    head.append(range.purpose === 'continue' ? '继续游玩' : '封存归档', back);

    const row = document.createElement('div');
    row.className = 'sts-row sts-chat-range-controls';
    const scope = createCustomSelect({
        options: [['all', batch ? '全部楼层' : `全部楼层 (0~${Math.max(0, floors - 1)})`], ['custom', '指定楼层区间']],
        value: range.scope,
    });
    const custom = document.createElement('input');
    custom.type = 'text';
    custom.className = 'sts-input sts-chat-range-input';
    custom.placeholder = '0-50, 80-100';
    custom.setAttribute('aria-label', '指定楼层区间');
    custom.value = range.rangeText;
    custom.style.display = range.scope === 'custom' ? '' : 'none';
    custom.oninput = () => {
        range.rangeText = custom.value;
        onChange(false);
    };
    scope.onchange = () => {
        range.scope = scope.value;
        custom.style.display = range.scope === 'custom' ? '' : 'none';
        onChange(true);
    };

    const protection = document.createElement('div');
    protection.className = 'sts-chat-protection';
    const label = document.createElement('label');
    label.className = 'sts-check-item';
    const check = document.createElement('input');
    check.type = 'checkbox';
    check.checked = range.protect;
    label.append(check, '保护最近');
    const hint = document.createElement('div');
    hint.className = 'sts-hint';
    const refreshHint = () => {
        if (!range.protect) hint.textContent = '近期楼层也可能被裁剪。';
        else if (batch) hint.textContent = `每份存档单独计算保护范围，${range.count} 楼及以下的存档将跳过。指定区间也受保护。`;
        else if (floors <= range.count) hint.textContent = `当前共 ${floors} 楼，已全部保护。可调低保护楼层数。`;
        else hint.textContent = `第 ${floors - range.count}～${floors - 1} 楼完整保留，指定区间也受保护。`;
    };
    const stepper = createNumberStepper({
        value: range.count, min: 1,
        onChange(value, immediate) {
            if (!immediate && !stepper.input.validity.valid) return;
            range.count = value;
            refreshHint();
            onChange(immediate);
        },
    });
    stepper.input.setAttribute('aria-label', '保护楼层数');
    // 避免清空输入框后失焦时，步进器把原保护值静默降为 1。
    stepper.input.addEventListener('change', () => {
        if (!stepper.input.value || !stepper.input.validity.valid) stepper.setValue(range.count);
    }, true);
    const unit = document.createElement('span');
    unit.textContent = '楼';
    const syncProtection = () => {
        range.protect = check.checked;
        stepper.el.style.display = range.protect ? '' : 'none';
        unit.style.display = range.protect ? '' : 'none';
        refreshHint();
    };
    check.onchange = () => { syncProtection(); onChange(true); };
    syncProtection();
    protection.append(label, stepper.el, unit);
    row.append(scope, protection, custom);
    el.append(head, row, hint);
    return {
        el, custom,
        selectFloor(floor) {
            custom.value = range.rangeText = String(floor);
            scope.value = 'custom';
            scope.onchange();
        },
    };
}
