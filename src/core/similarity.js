/**
 * 相似度识别、高精度内容指纹与同源组聚类引擎
 * 用于预设、世界书、角色卡、正则、UI美化主题的同名/多版本聚类与真实内容查重
 */

import { fnv1aHash } from './context.js';

export { fnv1aHash };

// 常见泛化命名（单独出现时禁止仅凭名字归为同源组，避免不同作者的「写卡预设」「状态栏」「世界书」误聚为一团）
export const GENERIC_ASSET_SKELETONS = new Set([
    'default', 'preset', 'presets', 'world', 'worldbook', 'lorebook', 'theme', 'regex', 'character',
    'claude', 'gemini', 'deepseek', 'openai', 'chatgpt', 'grok', 'sillytavern',
    '默认', '预设', '通用预设', '自用预设', '写卡预设', '破限预设', '酒馆预设', '聊天预设',
    '世界书', '通用世界书', '角色世界书', '设定集', '背景设定',
    '美化', '主题', '全局美化', '界面美化', '酒馆美化', '日间', '夜间', '暗色', '亮色', '浅色', '深色',
    '正则', '前端正则', '全局正则', '状态栏', '思维链', '气泡', '折叠', '隐藏', '清理', '替换', '测试', '未命名', '新建',
]);

// 预设/世界书内部高频通用条目标题（不作为跨作品同源依据）
const GENERIC_ENTRY_TITLES = new Set([
    ...GENERIC_ASSET_SKELETONS,
    'main', 'nsfw', 'jailbreak', 'system', 'assistant', 'user', 'cot', 'thinking', 'status', 'summary', 'format',
    '破限', '文风', '文风要求', '字数', '字数要求', '防抢话', '禁词', '禁忌', '剧情', '剧情推进', '人设', '角色',
    '开始', '结尾', '前置', '后置', '格式', '格式要求', '输出格式', '要求', '规则', '核心规则', '设定', '背景',
    '总结', '摘要', '记忆', '变量', 'mvu', '脚本', '目录', '初始化', '说明', '作者', '备注', '世界观', '人物', '地点',
]);

/**
 * 剥离文件名后缀、状态前缀（【最新】）、版本号（v1.2 / 1.4v / 2.3.8）、日期戳、复制序号（(1) / _副本）等噪音，提取核心骨架名
 * 注意：保留独立单数字（如「阶段 1」「阶段 2」），避免编号条目误碰撞
 */
export function normalizeSkeletonName(rawName) {
    if (rawName === null || rawName === undefined || rawName === '') return '';
    let s = String(rawName)
        .replace(/\.(json|png|jsonl|world|lorebook|txt|settings)$/i, '')
        .trim();

    // 1. 去掉含明确版本/日期/状态词的括号块，如 (v2.1), 【最新】, [修复版], (2025-03-01)
    s = s.replace(
        /[([【〔（]\s*(?:(?:v|ver|version)\.?\s*\d+(?:\.\d+)*[a-z]?|\d{4}[-.]\d{1,2}[-.]\d{1,2}|最新|新版?|旧版?|修复版?|更新版?|正式版?|最终版?|测试版?|精简版?|完整版?|自用版?|备份|副本|汉化版?|copy)\s*[)\]】〕）]/gi,
        ' ',
    ).trim();

    // 2. 去掉仅出现在末尾的复制序号，如 "预设 (1)"、"角色（2）"
    s = s.replace(/\s*[([（]\s*\d{1,2}\s*[)）]\s*$/g, '').trim();

    // 3. 去掉版本号：带 v 前缀/后缀（v1.71 / 1.4v_K / ver2.0）或多段点分版本号（3.19.1 / 2.3.8）
    s = s
        .replace(/(?:[-_\s]|^)(?:v|ver|version)\.?\s*\d+(?:\.\d+)*[a-z]?(?:[-_][a-z])?\s*$/gi, '')
        .replace(/(?:[-_\s]|(?<=[\u4e00-\u9fa5\]】〕）)]))v?\d+\.\d+(?:\.\d+)*(?:v)?(?:[-_]?[a-z])?\s*$/gi, '')
        .replace(/(?:[-_\s]|^)\d+(?:\.\d+)*v(?:[-_][a-z])?\s*$/gi, '');

    // 4. 去掉末尾日期与副本后缀
    s = s
        .replace(/[-_\s]+(?:\d{6,8}|\d{4}[-.]\d{1,2}[-.]\d{1,2})\s*$/g, '')
        .replace(/[-_\s]*(?:修复版|更新版|最终版|正式版|测试版|备份|副本|拷贝)\s*$/gi, '')
        .replace(/[-_\s]+copy\s*$/gi, '');

    // 5. 统一剥离装饰括号与分隔符
    const cleaned = s
        .replace(/[[\]【】〔〕（）()<>《》「」『』\s\-_.:：·+＋/\\|]+/g, '')
        .toLowerCase()
        .trim();

    return cleaned;
}

/**
 * 提取资产（预设/世界书/美化）系列归属键：
 * 在骨架名基础上进一步识别模型分支后缀（如「【珠玑预设化】ds版1.1」->「珠玑预设化」），仅当剥离后主体 >= 2 字符时生效
 */
export function extractAssetSeriesKey(rawName) {
    if (!rawName) return '';
    const baseClean = String(rawName)
        .replace(/\.(json|png|jsonl|world|lorebook|txt|settings)$/i, '')
        .trim();

    const variantStripped = baseClean.replace(
        /(?:[-_\s]|(?<=[\u4e00-\u9fa5\]】〕）)]))(?:ds|deepseek|claude|gemini|grok|gpt|4o|o1|o3|pro|lite|plus|mini|max|flash)版?(?:[-_\s]*v?\d+(?:\.\d+)*[a-z]?)?\s*$/gi,
        '',
    );
    const skVariant = normalizeSkeletonName(variantStripped);
    if (skVariant.length >= 2 && !GENERIC_ASSET_SKELETONS.has(skVariant)) {
        return skVariant;
    }
    return normalizeSkeletonName(baseClean);
}

/**
 * 提取带明确分隔符（- / _）的系列主前缀（如「我即浪潮-缝缝缝」与「我即浪潮-1112」共享「我即浪潮」）
 */
export function extractLeadingSeriesPrefix(rawName) {
    if (!rawName) return '';
    const s = String(rawName)
        .replace(/\.(json|png|jsonl|world|lorebook|txt|settings)$/i, '')
        .replace(/^\s*[([【〔（]\s*(?:最新|新版?|自用|精选|汉化)\s*[)\]】〕）]\s*/i, '')
        .trim();
    const m = /^([^\s\-_:：·]{2,18})\s*[-_—–]\s*\S+/.exec(s);
    if (!m) return '';
    const pfx = normalizeSkeletonName(m[1]);
    if (!pfx || GENERIC_ASSET_SKELETONS.has(pfx)) return '';
    const hasCjk = /[\u4e00-\u9fa5]/.test(pfx);
    if ((hasCjk && pfx.length >= 3) || (!hasCjk && pfx.length >= 5)) {
        return pfx;
    }
    return '';
}

/**
 * 生成适合人类阅读的同源组短标题（如从「【珠玑预设化】V1.71」提取「珠玑预设化」）
 */
export function extractSeriesDisplayName(rawName) {
    const clean = String(rawName || '').replace(/\.(json|png|jsonl|world|lorebook|txt|settings)$/i, '').trim();
    if (!clean) return '同源组';
    // 若以【品牌名】开头且括号内并非状态词，优先取品牌名或去版本号主名
    let disp = clean
        .replace(/^\s*[([【〔（]\s*(?:最新|新版?|旧版?|自用|备份|汉化)\s*[)\]】〕）]\s*/gi, '')
        .replace(/\s*[([（]\s*\d{1,2}\s*[)）]\s*$/g, '')
        .replace(/(?:[-_\s]|(?<=[\u4e00-\u9fa5\]】〕）)]))(?:(?:ds|deepseek|claude|gemini|grok|gpt)版?)?\s*(?:v|ver|version)?\.?\s*\d+\.\d+(?:\.\d+)*[a-z]?\s*$/gi, '')
        .replace(/(?:[-_\s]|^)(?:v|ver|version)\.?\s*\d+(?:\.\d+)*[a-z]?\s*$/gi, '')
        .trim();
    // 若为【系列名】后无其他主体字，去掉外层括号使标签更清爽
    const bracketOnly = /^[【〔[]([^\]】〕]{2,20})[\]】〕]$/.exec(disp);
    if (bracketOnly) disp = bracketOnly[1].trim();
    return disp || clean;
}

/**
 * 基于字符二元组 (Bigram) 的 Sørensen–Dice 文本相似度 (0 ~ 1)
 */
export function diceTextSimilarity(strA, strB) {
    const a = Array.from(String(strA ?? '').trim());
    const b = Array.from(String(strB ?? '').trim());
    if (!a.length && !b.length) return 1;
    if (!a.length || !b.length) return 0;
    const joinedA = a.join('');
    const joinedB = b.join('');
    if (joinedA === joinedB) return 1;
    if (a.length === 1 || b.length === 1) {
        return joinedA.includes(joinedB) || joinedB.includes(joinedA) ? 0.5 : 0;
    }
    const bigramsA = new Map();
    for (let i = 0; i < a.length - 1; i++) {
        const bg = a[i] + a[i + 1];
        bigramsA.set(bg, (bigramsA.get(bg) || 0) + 1);
    }
    let intersection = 0;
    for (let i = 0; i < b.length - 1; i++) {
        const bg = b[i] + b[i + 1];
        const count = bigramsA.get(bg) || 0;
        if (count > 0) {
            bigramsA.set(bg, count - 1);
            intersection++;
        }
    }
    return (2 * intersection) / ((a.length - 1) + (b.length - 1));
}

function toCleanStringSet(items) {
    if (items instanceof Set) return items;
    const s = new Set();
    for (const x of (items || [])) {
        const t = String(x ?? '').trim();
        if (t) s.add(t);
    }
    return s;
}

/**
 * 严格集合重合度（以 Jaccard 为核心，并对小样本与悬殊体积比施加惩罚，彻底杜绝 2 个通用项命中 40 项大集合导致的假阳性）
 */
export function setOverlapScore(itemsA, itemsB, { minCommon = 2 } = {}) {
    const setA = toCleanStringSet(itemsA);
    const setB = toCleanStringSet(itemsB);
    if (!setA.size || !setB.size) return 0;
    const [smaller, larger] = setA.size <= setB.size ? [setA, setB] : [setB, setA];
    let common = 0;
    for (const item of smaller) {
        if (larger.has(item)) common++;
    }
    if (common === 0) return 0;
    const jaccard = common / (setA.size + setB.size - common);
    if (smaller.size >= minCommon && common < minCommon) {
        return jaccard * 0.5;
    }
    // 体积差距过大（如 3 条 vs 30 条）时仅信任 Jaccard，不用 containment 虚抬分数
    const sizeRatio = smaller.size / larger.size;
    const containment = common / smaller.size;
    const containWeight = sizeRatio >= 0.45 ? 0.25 : (sizeRatio >= 0.25 ? 0.1 : 0);
    return jaccard * (1 - containWeight) + containment * containWeight;
}

/**
 * 去掉 .json 后缀后比较是否为同一名称（忽略大小写）
 */
export function isSameResourceName(nameA, nameB) {
    const clean = (n) => String(n ?? '').replace(/\.json$/i, '').trim().toLowerCase();
    const a = clean(nameA);
    return Boolean(a) && a === clean(nameB);
}

// 酒馆原生内置固定系统条目 ID
export const BUILTIN_PROMPT_IDS = new Set([
    'main', 'nsfw', 'jailbreak', 'dialogueExamples', 'chatHistory',
    'worldInfoBefore', 'worldInfoAfter', 'charDescription', 'charPersonality',
    'scenario', 'personaDescription', 'enhanceDefinitions',
]);

/**
 * 预提取单个对话补全预设的高精度内容指纹：
 * 关键修复：彻底弃用裸 prompt.identifier UUID 重合度！
 * 原因：社区绝大多数预设均基于同一份酒馆默认 OpenAI 预设原地改写导出，完全无关的预设之间也会共享 80%~95% 的槽位 UUID。
 * 现改为比对实质性提示词正文哈希（>=28 字符去空白正文 + 首段锚点哈希）与非泛化专属条目标题。
 */
export function preparePresetFingerprint(preset, name) {
    const cleanName = String(name || '').replace(/\.json$/i, '').trim();
    const skel = normalizeSkeletonName(cleanName);
    const seriesKey = extractAssetSeriesKey(cleanName);
    const prefixKey = extractLeadingSeriesPrefix(cleanName);
    const prompts = Array.isArray(preset?.prompts) ? preset.prompts : [];

    const bodyHashes = new Set();
    const leadHashes = new Set();
    const specificNames = new Set();

    for (const p of prompts) {
        if (!p || p.marker === true || BUILTIN_PROMPT_IDS.has(p.identifier)) continue;

        const normContent = String(p.content ?? '').replace(/\s+/g, '');
        if (normContent.length >= 28) {
            bodyHashes.add(fnv1aHash(normContent));
            if (normContent.length >= 56) {
                leadHashes.add(fnv1aHash(`${normContent.slice(0, 96)}|${normContent.slice(-48)}`));
            } else {
                leadHashes.add(fnv1aHash(normContent));
            }
        }

        const rawTitle = String(p.name ?? '').trim();
        if (rawTitle) {
            const normTitle = normalizeSkeletonName(rawTitle);
            if (normTitle.length >= 3 && !GENERIC_ENTRY_TITLES.has(normTitle)) {
                specificNames.add(normTitle);
            }
        }
    }

    return { cleanName, skel, seriesKey, prefixKey, bodyHashes, leadHashes, specificNames };
}

export function evaluatePreparedPresetSimilarity(fpA, fpB) {
    const isExactName = isSameResourceName(fpA.cleanName, fpB.cleanName);
    if (isExactName) {
        return { score: 1, bodyScore: 1, isExactName: true, matchKind: 'exact', reason: '同名预设' };
    }

    const exactBodySim = setOverlapScore(fpA.bodyHashes, fpB.bodyHashes, { minCommon: 2 });
    const leadBodySim = setOverlapScore(fpA.leadHashes, fpB.leadHashes, { minCommon: 2 });
    const bodyScore = Math.max(exactBodySim, leadBodySim * 0.94);
    const titleScore = setOverlapScore(fpA.specificNames, fpB.specificNames, { minCommon: 3 });

    const hasValidSeries = Boolean(
        fpA.seriesKey
        && fpA.seriesKey === fpB.seriesKey
        && fpA.seriesKey.length >= 2
        && !GENERIC_ASSET_SKELETONS.has(fpA.seriesKey),
    );

    if (hasValidSeries) {
        // 同系列命名（如「【珠玑预设化】V1.71」与「【珠玑预设化】ds版1.1」）
        const pct = Math.round(bodyScore * 100);
        return {
            score: Math.max(0.86, bodyScore),
            bodyScore,
            isExactName: false,
            matchKind: 'series',
            reason: pct >= 15 ? `同系列 · 内容重合 ${pct}%` : '同系列多版本',
        };
    }

    const hasSamePrefix = Boolean(fpA.prefixKey && fpA.prefixKey === fpB.prefixKey);
    if (hasSamePrefix && (bodyScore >= 0.24 || titleScore >= 0.38)) {
        const pct = Math.round(Math.max(bodyScore, titleScore) * 100);
        return {
            score: Math.max(0.78, bodyScore),
            bodyScore,
            isExactName: false,
            matchKind: 'branch',
            reason: `同系列分支 · 重合 ${pct}%`,
        };
    }

    // 名称完全不同的预设：必须拥有高比例的实质性提示词正文重合（如改名副本/哈希文件名导出），绝不因槽位 UUID 或泛化标题误判
    const minBodyCount = Math.min(fpA.bodyHashes.size, fpB.bodyHashes.size);
    const requiredMinCommon = minBodyCount >= 3 ? 3 : 1;
    let commonBodies = 0;
    for (const h of fpA.leadHashes) {
        if (fpB.leadHashes.has(h)) commonBodies++;
    }

    if (commonBodies >= requiredMinCommon && bodyScore >= 0.68) {
        return {
            score: bodyScore,
            bodyScore,
            isExactName: false,
            matchKind: 'content',
            reason: `正文重合 ${Math.round(bodyScore * 100)}%`,
        };
    }

    return {
        score: bodyScore * 0.4,
        bodyScore,
        isExactName: false,
        matchKind: 'none',
        reason: `重合 ${Math.round(bodyScore * 100)}%`,
    };
}

/**
 * 评估两个对话补全预设的相似度
 */
export function evaluatePresetSimilarity(newPreset, newName, oldPreset, oldName) {
    return evaluatePreparedPresetSimilarity(
        preparePresetFingerprint(newPreset, newName),
        preparePresetFingerprint(oldPreset, oldName),
    );
}

/**
 * 提取世界书条目数组
 */
export function getWorldbookEntriesList(bookData) {
    if (!bookData) return [];
    if (Array.isArray(bookData.entries)) return bookData.entries.filter(Boolean);
    if (bookData.entries && typeof bookData.entries === 'object') {
        return Object.values(bookData.entries).filter(e => e && typeof e === 'object');
    }
    return [];
}

/**
 * 提取单个世界书条目的识别签名
 */
export function getWorldbookEntrySignature(entry) {
    const rawTitle = String(entry?.comment || entry?.name || '').trim();
    const ks = Array.isArray(entry?.key) ? entry.key : (Array.isArray(entry?.keys) ? entry.keys : []);
    const keys = [...new Set(ks.map(k => String(k ?? '').trim().toLowerCase()).filter(Boolean))].sort().join('|');
    return {
        rawTitle: rawTitle.toLowerCase(),
        title: rawTitle ? (normalizeSkeletonName(rawTitle) || rawTitle.toLowerCase()) : '',
        keys,
    };
}

export function prepareWorldbookFingerprint(book, name) {
    const cleanName = String(name || '').replace(/\.json$/i, '').trim();
    const skel = normalizeSkeletonName(cleanName);
    const seriesKey = extractAssetSeriesKey(cleanName);
    const prefixKey = extractLeadingSeriesPrefix(cleanName);

    const bodyHashes = new Set();
    const entrySigs = new Set();

    for (const e of getWorldbookEntriesList(book)) {
        const sig = getWorldbookEntrySignature(e);
        const normContent = String(e?.content ?? '').replace(/\s+/g, '');
        if (normContent.length >= 24) {
            bodyHashes.add(fnv1aHash(normContent.length > 240 ? `${normContent.slice(0, 160)}|${normContent.slice(-80)}` : normContent));
        }
        const nonGenericTitle = sig.title && sig.title.length >= 2 && !GENERIC_ENTRY_TITLES.has(sig.title) ? sig.title : '';
        if (nonGenericTitle && sig.keys) {
            entrySigs.add(`${nonGenericTitle}#${sig.keys}`);
        } else if (sig.keys && sig.keys.length >= 4) {
            entrySigs.add(`k#${sig.keys}`);
        } else if (nonGenericTitle.length >= 4) {
            entrySigs.add(`t#${nonGenericTitle}`);
        }
    }

    return { cleanName, skel, seriesKey, prefixKey, bodyHashes, entrySigs };
}

export function evaluatePreparedWorldbookSimilarity(fpA, fpB) {
    const isExactName = isSameResourceName(fpA.cleanName, fpB.cleanName);
    if (isExactName) {
        return { score: 1, entryScore: 1, isExactName: true, matchKind: 'exact', reason: '同名世界书' };
    }

    const bodySim = setOverlapScore(fpA.bodyHashes, fpB.bodyHashes, { minCommon: 2 });
    const sigSim = setOverlapScore(fpA.entrySigs, fpB.entrySigs, { minCommon: 2 });
    const entryScore = Math.max(bodySim, sigSim * 0.92);

    const hasValidSeries = Boolean(
        fpA.seriesKey
        && fpA.seriesKey === fpB.seriesKey
        && fpA.seriesKey.length >= 2
        && !GENERIC_ASSET_SKELETONS.has(fpA.seriesKey),
    );
    if (hasValidSeries) {
        const pct = Math.round(entryScore * 100);
        return {
            score: Math.max(0.86, entryScore),
            entryScore,
            isExactName: false,
            matchKind: 'series',
            reason: pct >= 15 ? `同系列 · 条目重合 ${pct}%` : '同系列多版本',
        };
    }

    if (fpA.prefixKey && fpA.prefixKey === fpB.prefixKey && entryScore >= 0.25) {
        return {
            score: Math.max(0.78, entryScore),
            entryScore,
            isExactName: false,
            matchKind: 'branch',
            reason: `同系列分支 · 重合 ${Math.round(entryScore * 100)}%`,
        };
    }

    if (entryScore >= 0.68) {
        return {
            score: entryScore,
            entryScore,
            isExactName: false,
            matchKind: 'content',
            reason: `条目重合 ${Math.round(entryScore * 100)}%`,
        };
    }

    return {
        score: entryScore * 0.45,
        entryScore,
        isExactName: false,
        matchKind: 'none',
        reason: `重合 ${Math.round(entryScore * 100)}%`,
    };
}

/**
 * 评估两本世界书的相似度
 */
export function evaluateWorldbookSimilarity(newBook, newName, oldBook, oldName) {
    return evaluatePreparedWorldbookSimilarity(
        prepareWorldbookFingerprint(newBook, newName),
        prepareWorldbookFingerprint(oldBook, oldName),
    );
}

/**
 * 预提取单个 UI 美化主题特征指纹：
 * 关键修复：不再用裸选择器名（#chat / .mes 等所有酒馆主题共用的 DOM 选择器）计算重合度，
 * 改为提取「选择器 + 属性:值」声明指纹与自定义 CSS 变量定义指纹，仅采样前 48KB 且跳过 data: Base64
 */
export function prepareThemeFingerprint(theme) {
    const name = String(theme?.name || '').trim();
    const lowerName = name.toLowerCase();
    const skel = normalizeSkeletonName(name);
    const seriesKey = extractAssetSeriesKey(name);
    const prefixKey = extractLeadingSeriesPrefix(name);
    const css = String(theme?.custom_css || '').trim();
    const cssLen = css.length;
    const cssHash = cssLen > 40 ? `${cssLen}:${fnv1aHash(css.slice(0, 4096))}:${fnv1aHash(css.slice(-4096))}` : '';

    const declHashes = new Set();
    if (cssLen > 40) {
        const sample = css
            .slice(0, 49152)
            .replace(/\/\*[\s\S]*?\*\//g, '')
            .replace(/data:[^)'"\s]{32,}/gi, 'data:blob');
        const blockRe = /([^{};]{1,120})\{([^{}]{1,1600})\}/g;
        let bm;
        while ((bm = blockRe.exec(sample)) !== null && declHashes.size < 180) {
            const sel = bm[1].replace(/\s+/g, ' ').trim().toLowerCase();
            if (!sel) continue;
            const decls = bm[2].split(';');
            for (const rawDecl of decls) {
                const colonIdx = rawDecl.indexOf(':');
                if (colonIdx <= 0) continue;
                const prop = rawDecl.slice(0, colonIdx).trim().toLowerCase();
                const val = rawDecl.slice(colonIdx + 1).replace(/\s+/g, ' ').trim().toLowerCase();
                if (!prop || !val) continue;
                declHashes.add(fnv1aHash(`${sel}|${prop}:${val.slice(0, 80)}`));
                if (declHashes.size >= 180) break;
            }
        }
    }

    return { name, lowerName, skel, seriesKey, prefixKey, cssLen, cssHash, declHashes };
}

export function evaluatePreparedThemeSimilarity(fpA, fpB) {
    if (!fpA.name || !fpB.name) return { score: 0, isExactName: false, matchKind: 'none', reason: '' };
    if (fpA.lowerName === fpB.lowerName) {
        return { score: 1, isExactName: true, matchKind: 'exact', reason: '同名美化主题' };
    }

    let cssScore = 0;
    if (fpA.cssLen > 40 && fpB.cssLen > 40) {
        if (fpA.cssHash && fpA.cssHash === fpB.cssHash) {
            cssScore = 1;
        } else {
            cssScore = setOverlapScore(fpA.declHashes, fpB.declHashes, { minCommon: 5 });
        }
    }

    const hasValidSeries = Boolean(
        fpA.seriesKey
        && fpA.seriesKey === fpB.seriesKey
        && fpA.seriesKey.length >= 2
        && !GENERIC_ASSET_SKELETONS.has(fpA.seriesKey),
    );
    if (hasValidSeries) {
        const pct = Math.round(cssScore * 100);
        return {
            score: Math.max(0.86, cssScore),
            cssScore,
            isExactName: false,
            matchKind: 'series',
            reason: pct >= 15 ? `同系列 · 样式重合 ${pct}%` : '同系列多版本',
        };
    }

    if (fpA.prefixKey && fpA.prefixKey === fpB.prefixKey && cssScore >= 0.30) {
        return {
            score: Math.max(0.78, cssScore),
            cssScore,
            isExactName: false,
            matchKind: 'branch',
            reason: `同系列分支 · 重合 ${Math.round(cssScore * 100)}%`,
        };
    }

    if (cssScore >= 0.74) {
        return {
            score: cssScore,
            cssScore,
            isExactName: false,
            matchKind: 'content',
            reason: cssScore >= 0.99 ? 'CSS 代码完全一致' : `CSS 重合 ${Math.round(cssScore * 100)}%`,
        };
    }

    return {
        score: cssScore * 0.45,
        cssScore,
        isExactName: false,
        matchKind: 'none',
        reason: `重合 ${Math.round(cssScore * 100)}%`,
    };
}

/**
 * 评估两个 UI 美化主题的相似度
 */
export function evaluateThemeSimilarity(newTheme, oldTheme) {
    return evaluatePreparedThemeSimilarity(
        prepareThemeFingerprint(newTheme),
        prepareThemeFingerprint(oldTheme),
    );
}

/**
 * 将同源/高重合项聚类为「同源组」而非两两笛卡尔积（解决 A、B、C 三个版本裂变为 A-B、B-C、C-A 的问题）：
 * 采用带团内一致性校验的并查集聚类，既保证同系列多版本合并为 1 组，又防止异名弱桥接滚雪球串联。
 */
export async function clusterSimilarItems(items, {
    getFingerprint,
    evaluateSimilarity,
    getName = (x) => String(x?.name || ''),
    isPinned = () => false,
    threshold = 0.72,
    maxClusterSize = 16,
    yieldIfNeeded = null,
    onProgress = null,
    shouldAbort = null,
} = {}) {
    const n = Array.isArray(items) ? items.length : 0;
    if (n < 2) return [];

    const fps = new Array(n);
    for (let i = 0; i < n; i++) {
        if (shouldAbort?.()) return [];
        fps[i] = getFingerprint(items[i], i);
        if (yieldIfNeeded) await yieldIfNeeded();
    }

    const simMatrix = new Map();
    const pairKey = (a, b) => (a < b ? `${a}:${b}` : `${b}:${a}`);
    const edges = [];

    for (let i = 0; i < n; i++) {
        if (shouldAbort?.()) return [];
        if ((i & 3) === 0) onProgress?.(i + 1, n);
        for (let j = i + 1; j < n; j++) {
            const sim = evaluateSimilarity(fps[i], fps[j], items[i], items[j]);
            if (sim && sim.score >= threshold) {
                simMatrix.set(pairKey(i, j), sim);
                edges.push({ i, j, sim });
            }
            if (yieldIfNeeded) await yieldIfNeeded();
        }
    }

    if (!edges.length) return [];
    edges.sort((a, b) => b.sim.score - a.sim.score);

    const parent = Array.from({ length: n }, (_, idx) => idx);
    const membersOf = Array.from({ length: n }, (_, idx) => [idx]);
    const bestReasonOf = new Map();

    const findRoot = (x) => {
        let r = x;
        while (parent[r] !== r) r = parent[r];
        let cur = x;
        while (cur !== r) {
            const nxt = parent[cur];
            parent[cur] = r;
            cur = nxt;
        }
        return r;
    };

    const canMergeClusters = (rootA, rootB) => {
        const listA = membersOf[rootA];
        const listB = membersOf[rootB];
        if (listA.length + listB.length > maxClusterSize) return false;

        // 校验跨团一致性：若全员共享同一非泛化 seriesKey 直接放行；否则要求新团与原团全部成员均有合格边，杜绝 A-B-C 弱传递误串
        const skA = fps[listA[0]]?.seriesKey;
        if (skA && !GENERIC_ASSET_SKELETONS.has(skA)) {
            const allSameSeries = listA.every(idx => fps[idx]?.seriesKey === skA)
                && listB.every(idx => fps[idx]?.seriesKey === skA);
            if (allSameSeries) return true;
        }

        for (const a of listA) {
            for (const b of listB) {
                const s = simMatrix.get(pairKey(a, b));
                if (!s || s.score < threshold) return false;
            }
        }
        return true;
    };

    for (const { i, j, sim } of edges) {
        const rA = findRoot(i);
        const rB = findRoot(j);
        if (rA === rB) continue;
        if (!canMergeClusters(rA, rB)) continue;

        parent[rB] = rA;
        membersOf[rA].push(...membersOf[rB]);
        membersOf[rB] = [];
        const prevBest = bestReasonOf.get(rA);
        if (!prevBest || sim.score > prevBest.score) {
            bestReasonOf.set(rA, sim);
        }
    }

    const clusters = [];
    for (let r = 0; r < n; r++) {
        const idxs = membersOf[r];
        if (!idxs || idxs.length < 2) continue;
        const bestSim = bestReasonOf.get(r) || { score: threshold, reason: '同源多版本' };

        // 组内排序：当前使用中排最前，其余按自然版本号降序（使较新版本号排前面方便阅读，但不打伪造的“新版/旧版”标签）
        const sortedMembers = idxs
            .map(idx => items[idx])
            .sort((a, b) => (
                Number(Boolean(isPinned(b))) - Number(Boolean(isPinned(a)))
                || getName(b).localeCompare(getName(a), undefined, { numeric: true, sensitivity: 'base' })
            ));

        const title = extractSeriesDisplayName(getName(sortedMembers[0]));
        clusters.push({
            id: `cluster_${r}_${fnv1aHash(title)}`,
            title,
            reason: bestSim.reason,
            maxScore: bestSim.score,
            members: sortedMembers,
        });
    }

    clusters.sort((a, b) => b.maxScore - a.maxScore || b.members.length - a.members.length || a.title.localeCompare(b.title));
    return clusters;
}
