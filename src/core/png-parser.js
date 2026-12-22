/**
 * 纯前端角色卡 PNG (tEXt / iTXt: chara & ccv3) 与 JSON 无损预解析器
 * 无需先上传到酒馆后端生成冗余角色，即可在浏览器端读取完整 V2 / V3 角色卡元数据
 */

const PNG_SIGNATURE = [0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A];
const CARD_KEYWORDS = ['ccv3', 'chara']; // 与酒馆后端一致：优先 ccv3，其次 chara
const utf8Decoder = new TextDecoder('utf-8');
const latin1Decoder = new TextDecoder('iso-8859-1');

function base64ToUtf8Json(b64String) {
    const clean = b64String.replace(/\s+/g, '');
    let binaryStr;
    if (typeof atob === 'function') {
        binaryStr = atob(clean);
    } else if (typeof Buffer !== 'undefined') {
        return JSON.parse(Buffer.from(clean, 'base64').toString('utf8'));
    } else {
        throw new Error('缺少 Base64 解码支持');
    }
    const bytes = new Uint8Array(binaryStr.length);
    for (let i = 0; i < binaryStr.length; i++) {
        bytes[i] = binaryStr.charCodeAt(i);
    }
    return JSON.parse(utf8Decoder.decode(bytes));
}

function decodeCardText(text) {
    const trimmed = String(text || '').replace(/^\uFEFF/, '').trim();
    return trimmed.startsWith('{') ? JSON.parse(trimmed) : base64ToUtf8Json(trimmed);
}

/**
 * 从 PNG 二进制 ArrayBuffer / Uint8Array 提取 ccv3 或 chara JSON
 */
export function parsePngCharacterBuffer(buffer) {
    const bytes = buffer instanceof Uint8Array ? buffer : new Uint8Array(buffer);
    if (bytes.length < 8) throw new Error('文件过小，不是有效的 PNG');
    for (let i = 0; i < 8; i++) {
        if (bytes[i] !== PNG_SIGNATURE[i]) {
            throw new Error('PNG 文件头签名不匹配');
        }
    }

    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    let offset = 8;
    const chunks = new Map();

    while (offset + 12 <= bytes.length) {
        const length = view.getUint32(offset, false);
        const type = latin1Decoder.decode(bytes.subarray(offset + 4, offset + 8));
        const dataStart = offset + 8;
        const dataEnd = dataStart + length;
        if (dataEnd + 4 > bytes.length) break;

        if (type === 'tEXt' || type === 'iTXt') {
            const chunkData = bytes.subarray(dataStart, dataEnd);
            const nullIdx = chunkData.indexOf(0);
            const keyword = nullIdx > 0 ? latin1Decoder.decode(chunkData.subarray(0, nullIdx)).toLowerCase() : '';
            // 同名关键字仅取第一个（与酒馆后端 findIndex 行为一致）
            if (CARD_KEYWORDS.includes(keyword) && !chunks.has(keyword)) {
                if (type === 'tEXt') {
                    // Base64 为纯 ASCII，按 UTF-8 解码等价；同时兼容少数直接写入 UTF-8 明文 JSON 的非标卡
                    chunks.set(keyword, utf8Decoder.decode(chunkData.subarray(nullIdx + 1)));
                } else if (chunkData[nullIdx + 1] === 0) {
                    // 未压缩 iTXt: keyword \0 compressionFlag(0) compressionMethod(0) langTag \0 transKeyword \0 text
                    const langNull = chunkData.indexOf(0, nullIdx + 3);
                    const transNull = langNull >= 0 ? chunkData.indexOf(0, langNull + 1) : -1;
                    if (transNull >= 0) {
                        chunks.set(keyword, utf8Decoder.decode(chunkData.subarray(transNull + 1)));
                    }
                }
            }
        } else if (type === 'IEND') {
            break;
        }

        offset = dataEnd + 4; // 跳过 4 字节 CRC
    }

    if (!chunks.size) {
        throw new Error('PNG 图片中未检测到角色卡元数据（chara / ccv3）');
    }

    // ccv3 解码失败（损坏或非标）时回退到 chara，而不是直接判定整张卡无效
    let lastError = null;
    for (const keyword of CARD_KEYWORDS) {
        if (!chunks.has(keyword)) continue;
        try {
            return normalizeCharacterCardObject(decodeCardText(chunks.get(keyword)));
        } catch (err) {
            lastError = err;
        }
    }
    throw lastError || new Error('角色卡元数据解析失败');
}

const toText = (v) => (typeof v === 'string' ? v : (v == null ? '' : String(v)));
const toStringList = (v) => (Array.isArray(v) ? v.filter(x => x != null && typeof x !== 'object').map(String) : []);

/**
 * 统一归一化 V1 / V2 / V3 角色卡数据结构
 */
export function normalizeCharacterCardObject(raw) {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
        throw new Error('角色卡 JSON 格式无效');
    }
    const data = raw.data && typeof raw.data === 'object' ? raw.data : raw;
    const name = toText(data.name || raw.name || raw.ch_name).trim();
    if (!name) {
        throw new Error('角色卡缺少角色名称 (name)');
    }
    return {
        spec: raw.spec || (raw.data ? 'chara_card_v2' : 'chara_card_v1'),
        name,
        description: toText(data.description ?? raw.description),
        personality: toText(data.personality ?? raw.personality),
        scenario: toText(data.scenario ?? raw.scenario),
        first_mes: toText(data.first_mes ?? raw.first_mes),
        mes_example: toText(data.mes_example ?? raw.mes_example),
        creator_notes: toText(data.creator_notes ?? raw.creatorcomment),
        system_prompt: toText(data.system_prompt),
        post_history_instructions: toText(data.post_history_instructions),
        alternate_greetings: toStringList(data.alternate_greetings),
        tags: toStringList(Array.isArray(data.tags) ? data.tags : raw.tags),
        creator: toText(data.creator),
        character_version: toText(data.character_version),
        character_book: data.character_book && typeof data.character_book === 'object' ? data.character_book : null,
        extensions: data.extensions && typeof data.extensions === 'object' ? structuredClone(data.extensions) : {},
        raw,
    };
}

/**
 * 从浏览器 File 对象解析角色卡（自动识别 .png 与 .json）
 */
export async function parseCharacterFile(file) {
    const fileName = String(file?.name || '').toLowerCase();
    if (fileName.endsWith('.json') || file?.type === 'application/json') {
        const text = await file.text();
        return {
            isPng: false,
            file,
            card: normalizeCharacterCardObject(JSON.parse(text.replace(/^\uFEFF/, ''))),
        };
    }
    const buf = await file.arrayBuffer();
    return {
        isPng: true,
        file,
        card: parsePngCharacterBuffer(buf),
    };
}
