/**
 * 相似度识别与双重指纹计算工具
 * 用于预设、世界书、角色卡、UI美化主题的同名/版本更新/内容重合识别
 */

/**
 * 剥离文件名后缀、版本号 (v1.2 / ver2.0)、日期戳、复制序号 ((1) / _副本 / 修复版) 等噪音，提取核心骨架名
 */
export function normalizeSkeletonName(rawName) {
    if (rawName === null || rawName === undefined || rawName === '') return '';
    return String(rawName)
        .replace(/\.(json|png|jsonl|world|lorebook|txt|settings)$/i, '')
        .trim()
        // 去掉括号内的版本号/状态词，如 (1), (v2.1), 【修复版】, [最终版]
        .replace(/[([【（]\s*(?:v?\d+(?:\.\d+)*|\d{4}[-.]?\d{1,2}[-.]?\d{1,2}|修复版?|更新版?|正式版?|最终版?|测试版?|副本|copy)\s*[)\]】）]/gi, ' ')
        .trim()
        // 去掉尾随版本号与日期，如 v1.2.3, _v2, -20250301, _2025-03-01
        .replace(/(?:[-_\s]|^)(?:v|ver|version)\.?\s*\d+(?:\.\d+)*[a-z]?\s*$/gi, '')
        .replace(/[-_\s]+(?:\d{6,8}|\d{4}[-.]\d{1,2}[-.]\d{1,2})\s*$/g, '')
        .replace(/[-_\s]*(?:修复版|更新版|最终版|副本|拷贝)\s*$/gi, '')
        .replace(/[-_\s]+copy\s*$/gi, '')
        .replace(/[\s\-_.:：·]+/g, '')
        .toLowerCase()
        .trim();
}

/**
 * 基于字符二元组 (Bigram) 的 Sørensen–Dice 文本相似度 (0 ~ 1)，完美兼容中英文混排
 * 按 Unicode 码点切分，避免 emoji 等代理对字符被拆成半个字符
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

/**
 * 集合重合度（综合 Jaccard 与 Overlap 系数，防止新版新增大量条目导致分母过大漏判）
 */
export function setOverlapScore(itemsA, itemsB) {
    const setA = new Set([...(itemsA || [])].map(x => String(x ?? '').trim()).filter(Boolean));
    const setB = new Set([...(itemsB || [])].map(x => String(x ?? '').trim()).filter(Boolean));
    if (!setA.size || !setB.size) return 0;
    let common = 0;
    for (const item of setA) {
        if (setB.has(item)) common++;
    }
    const jaccard = common / (setA.size + setB.size - common);
    const containment = common / Math.min(setA.size, setB.size);
    return jaccard * 0.6 + containment * 0.4;
}

/**
 * 去掉 .json 后缀后比较是否为同一名称（忽略大小写：Windows/macOS 文件系统大小写不敏感，视为同一文件）
 */
export function isSameResourceName(nameA, nameB) {
    const clean = (n) => String(n ?? '').replace(/\.json$/i, '').trim().toLowerCase();
    const a = clean(nameA);
    return Boolean(a) && a === clean(nameB);
}

// 酒馆原生内置固定系统条目 ID（所有预设都有，计算预设相似度时应排除以免假阳性）
export const BUILTIN_PROMPT_IDS = new Set([
    'main', 'nsfw', 'jailbreak', 'dialogueExamples', 'chatHistory',
    'worldInfoBefore', 'worldInfoAfter', 'charDescription', 'charPersonality',
    'scenario', 'personaDescription', 'enhanceDefinitions',
]);

/**
 * 评估两个对话补全预设的相似度
 * 返回 { score: 0~1, reason: string, isExactName: boolean }
 */
export function evaluatePresetSimilarity(newPreset, newName, oldPreset, oldName) {
    const cleanNew = String(newName || '').replace(/\.json$/i, '').trim();
    const cleanOld = String(oldName || '').replace(/\.json$/i, '').trim();
    const isExactName = isSameResourceName(cleanNew, cleanOld);

    const skelNew = normalizeSkeletonName(cleanNew);
    const skelOld = normalizeSkeletonName(cleanOld);
    const nameScore = skelNew && skelOld
        ? (skelNew === skelOld ? 1 : diceTextSimilarity(skelNew, skelOld))
        : 0;

    const extractCustomFingerprints = (preset) => {
        const prompts = Array.isArray(preset?.prompts) ? preset.prompts : [];
        const ids = [];
        const names = [];
        for (const p of prompts) {
            if (!p || BUILTIN_PROMPT_IDS.has(p.identifier)) continue;
            if (p.identifier) ids.push(`id:${p.identifier}`);
            const rawName = String(p.name ?? '').trim();
            if (rawName) names.push(`nm:${normalizeSkeletonName(rawName) || rawName.toLowerCase()}`);
        }
        return { ids, names };
    };

    const fpNew = extractCustomFingerprints(newPreset);
    const fpOld = extractCustomFingerprints(oldPreset);

    const idOverlap = setOverlapScore(fpNew.ids, fpOld.ids);
    const promptNameOverlap = setOverlapScore(fpNew.names, fpOld.names);
    const entryScore = Math.max(idOverlap, promptNameOverlap * 0.95);

    let score = 0;
    let reason = '';
    if (isExactName) {
        score = 1;
        reason = '预设名称完全相同';
    } else if (skelNew && skelNew === skelOld && skelNew.length >= 2) {
        score = Math.max(0.88, entryScore);
        reason = `同系列预设名称（条目重合度 ${Math.round(entryScore * 100)}%）`;
    } else if (entryScore >= 0.55) {
        score = entryScore;
        reason = `内部提示词条目高度重合（${Math.round(entryScore * 100)}%）`;
    } else {
        score = nameScore * 0.45 + entryScore * 0.55;
        reason = `综合相似度 ${Math.round(score * 100)}%`;
    }

    return { score, nameScore, entryScore, isExactName, reason };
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
 * 提取单个世界书条目的识别签名：
 * - rawTitle：原始标题（去首尾空白、小写），用于精确匹配
 * - title：去版本号骨架标题，用于模糊匹配
 * - keys：触发词去重排序串（忽略大小写，兼容 key / keys 两种字段）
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

/**
 * 评估两本世界书的相似度（支持名字完全不同但条目名/关键词一样）
 */
export function evaluateWorldbookSimilarity(newBook, newName, oldBook, oldName) {
    const cleanNew = String(newName || '').replace(/\.json$/i, '').trim();
    const cleanOld = String(oldName || '').replace(/\.json$/i, '').trim();
    const isExactName = isSameResourceName(cleanNew, cleanOld);

    const skelNew = normalizeSkeletonName(cleanNew);
    const skelOld = normalizeSkeletonName(cleanOld);

    const extractEntrySignatures = (book) => {
        const comments = [];
        const keys = [];
        for (const e of getWorldbookEntriesList(book)) {
            const sig = getWorldbookEntrySignature(e);
            if (sig.title) comments.push(sig.title);
            if (sig.keys) keys.push(sig.keys);
        }
        return { comments, keys };
    };

    const sigNew = extractEntrySignatures(newBook);
    const sigOld = extractEntrySignatures(oldBook);

    const commentScore = setOverlapScore(sigNew.comments, sigOld.comments);
    const keyScore = setOverlapScore(sigNew.keys, sigOld.keys);
    const entryScore = Math.max(commentScore, keyScore * 0.9, (commentScore + keyScore) / 2);

    let score = 0;
    let reason = '';
    if (isExactName) {
        score = 1;
        reason = '世界书名称完全相同';
    } else if (skelNew && skelNew === skelOld && skelNew.length >= 2) {
        score = Math.max(0.86, entryScore);
        reason = `同系列世界书名（条目重合 ${Math.round(entryScore * 100)}%）`;
    } else if (entryScore >= 0.55) {
        score = entryScore;
        reason = `条目名/触发词高度重合（${Math.round(entryScore * 100)}%）`;
    } else {
        const nameScore = skelNew && skelOld ? diceTextSimilarity(skelNew, skelOld) : 0;
        score = nameScore * 0.35 + entryScore * 0.65;
        reason = `综合相似度 ${Math.round(score * 100)}%`;
    }

    return { score, entryScore, isExactName, reason };
}

/**
 * 评估两个 UI 美化主题的相似度
 */
export function evaluateThemeSimilarity(newTheme, oldTheme) {
    const nameNew = String(newTheme?.name || '').trim();
    const nameOld = String(oldTheme?.name || '').trim();
    if (!nameNew || !nameOld) return { score: 0, isExactName: false, reason: '' };

    const isExactName = nameNew.toLowerCase() === nameOld.toLowerCase();
    if (isExactName) {
        return { score: 1, isExactName: true, reason: '美化主题名称完全相同' };
    }

    const skelNew = normalizeSkeletonName(nameNew);
    const skelOld = normalizeSkeletonName(nameOld);
    const cssNew = String(newTheme?.custom_css || '').trim();
    const cssOld = String(oldTheme?.custom_css || '').trim();

    let cssScore = 0;
    if (cssNew.length > 40 && cssOld.length > 40) {
        if (cssNew === cssOld) {
            cssScore = 1;
        } else {
            // 取前 600 字符（通常含作者头部注释与核心选择器）+ 选择器骨架比对
            const headSim = diceTextSimilarity(cssNew.slice(0, 600), cssOld.slice(0, 600));
            const selNew = (cssNew.match(/[#.][a-zA-Z_-][a-zA-Z0-9_-]*/g) || []).slice(0, 120);
            const selOld = (cssOld.match(/[#.][a-zA-Z_-][a-zA-Z0-9_-]*/g) || []).slice(0, 120);
            const selSim = setOverlapScore(selNew, selOld);
            cssScore = Math.max(headSim, selSim);
        }
    }

    if (skelNew && skelNew === skelOld && skelNew.length >= 2) {
        return { score: Math.max(0.88, cssScore), isExactName: false, reason: '同系列主题名称（版本更新）' };
    }
    if (cssScore >= 0.78) {
        return { score: cssScore, isExactName: false, reason: `Custom CSS 代码重合度 ${Math.round(cssScore * 100)}%` };
    }
    const nameSim = diceTextSimilarity(skelNew || nameNew, skelOld || nameOld);
    const total = nameSim * 0.5 + cssScore * 0.5;
    return { score: total, isExactName: false, reason: `相似度 ${Math.round(total * 100)}%` };
}
