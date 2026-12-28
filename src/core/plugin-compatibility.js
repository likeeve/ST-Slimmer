// 只分析已经读取的源码窗口。跳过字符串中的示例，保留有限的字面量标识，不执行插件代码。
const candidates = /"(?:\\[\s\S]|[^"\\\r\n])*"|'(?:\\[\s\S]|[^'\\\r\n])*'|\x60(?:\\[\s\S]|[^\x60\\])*\x60|\b(?:SlashCommand\s*\.\s*fromProps|(?:SlashCommandParser\s*\.\s*)?addCommandObject|registerSlashCommand|SlashCommandParser\s*\.\s*addCommand|hotkeys|Mousetrap\s*\.\s*bind|(?:document|window|globalThis)\s*\.\s*addEventListener|localStorage|sessionStorage|extension_settings|extensionSettings|window|globalThis|XMLHttpRequest|EventTarget|Element|Node|Storage|Object\s*\.\s*defineProperty)\b/g;
const literal = /^["'\x60]/;
const namePattern = /^[\p{L}\p{N}_@.-]{1,64}$/u;
const native = /^(?:(?:window|globalThis)\.(fetch|setTimeout|setInterval|requestAnimationFrame|addEventListener|postMessage|alert|confirm|prompt)|((?:XMLHttpRequest\.prototype\.(?:open|send)|EventTarget\.prototype\.(?:addEventListener|removeEventListener)|Storage\.prototype\.(?:setItem|getItem)|(?:Node|Element)\.prototype\.(?:appendChild|removeChild|setAttribute))))$/;

export function newCompatibility() {
    return { commands: new Set(), shortcuts: new Set(), hooks: new Set(), writes: new Set() };
}

function add(set, value) {
    // 避免缓存的短字符串以切片形式保留整个源码窗口。
    if (value && set.size < 64 && !set.has(value)) set.add([...value].join(''));
}

// 只取对象顶层字段，避免把参数名当成指令。旧接口只认第三个位置的别名数组。
function commandFields(source, legacy, out) {
    const tokens = /"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|\x60(?:\\.|[^\x60\\])*\x60|[\w$]+|[^\s]/g;
    let depth = 0, arg = 0, field = '', previous = '', aliases = false;
    let match;
    while ((match = tokens.exec(source))) {
        const token = match[0];
        const value = literal.test(token) ? token.slice(1, -1) : token;
        if (depth === 0 && token === (legacy ? ')' : '}')) break;
        if (!depth && token === ',') { arg++; field = ''; }
        if (!legacy && !depth && (!previous || previous === ',')) field = value;
        if (literal.test(token) && namePattern.test(value) && /^\s*[,})\]]/.test(source.slice(tokens.lastIndex, tokens.lastIndex + 64))) {
            if ((!depth && (legacy ? !previous : field === 'name' && previous === ':')) ||
                (aliases && depth === 1 && ['[', ','].includes(previous))) add(out, value);
        }
        if (!depth && token === '[') aliases = legacy ? arg === 2 : field === 'aliases' && previous === ':';
        if ('([{'.includes(token)) depth++;
        if (')]}'.includes(token) && --depth === 0) aliases = false;
        previous = token;
    }
}

const modifiers = ['Ctrl', 'Alt', 'Shift', 'Meta'];
function shortcut(raw) {
    const keys = raw.toLowerCase().replace(/\s/g, '').replace(/control/g, 'ctrl').replace(/cmd|command/g, 'meta').split('+');
    const key = keys.pop()?.replace(/^key([a-z])$|^digit(\d)$/, '$1$2');
    if (!/^(?:[a-z0-9]|f[1-9]|f1[0-2]|enter|escape|space|tab|backspace|delete|arrow(?:up|down|left|right))$/.test(key)) return;
    const mods = modifiers.filter(m => keys.includes(m.toLowerCase()));
    if (mods.length !== keys.length || (!mods.length && !/^f\d/.test(key))) return;
    return [...mods, key.toUpperCase()].join('+');
}

function keyListener(tail, out) {
    const head = /^\(\s*['"]keydown['"]\s*,\s*(?:async\s+)?(?:function\s*\w*\s*)?\(?\s*(\w+)\s*\)?\s*(?:=>)?\s*\{/.exec(tail);
    if (!head) return;
    const body = tail.slice(head[0].length, 750).split('}')[0];
    const condition = /^\s*if\s*\(([^{};]{1,300})\)\s*(?:\{|[a-z_$])/i.exec(body)?.[1];
    if (!condition || /[!|?]/.test(condition)) return;
    const parts = condition.replace(/\s/g, '').split('&&');
    const keys = [];
    let key;
    for (const part of parts) {
        if (!part.startsWith(head[1] + '.')) return;
        const prop = part.slice(head[1].length + 1);
        if (/^(ctrl|alt|shift|meta)Key$/.test(prop)) keys.push(prop.slice(0, -3));
        else {
            const match = /^(?:key(?:\.toLowerCase\(\))?|code)===?['"](\w+)['"]$/.exec(prop);
            if (!match || key) return;
            key = match[1];
        }
    }
    if (key) add(out, shortcut([...keys, key].join('+')));
}

export function collectCompatibility(source, out = newCompatibility()) {
    let remaining = 1024;
    for (const match of source.matchAll(candidates)) {
        if (literal.test(match[0])) continue;
        if (--remaining < 0) break;
        const token = match[0].replace(/\s/g, '');
        const end = match.index + match[0].length;
        const snippet = source.slice(end, end + 800);
        const tail = snippet.trimStart();
        if (token.endsWith('fromProps') || token.endsWith('addCommandObject') || token.endsWith('addCommand') || token === 'registerSlashCommand') {
            const legacy = token === 'registerSlashCommand' || token.endsWith('.addCommand');
            const head = (legacy ? /^\(\s*/ : /^\(\s*\{\s*/).exec(tail);
            if (head && out.commands.size < 64) {
                const start = end + snippet.length - tail.length + head[0].length;
                commandFields(source.slice(start, end + 3000), legacy, out.commands);
            }
        } else if (token.endsWith('addEventListener')) {
            if (!token.startsWith('document.') && /^=(?![=>])/.test(tail)) add(out.hooks, 'addEventListener');
            else keyListener(tail, out.shortcuts);
        } else if (token === 'hotkeys' || token === 'Mousetrap.bind') {
            const keys = /^\(\s*['"]([^'"]{1,100})['"]\s*,/.exec(tail)?.[1];
            if (keys) for (const key of keys.split(',')) add(out.shortcuts, shortcut(key));
        } else if (/^(?:localStorage|sessionStorage|extensionSettings|extension_settings)$/.test(token)) {
            const settings = token.startsWith('extension');
            const call = !settings && /^\.\s*setItem\s*\(\s*['"\x60]([^'"\x60]{1,64})['"\x60]\s*,/.exec(tail);
            const prop = /^(?:\.\s*([\w$]+)|\[\s*['"]([^'"]{1,64})['"]\s*\])\s*(?:\?\?=|\|\|=|=(?![=>]))/.exec(tail);
            const key = call?.[1] || prop?.[1] || prop?.[2];
            if (key && namePattern.test(key)) add(out.writes, (settings ? '插件设置' : token === 'localStorage' ? '本地存储' : '临时存储') + ' · ' + key);
        } else {
            const def = token === 'Object.defineProperty' && /^\(\s*([\w.]+)\s*,\s*['"](\w+)['"]\s*,\s*\{/.exec(tail);
            const prop = /^((?:\.\s*prototype\s*)?\.\s*\w+|\[\s*['"]\w+['"]\s*\])\s*=(?![=>])/.exec(tail);
            const path = def ? def[1] + '.' + def[2] : prop && token + prop[1].replace(/\s/g, '').replace(/^\[['"](\w+)['"]\]$/, '.$1');
            const hit = path && native.exec(path);
            if (hit) add(out.hooks, hit[1] || hit[2]);
        }
    }
    return out;
}

const categories = {
    commands: ['同一条 /指令可能打开不同功能', '如果输入指令后打开了别的功能，先试试另一条别名，或只保留一个插件的指令开关。'],
    shortcuts: ['一个快捷键可能触发多个功能', '按一次有两个反应时，去其中一个插件的设置里换个按键。只在不同窗口生效的快捷键可以共存。'],
    hooks: ['多个插件可能改动了同一个浏览器功能', '这些改动可以共存。如果发送或点击失灵，先暂停其中一个相关功能，刷新再试，测完恢复。'],
    writes: ['多个插件可能把设置存到同一处', '如果设置总被改回去，先备份，再分别保存并刷新核对。不要直接清空缓存。'],
};

export function compatibilityFindings(extensions, summaries) {
    const findings = [];
    for (const [kind, [category, reason]] of Object.entries(categories)) {
        const owners = new Map();
        for (const ext of extensions) {
            if (!ext.isThirdParty || ext.isDisabled) continue;
            const summary = summaries.get(ext.rawName);
            for (const key of summary?.compatibility?.[kind] || (kind === 'commands' ? summary?.slashCommands : []) || []) {
                if (!owners.has(key)) owners.set(key, new Set());
                owners.get(key).add(ext);
            }
        }
        const groups = new Map();
        for (const [key, set] of owners) {
            if (set.size < 2) continue;
            const all = [...set];
            const id = 'code_' + kind + '_' + JSON.stringify(all.map(e => e.rawName));
            if (!groups.has(id)) {
                if (groups.size >= 12) continue;
                groups.set(id, { id, category, reason, confidence: '源码线索，未确认是否同时生效', extraLines: [],
                    includesSelf: all.some(e => e.isSelf), plugins: all.filter(e => !e.isSelf) });
            }
            const lines = groups.get(id).extraLines;
            if (lines.length < 6) lines.push((kind === 'commands' ? '/' : '') + key + '（' + all.map(e => e.displayName).join('、') + '）');
        }
        findings.push(...groups.values());
    }
    return findings;
}

export function dependencyFindings(extensions, modules) {
    const installed = new Map(extensions.map(e => [e.rawName, e]));
    const findings = [];
    for (const ext of extensions) {
        if (ext.isDisabled || !ext.isThirdParty || ext.isSelf) continue;
        const lines = [];
        for (const name of new Set(ext.dependencies)) {
            const dep = installed.get(name);
            if (!dep) lines.push('安装列表里没找到 ' + name);
            else if (dep.isDisabled) lines.push('已关闭 ' + dep.displayName + '（' + name + '）');
        }
        if (Array.isArray(modules)) for (const name of new Set(ext.requires)) {
            if (!modules.includes(name)) lines.push('额外服务当前未提供 ' + name);
        }
        if (lines.length) findings.push({ id: 'dependency_' + ext.rawName, category: '插件需要的功能还没就绪',
            confidence: '已核对插件清单与当前可用项', plugins: [ext], extraLines: lines.slice(0, 8),
            reason: '「' + ext.displayName + '」可能无法启动。已关闭的依赖可在「已关闭」里重新开启。缺少其他项目时先核对安装说明，再刷新酒馆重扫。' });
    }
    return findings;
}
