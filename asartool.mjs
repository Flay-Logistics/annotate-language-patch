// Dependency-free ASAR reader/writer (Chromium Pickle format).
// Layout: [0]=4 [4]=headerPickleTotal [8]=headerPayloadSize [12]=jsonLen [16]=json...
// data section starts at 8 + headerPickleTotal
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';

const align4 = n => (n + 3) & ~3;
const BLOCK = 4 * 1024 * 1024;

export function integrityOf(buf) {
  const blocks = [];
  for (let i = 0; i < buf.length; i += BLOCK) {
    blocks.push(crypto.createHash('sha256').update(buf.subarray(i, i + BLOCK)).digest('hex'));
  }
  if (blocks.length === 0) blocks.push(crypto.createHash('sha256').update(Buffer.alloc(0)).digest('hex'));
  return {
    algorithm: 'SHA256',
    hash: crypto.createHash('sha256').update(buf).digest('hex'),
    blockSize: BLOCK,
    blocks,
  };
}

export function readArchive(file) {
  const fd = fs.openSync(file, 'r');
  const head = Buffer.alloc(16);
  fs.readSync(fd, head, 0, 16, 0);
  if (head.readUInt32LE(0) !== 4) throw new Error('not an asar');
  const headerPickleTotal = head.readUInt32LE(4);
  const jsonLen = head.readUInt32LE(12);
  if (headerPickleTotal !== 8 + align4(jsonLen)) throw new Error('header size mismatch');
  const json = Buffer.alloc(jsonLen);
  fs.readSync(fd, json, 0, jsonLen, 16);
  fs.closeSync(fd);
  return { header: JSON.parse(json.toString('utf8')), jsonLen, dataStart: 8 + headerPickleTotal, file };
}

export function walk(node, prefix, out) {
  for (const [name, e] of Object.entries(node.files)) {
    const p = prefix ? prefix + '/' + name : name;
    if (e.files) walk(e, p, out);
    else out.push({ path: p, entry: e });
  }
  return out;
}

export function extract(archiveFile, destDir, filter) {
  const a = readArchive(archiveFile);
  const src = fs.openSync(archiveFile, 'r');
  let n = 0;
  for (const f of walk(a.header, '', [])) {
    if (f.entry.unpacked) continue;
    if (filter && !filter(f.path)) continue;
    const dest = path.join(destDir, f.path);
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    const size = Number(f.entry.size);
    const buf = Buffer.alloc(size);
    if (size) fs.readSync(src, buf, 0, size, a.dataStart + Number(f.entry.offset));
    fs.writeFileSync(dest, buf);
    n++;
  }
  fs.closeSync(src);
  return n;
}

// Rebuild from the ORIGINAL header; take bytes from `overrides` map (path -> Buffer)
// and recompute size/offset/integrity for those. Everything else copied verbatim.
export function rebuild(origArchive, overrides, outFile) {
  const a = readArchive(origArchive);
  const header = JSON.parse(JSON.stringify(a.header));
  const files = walk(header, '', [])
    .filter(f => !f.entry.unpacked)
    // keep the ORIGINAL data-section ordering so an unmodified rebuild is byte-identical
    .sort((x, y) => Number(x.entry.offset) - Number(y.entry.offset));
  const origFd = fs.openSync(origArchive, 'r');
  const chunks = [];
  let offset = 0;
  for (const f of files) {
    let buf = overrides.get(f.path);
    if (buf) {
      f.entry.size = buf.length;
      if (f.entry.integrity) f.entry.integrity = integrityOf(buf);
    } else {
      buf = Buffer.alloc(Number(f.entry.size));
      if (buf.length) fs.readSync(origFd, buf, 0, buf.length, a.dataStart + Number(f.entry.offset));
    }
    f.entry.offset = String(offset);
    chunks.push(buf);
    offset += buf.length;
  }
  fs.closeSync(origFd);
  const json = Buffer.from(JSON.stringify(header), 'utf8');
  const pad = align4(json.length) - json.length;
  const pre = Buffer.alloc(16 + json.length + pad);
  pre.writeUInt32LE(4, 0);
  pre.writeUInt32LE(8 + align4(json.length), 4);
  pre.writeUInt32LE(4 + align4(json.length), 8);
  pre.writeUInt32LE(json.length, 12);
  json.copy(pre, 16);
  const out = fs.openSync(outFile, 'w');
  fs.writeSync(out, pre);
  for (const c of chunks) fs.writeSync(out, c);
  fs.closeSync(out);
}
