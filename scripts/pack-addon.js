#!/usr/bin/env node
// Packs blender/rehearsal_takes into dist/rehearsal_takes.zip.
// The zip holds one top folder, rehearsal_takes/, so the same file installs as
// a legacy add-on (Blender 4.0 and 4.1) and as an extension (4.2 and later).
// No dependencies: the zip is written by hand, deflate comes from Node's zlib.

import { readdirSync, readFileSync, writeFileSync, mkdirSync, statSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { deflateRawSync } from "node:zlib";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const SKIP = /(^|\/)(__pycache__|\.[^/]+)(\/|$)|\.pyc$/;

const CRC_TABLE = new Uint32Array(256).map((_, n) => {
  let c = n;
  for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
  return c >>> 0;
});

function crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

function listFiles(dir, prefix = "") {
  const out = [];
  for (const name of readdirSync(dir).sort()) {
    const rel = prefix ? prefix + "/" + name : name;
    if (SKIP.test(rel)) continue;
    const full = join(dir, name);
    if (statSync(full).isDirectory()) out.push(...listFiles(full, rel));
    else out.push(rel);
  }
  return out;
}

// entries: [{name, data: Buffer}] -> Buffer holding a zip archive.
export function zip(entries) {
  // A fixed date (2026-01-01 00:00) keeps the archive identical between runs.
  const DOS_TIME = 0;
  const DOS_DATE = ((2026 - 1980) << 9) | (1 << 5) | 1;
  const local = [];
  const central = [];
  let offset = 0;
  for (const { name, data } of entries) {
    const nameBuf = Buffer.from(name, "utf8");
    const packed = deflateRawSync(data, { level: 9 });
    const stored = packed.length >= data.length;
    const body = stored ? data : packed;
    const head = Buffer.alloc(30);
    head.writeUInt32LE(0x04034b50, 0);
    head.writeUInt16LE(20, 4); // version needed
    head.writeUInt16LE(0x0800, 6); // names are UTF-8
    head.writeUInt16LE(stored ? 0 : 8, 8);
    head.writeUInt16LE(DOS_TIME, 10);
    head.writeUInt16LE(DOS_DATE, 12);
    head.writeUInt32LE(crc32(data), 14);
    head.writeUInt32LE(body.length, 18);
    head.writeUInt32LE(data.length, 22);
    head.writeUInt16LE(nameBuf.length, 26);
    head.writeUInt16LE(0, 28);
    local.push(head, nameBuf, body);

    const cen = Buffer.alloc(46);
    cen.writeUInt32LE(0x02014b50, 0);
    cen.writeUInt16LE(0x0314, 4); // made by: unix, 2.0
    head.copy(cen, 6, 4, 30); // version needed .. extra length
    cen.writeUInt32LE((0o100644 << 16) >>> 0, 38); // regular file, rw-r--r--
    cen.writeUInt32LE(offset, 42);
    central.push(cen, nameBuf);
    offset += 30 + nameBuf.length + body.length;
  }
  const centralBuf = Buffer.concat(central);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(entries.length, 8);
  end.writeUInt16LE(entries.length, 10);
  end.writeUInt32LE(centralBuf.length, 12);
  end.writeUInt32LE(offset, 16);
  return Buffer.concat([...local, centralBuf, end]);
}

export function packAddon({ src = join(ROOT, "blender", "rehearsal_takes"), out = join(ROOT, "dist", "rehearsal_takes.zip") } = {}) {
  const files = listFiles(src);
  for (const need of ["__init__.py", "blender_manifest.toml"]) {
    if (!files.includes(need)) throw new Error(`${need} is missing from ${src}. The add-on would not install.`);
  }
  const entries = files.map((rel) => ({ name: "rehearsal_takes/" + rel, data: readFileSync(join(src, rel)) }));
  const buf = zip(entries);
  mkdirSync(dirname(out), { recursive: true });
  writeFileSync(out, buf);
  return { out, files, bytes: buf.length };
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  try {
    const { out, files, bytes } = packAddon();
    console.log(`Wrote ${out} (${files.length} files, ${bytes} bytes)`);
    console.log("Install in Blender: Preferences > Add-ons > Install from disk, then enable Rehearsal Takes.");
  } catch (err) {
    console.error(err.message);
    process.exit(1);
  }
}
