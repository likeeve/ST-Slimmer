// 轻量静态分析。只追踪具名函数和明确的相对导入，不执行插件代码。
const strings = /"(?:\\[\s\S]|[^"\\\r\n])*"|'(?:\\[\s\S]|[^'\\\r\n])*'|`(?:\\[\s\S]|[^`\\])*`/g;
const definitions = /(?:\bfunction\s+([\w$]+)\s*\([^(){}]*\)\s*(?=\{)|\b(?:const|let|var)\s+([\w$]+)\s*=\s*(?:async\s+)?(?:\([^(){}]*\)|[\w$]+)\s*=>\s*)/g;

function indexFunctions(source) {
    // 保持偏移不变，字符串里的调用示例和括号不参与建图。
    const code = source.replace(strings, s => ' '.repeat(s.length));
    const ends = new Map(), stack = [];
    for (const m of code.matchAll(/[{}]/g)) {
        if (m[0] === '{') stack.push(m.index);
        else if (stack.length) ends.set(stack.pop(), m.index);
    }
    const functions = new Map();
    for (const m of code.matchAll(definitions)) {
        const name = m[1] || m[2];
        const pos = m.index + m[0].length;
        const block = code[pos] === '{';
        const start = block ? pos + 1 : pos;
        // 简写箭头函数只接受同一行内的表达式，避免把下一条语句当作函数体。
        const end = block ? ends.get(pos) : start + /^[^;\r\n]*/.exec(code.slice(start))[0].length;
        if (end == null || functions.has(name)) {
            functions.set(name, null);
            continue;
        }
        const exported = /\bexport\s+(?:async\s+)?$/.test(code.slice(Math.max(0, m.index - 48), m.index));
        functions.set(name, { name, begin: m.index, start, end, exported });
    }
    return { code, functions };
}

function references(code) {
    const names = new Set();
    for (const m of code.matchAll(/(?<![\w$.])([\w$]+)\s*(?:\?\.)?\(/g)) names.add(m[1]);
    for (const m of code.matchAll(/(?:\.on|\.addEventListener|\beventOn|\beventMakeLast)\s*\([^,;()]*,\s*([\w$]+)\s*[,)]|\.(?:map|forEach|filter|then)\s*\(\s*([\w$]+)\s*\)/g)) {
        names.add(m[1] || m[2]);
    }
    return names;
}

// 每个采样片段独立索引。仅当有相关用途时才处理函数体，索引随扫描结束释放。
export function createCallScope(source, loadModule) {
    let index;
    function getIndex() {
        if (index) return index;
        index = indexFunctions(source);
        index.imports = new Map();
        if (loadModule) {
            for (const m of source.matchAll(/\bimport\s*\{([^{}]+)\}\s*from\s*['"](\.[^'"]+\.m?js)['"]/g)) {
                if (!index.code.startsWith('import', m.index)) continue;
                for (const part of m[1].split(',')) {
                    const [name, alias = name] = part.trim().split(/\s+as\s+/);
                    if (name) index.imports.set(alias, { name, path: m[2] });
                }
            }
        }
        return index;
    }
    function resolve(name, imported = false) {
        const { functions, imports } = getIndex();
        if (functions.has(name)) {
            const fn = functions.get(name);
            if (!fn || (imported && !fn.exported)) return null;
            fn.scope = scope;
            return fn;
        }
        const dep = imports.get(name);
        if (dep && !imported) return loadModule(dep.path)?.resolve(dep.name, true);
    }
    function linkedText(offset, callback) {
        const { functions, code } = getIndex();
        if (callback && code[offset] !== source[offset]) return '';
        let root;
        for (const fn of functions.values()) {
            if (fn && fn.begin <= offset && offset < fn.end && (!root || root.start < fn.start)) root = fn;
        }
        // 函数名本身也可能表达用途；顶层只跟随当前语句的显式调用。
        const start = Math.max(offset - 400, code.lastIndexOf(';', offset) + 1, 0);
        const end = code.indexOf(';', offset);
        const stop = Math.min(offset + 400, end < 0 ? code.length : end);
        const statement = code.slice(start, stop);
        const queue = [], seen = new Set();
        function enqueue(fn, depth) {
            if (!fn || seen.has(fn) || seen.size >= 16) return;
            seen.add(fn);
            queue.push({ fn, depth });
        }
        if (callback) enqueue(resolve(callback), 0);
        else if (root) enqueue(resolve(root.name), 0);
        else for (const name of references(statement)) enqueue(resolve(name), 0);
        const parts = [];
        if (!callback && !root && queue.length) parts.push(source.slice(start, stop));
        for (const { fn, depth } of queue) {
            const { start, end, scope } = fn;
            if (end - start > 64000) continue;
            fn.text ??= scope.source.slice(start, end).replace(strings, s => /[(){}]/.test(s) ? '""' : s);
            parts.push(fn.name, fn.text);
            if (depth >= 2) continue;
            fn.calls ??= references(scope.getIndex().code.slice(start, end));
            for (const name of fn.calls) {
                enqueue(scope.resolve(name), depth + 1);
            }
        }
        return parts.join('\n');
    }
    const scope = { source, getIndex, resolve, linkedText };
    return scope;
}
