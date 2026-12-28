// 轻量零依赖纯前端 ZIP 打包器
let crcTableCache = null;
function updateCrc32(bytes, crc) {
    if (!crcTableCache) {
        crcTableCache = new Uint32Array(256);
        for (let i = 0; i < 256; i++) {
            let c = i;
            for (let k = 0; k < 8; k++) c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
            crcTableCache[i] = c >>> 0;
        }
    }
    for (let i = 0; i < bytes.length; i++) crc = crcTableCache[(crc ^ bytes[i]) & 0xff] ^ (crc >>> 8);
    return crc;
}

export function createZipWriter() {
    let count = 0;
    const enc = new TextEncoder();
    const localParts = [];
    const cdParts = [];
    let offset = 0;
    let cdSize = 0;

    const now = new Date();
    const dosYear = Math.max(0, Math.min(127, now.getFullYear() - 1980));
    const dosDate = (dosYear << 9) | ((now.getMonth() + 1) << 5) | now.getDate();
    const dosTime = (now.getHours() << 11) | (now.getMinutes() << 5) | (now.getSeconds() >> 1);

    function add(name, content) {
        addChunks(name, [content instanceof Uint8Array ? content : enc.encode(content)]);
    }

    function addChunks(name, chunks) {
        const nameBytes = enc.encode(name);
        let crc = 0xffffffff;
        let size = 0;
        const parts = [];
        for (const chunk of chunks) {
            size += chunk.length;
            if (count >= 65534 || nameBytes.length > 65535 ||
                offset + cdSize + 98 + 2 * nameBytes.length + size >= 0xffffffff) {
                throw new Error('备份超过 ZIP 容量，请分批处理');
            }
            crc = updateCrc32(chunk, crc);
            parts.push(new Blob([chunk]));
        }
        crc = (crc ^ 0xffffffff) >>> 0;

        const lh = new DataView(new ArrayBuffer(30));
        lh.setUint32(0, 0x04034b50, true);
        lh.setUint16(4, 20, true);
        lh.setUint16(6, 0x0800, true);
        lh.setUint16(10, dosTime, true);
        lh.setUint16(12, dosDate, true);
        lh.setUint32(14, crc, true);
        lh.setUint32(18, size, true);
        lh.setUint32(22, size, true);
        lh.setUint16(26, nameBytes.length, true);
        localParts.push(new Uint8Array(lh.buffer), nameBytes, new Blob(parts));
        count++;

        const cd = new DataView(new ArrayBuffer(46));
        cd.setUint32(0, 0x02014b50, true);
        cd.setUint16(4, 20, true);
        cd.setUint16(6, 20, true);
        cd.setUint16(8, 0x0800, true);
        cd.setUint16(12, dosTime, true);
        cd.setUint16(14, dosDate, true);
        cd.setUint32(16, crc, true);
        cd.setUint32(20, size, true);
        cd.setUint32(24, size, true);
        cd.setUint16(28, nameBytes.length, true);
        cd.setUint32(42, offset, true);
        cdParts.push(new Uint8Array(cd.buffer), nameBytes);

        offset += 30 + nameBytes.length + size;
        cdSize += 46 + nameBytes.length;
    }

    function finish() {
        const eocd = new DataView(new ArrayBuffer(22));
        eocd.setUint32(0, 0x06054b50, true);
        eocd.setUint16(8, count, true);
        eocd.setUint16(10, count, true);
        eocd.setUint32(12, cdSize, true);
        eocd.setUint32(16, offset, true);
        return new Blob([...localParts, ...cdParts, eocd.buffer], { type: 'application/zip' });
    }
    return { add, addChunks, finish };
}
