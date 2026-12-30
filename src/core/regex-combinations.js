import { fnv1aHash, parseRegexLiteral } from './css-merge.js';

export const FLOOR_CHOICES = [1, 3, 5, 7, 9];
export function repairFlags(script) {
    if (Number(script.substituteRegex)) return null;
    const literal = parseRegexLiteral(script.findRegex);
    if (!literal || /[^gimsu]/.test(literal.flags)) return null;
    const flags = [...new Set(literal.flags)].join('');
    if (flags === literal.flags) return null;
    try {
        new RegExp(literal.source, flags);
        return '/' + literal.source + '/' + flags;
    } catch {
        return null;
    }
}
const min = s => Math.max(0, Number(s.minDepth) || 0);
const max = s => s.maxDepth == null || s.maxDepth === '' || s.maxDepth < 0 ? Infinity : Number(s.maxDepth);
const places = s => [1, 2, 6].filter(p => Array.isArray(s.placement) && s.placement.includes(p));
const overlaps = (a, b) => places(a).some(p => places(b).includes(p));
const visual = s => s.markdownOnly && /<(?:html|body|div|details|summary|style|script|iframe|table|section|article|svg|img|canvas|video|audio|button|span|pre|link)\b|~~~html|\x60{3}\s*html/i.test(s.replaceString || '');

// Only a complete, literal, non-greedy tag block is safe to reuse for deletion.
// Never evaluate a user-supplied expression against chat text here.
export function blockInfo(s) {
    if (Number(s.substituteRegex) || typeof s.findRegex !== 'string' || !s.findRegex) return null;
    const literal = parseRegexLiteral(s.findRegex);
    const source = (literal?.source ?? s.findRegex).replaceAll('\\/', '/');
    const flags = literal?.flags ?? '';
    if (/[^gimsu]/.test(flags) || new Set(flags).size !== flags.length) return null;
    const tag = /^<([A-Za-z_][\w:-]*)>/.exec(source)?.[1];
    if (!tag || !source.endsWith('</' + tag + '>')) return null;
    const body = source.slice(tag.length + 2, -tag.length - 3);
    const base = '[\\s\\S]*?';
    if (![base, '(' + base + ')', '(?:' + base + ')'].includes(body)) return null;
    return { tag, flags };
}

function signature(s) {
    const block = blockInfo(s);
    if (block) return 'tag:' + block.tag.toLowerCase();
    const literal = parseRegexLiteral(s.findRegex);
    return 'pattern:' + (literal?.source ?? s.findRegex);
}

function covers(clean, target) {
    const a = blockInfo(clean), b = blockInfo(target);
    if (!a || !b || !a.flags.includes('g')) return false;
    return (a.flags.includes('i') || (!b.flags.includes('i') && a.tag === b.tag))
        && places(target).every(p => places(clean).includes(p));
}

function stripId(script) {
    if (!script || typeof script !== 'object') return script;
    const { id: _id, ...rest } = script;
    return rest;
}

export function buildRegexRiskFindingKey(group, script, riskLevel) {
    const owner = Array.isArray(group?.id) ? group.id.join(':') : String(group?.id ?? group?.type ?? '');
    const placesKey = Array.isArray(script?.placement) ? [...script.placement].map(Number).sort((a, b) => a - b) : [];
    return 'risk-' + fnv1aHash(JSON.stringify([
        group?.type,
        owner,
        riskLevel,
        script?.findRegex || '',
        Boolean(script?.markdownOnly),
        Boolean(script?.promptOnly),
        placesKey,
        Number(script?.substituteRegex) || 0,
    ]));
}

export function scopeEntries(groups) {
    return groups.flatMap(group => group.scripts.map((script, index) => ({
        group, script, index, active: group.allowed && !script?.disabled,
    }))).filter(e => e.script);
}

export function analyzeCombinations(entries, { manual = false, ignored = [] } = {}) {
    const issues = [];
    const buckets = new Map();
    for (const entry of entries) {
        const s = entry.script;
        if (!s.markdownOnly || !places(s).length || !s.findRegex) continue;
        const key = signature(s);
        if (!buckets.has(key)) buckets.set(key, []);
        buckets.get(key).push(entry);
    }
    function report(kind, tag, entry, related, extra = {}) {
        const key = kind + '-' + fnv1aHash(JSON.stringify(related.map(e =>
            [e.group.type, e.group.id, e.group.allowed, stripId(e.script)])));
        issues.push({ kind, tag, entry, key, ignored: ignored.includes(key), ...extra });
    }
    for (const entry of entries) {
        const s = entry.script;
        if (!entry.active || !places(s).length) continue;
        if ((s.markdownOnly || s.promptOnly) && min(s) > max(s)) {
            report('range', '最小深度超过最大深度', entry, [entry]);
            continue;
        }
        if (!visual(s) || !s.findRegex) {
            if (manual && s.markdownOnly && !s.replaceString) {
                const blk = blockInfo(s);
                const bucket = blk ? buckets.get(signature(s)) : null;
                if (bucket) {
                    const prior = bucket.slice(0, bucket.indexOf(entry));
                    const blocker = prior.find(e => e.active && visual(e.script) && overlaps(s, e.script)
                        && max(e.script) !== Infinity
                        && min(e.script) <= min(s) && max(e.script) >= max(s)
                        && !String(e.script.replaceString || '').toLowerCase().includes('<' + blk.tag.toLowerCase()));
                    if (blocker) {
                        report('shadowed', '隐藏规则被前序美化遮蔽', entry, [blocker, entry], { blocker });
                    }
                }
            }
            continue;
        }
        const bucket = buckets.get(signature(s));
        const idxInBucket = bucket.indexOf(entry);
        const prior = bucket.slice(0, idxInBucket);
        const later = bucket.slice(idxInBucket + 1);
        if (manual) {
            const peers = prior.filter(e => e.active && visual(e.script) && overlaps(s, e.script)
                && Math.max(min(s), min(e.script)) <= Math.min(max(s), max(e.script)));
            if (peers.length) report('duplicate', '疑似重复美化', entry, [...peers, entry], { peers });
        }
        if (max(s) !== Infinity) {
            // A missing display filter is fine. Only flag a gap between explicit partners.
            if (manual && blockInfo(s)) {
                const partners = bucket.filter(e => e.active && !e.script.replaceString
                    && covers(e.script, s) && max(e.script) === Infinity);
                const otherSkin = bucket.some(e => e !== entry && e.active && visual(e.script) && overlaps(s, e.script));
                if (partners.length === 1 && !otherSkin && min(partners[0].script) > max(s) + 1) {
                    report('gap', '美化与历史隐藏之间有空档', entry, [entry, ...partners],
                        { partner: partners[0], start: max(s) + 1 });
                }
            }
            continue;
        }
        const cleaners = prior.filter(e => !e.script.replaceString && covers(e.script, s)
            && max(e.script) === Infinity && min(e.script) > min(s));
        if (cleaners.some(e => e.active)) continue;
        const candidates = cleaners.filter(e => e.group.allowed && e.script.disabled && !e.script.promptOnly
            && Array.isArray(e.script.placement) && e.script.placement.every(p => places(s).includes(p)));
        const trailingCleaners = manual
            ? later.filter(e => e.active && !e.script.replaceString && covers(e.script, s) && max(e.script) === Infinity)
            : [];
        report('depth', candidates.length ? '可检查已关闭的历史隐藏规则' : '美化未限制楼层数',
            entry, [...cleaners, entry], {
                candidates,
                ...(trailingCleaners.length ? { trailingCleaners } : {}),
                detail: '旧消息也会套用美化，长聊天可能加载较慢。可以设置「最大深度」，只美化最近几楼。',
            });
    }
    return issues;
}

export function withFloorLimit(s, count) {
    if (!FLOOR_CHOICES.includes(count) || count <= min(s) || s.promptOnly) return null;
    return { ...s, maxDepth: count - 1 };
}

export function newRegexId() {
    return globalThis.crypto.randomUUID?.() ?? 'sts_' + globalThis.crypto.getRandomValues(new Uint32Array(4)).join('_');
}

export function historyCleaner(s) {
    const block = blockInfo(s);
    if (!block || !block.flags.includes('g') || !visual(s) || !Number.isInteger(max(s))
        || min(s) > max(s) || !places(s).length) return null;
    return {
        id: newRegexId(), scriptName: '[管家] 隐藏历史 ' + block.tag,
        findRegex: s.findRegex, replaceString: '', trimStrings: [], placement: places(s),
        disabled: false, markdownOnly: true, promptOnly: false, runOnEdit: false,
        substituteRegex: 0, minDepth: max(s) + 1, maxDepth: null,
    };
}
