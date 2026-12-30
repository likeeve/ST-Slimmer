// 只保留列表所需的元数据。脚本树由酒馆助手读取、更新和保存。
const scopes = {global:'全局',preset:'当前预设',character:'当前角色'};

function source(type,helper,ctx) {
    if (type === 'global') return 'global';
    if (type === 'preset') return helper.getLoadedPresetName?.() || ctx.chatCompletionSettings?.preset_settings_openai;
    if (type === 'character') return typeof helper.getCurrentCharacterId === 'function'
        ? helper.getCurrentCharacterId() : ctx.characters?.[ctx.characterId]?.avatar;
}

function* scripts(tree) {
    for (const node of tree) {
        if (node.type === 'folder') {
            for (const script of node.scripts) yield {script,folder:node,list:node.scripts};
        } else if (node.type === 'script') yield {script:node,list:tree};
    }
}

export function helperRows(helper,ctx) {
    const rows = [], unavailable = [];
    if (typeof helper?.getScriptTrees !== 'function') return {rows,unavailable:['酒馆助手接口']};
    const enabled = ctx.extensionSettings?.tavern_helper?.script?.enabled;
    for (const [type,label] of Object.entries(scopes)) {
        try {
            const owner = source(type,helper,ctx);
            if (!owner) continue;
            const library = type === 'global' ? enabled?.global :
                enabled?.[type === 'preset' ? 'presets' : 'characters']?.includes(owner);
            const entries = [...scripts(helper.getScriptTrees({type}))];
            const seen = new Set(), duplicates = new Set();
            for (const {script} of entries) {
                if (seen.has(script.id)) duplicates.add(script.id);
                seen.add(script.id);
            }
            for (const {script,folder} of entries) {
                const id = script.id;
                const path = [label,type !== 'global' && owner,folder?.name].filter(Boolean).join(' / ');
                rows.push({
                    scriptType:type, owner, id, folderId:folder?.id, folderSlug:path,
                    displayName:script.name || '未命名脚本', category:'酒馆助手脚本',
                    isDisabled:!script.enabled, libraryOff:library === false, folderOff:folder?.enabled === false,
                    writable:typeof helper.updateScriptTreesWith === 'function' && typeof id === 'string' &&
                        Boolean(id) && !duplicates.has(id) && typeof script.enabled === 'boolean',
                });
            }
        } catch { unavailable.push(label); }
    }
    return {rows,unavailable};
}

function targets(tree,rows,helper,ctx) {
    const byId = new Map();
    for (const item of scripts(tree)) {
        const id = item.script.id;
        byId.set(id,byId.has(id) ? null : item);
    }
    const owner = source(rows[0].scriptType,helper,ctx);
    return rows.map(row => {
        const item = byId.get(row.id);
        if (!item || !row.writable || !owner || owner !== row.owner || item.folder?.id !== row.folderId ||
            (item.script.name || '未命名脚本') !== row.displayName || item.script.enabled !== !row.isDisabled)
            throw Error('脚本、角色或预设已变化，请重新扫描。');
        byId.delete(row.id);
        return item;
    });
}

export async function editHelperScripts(rows,action,helper,ctx,guard) {
    if (!['enable','disable','delete'].includes(action)) throw Error('未知脚本操作');
    const batches = new Map();
    for (const row of rows) {
        if (!batches.has(row.scriptType)) batches.set(row.scriptType,[]);
        batches.get(row.scriptType).push(row);
    }
    // 跨库操作先核对全部目标。写入时重新取得当前树，每个库只更新一次。
    if (batches.size > 1) for (const [type,batch] of batches)
        targets(helper.getScriptTrees({type}),batch,helper,ctx);
    let done = 0;
    try {
        for (const [type,batch] of batches) {
            guard?.();
            const result = await helper.updateScriptTreesWith(tree => {
                for (const {script,list} of targets(tree,batch,helper,ctx)) {
                    if (action === 'delete') list.splice(list.indexOf(script),1);
                    else script.enabled = action === 'enable';
                }
                return tree;
            },{type});
            const after = new Map([...scripts(result)].map(({script}) => [script.id,script.enabled]));
            if (batch.some(row => action === 'delete' ? after.has(row.id) : after.get(row.id) !== (action === 'enable')))
                throw Error('助手未确认脚本变更，请重新扫描。');
            done += batch.length;
        }
    } catch (error) {
        if (done) throw Error('已确认完成 ' + done + ' 项，后续操作中断。' + error.message);
        throw error;
    }
}
