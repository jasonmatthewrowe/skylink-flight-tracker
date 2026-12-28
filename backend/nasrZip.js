/**
 * nasrZip.js — read one entry out of a ZIP, with no dependencies.
 *
 * The NASR builders used `powershell.exe Expand-Archive`, which is fine on the
 * Windows dev box and useless everywhere else: the scheduled rebuild now runs
 * inside a Linux container that has no PowerShell and no `unzip`. Node ships
 * zlib but no archive reader, and a NASR zip is a single deflated member, so
 * the few dozen lines of ZIP structure below are cheaper than a dependency.
 *
 * Deliberately minimal: central directory, local header, inflate. No ZIP64, no
 * encryption, no multi-disk - none of which NASR produces. Anything else throws
 * rather than returning half an answer.
 */
import fs from 'fs';
import zlib from 'zlib';

const EOCD_SIG   = 0x06054b50;
const CEN_SIG    = 0x02014b50;
const LOC_SIG    = 0x04034b50;
const ZIP64_MARK = 0xffffffff;

/** Find the end-of-central-directory record, scanning back over any comment. */
function findEocd(buf) {
    const min = Math.max(0, buf.length - 22 - 0xffff);
    for (let i = buf.length - 22; i >= min; i--) {
        if (buf.readUInt32LE(i) === EOCD_SIG) return i;
    }
    throw new Error('not a ZIP file (no end-of-central-directory record)');
}

/**
 * Return the named entry's bytes.
 * @param {string} zipPath
 * @param {string|RegExp} entry exact name, or a pattern to match one
 */
export function readZipEntry(zipPath, entry) {
    const buf = fs.readFileSync(zipPath);
    const eocd = findEocd(buf);

    const count = buf.readUInt16LE(eocd + 10);
    let offset  = buf.readUInt32LE(eocd + 16);
    if (offset === ZIP64_MARK) throw new Error('ZIP64 archives are not supported');

    const match = (name) => entry instanceof RegExp ? entry.test(name) : name === entry;
    const names = [];

    for (let i = 0; i < count; i++) {
        if (buf.readUInt32LE(offset) !== CEN_SIG) throw new Error('corrupt central directory');
        const method   = buf.readUInt16LE(offset + 10);
        const compSize = buf.readUInt32LE(offset + 20);
        const nameLen  = buf.readUInt16LE(offset + 28);
        const extraLen = buf.readUInt16LE(offset + 30);
        const cmtLen   = buf.readUInt16LE(offset + 32);
        const localAt  = buf.readUInt32LE(offset + 42);
        const name     = buf.toString('utf8', offset + 46, offset + 46 + nameLen);
        names.push(name);

        if (match(name)) {
            if (compSize === ZIP64_MARK || localAt === ZIP64_MARK)
                throw new Error(`ZIP64 entry ${name} is not supported`);
            if (buf.readUInt32LE(localAt) !== LOC_SIG)
                throw new Error(`corrupt local header for ${name}`);
            // The local header's name/extra lengths are authoritative for where
            // the data starts; they are allowed to differ from the central ones.
            const dataAt = localAt + 30
                         + buf.readUInt16LE(localAt + 26)
                         + buf.readUInt16LE(localAt + 28);
            const body = buf.subarray(dataAt, dataAt + compSize);
            if (method === 0) return body;                       // stored
            if (method === 8) return zlib.inflateRawSync(body);   // deflate
            throw new Error(`unsupported compression method ${method} for ${name}`);
        }
        offset += 46 + nameLen + extraLen + cmtLen;
    }
    throw new Error(`entry ${entry} not found in ${zipPath} (has: ${names.join(', ')})`);
}
