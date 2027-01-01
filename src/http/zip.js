import { open } from 'node:fs/promises';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { crc32 } from 'node:zlib';
import { AppError, notFound } from '../shared/errors.js';

const ZIP32_MAX = 0xffffffff;
const LOCAL_HEADER = 30;
const DIRECTORY_HEADER = 46;
const DESCRIPTOR = 16;
const END_HEADER = 22;
const VERSION = 20;
const DATA_DESCRIPTOR_FLAG = 1 << 3;
const DOS_DATE = 33; // 1980-01-01

function localHeader(name) {
  const header = Buffer.alloc(LOCAL_HEADER);
  header.writeUInt32LE(0x04034b50);
  header.writeUInt16LE(VERSION, 4);
  header.writeUInt16LE(DATA_DESCRIPTOR_FLAG, 6);
  header.writeUInt16LE(DOS_DATE, 12);
  header.writeUInt16LE(name.length, 26);
  return header;
}

function descriptor(size, crc) {
  const buffer = Buffer.alloc(DESCRIPTOR);
  buffer.writeUInt32LE(0x08074b50);
  buffer.writeUInt32LE(crc, 4);
  buffer.writeUInt32LE(size, 8);
  buffer.writeUInt32LE(size, 12);
  return buffer;
}

function directoryHeader(entry) {
  const { name, size, crc, offset } = entry;
  const header = Buffer.alloc(DIRECTORY_HEADER);
  header.writeUInt32LE(0x02014b50);
  header.writeUInt16LE(VERSION, 4);
  header.writeUInt16LE(VERSION, 6);
  header.writeUInt16LE(DATA_DESCRIPTOR_FLAG, 8);
  header.writeUInt16LE(DOS_DATE, 14);
  header.writeUInt32LE(crc, 16);
  header.writeUInt32LE(size, 20);
  header.writeUInt32LE(size, 24);
  header.writeUInt16LE(name.length, 28);
  header.writeUInt32LE(offset, 42);
  return header;
}

function endHeader(count, directorySize, offset) {
  const buffer = Buffer.alloc(END_HEADER);
  buffer.writeUInt32LE(0x06054b50);
  buffer.writeUInt16LE(count, 8);
  buffer.writeUInt16LE(count, 10);
  buffer.writeUInt32LE(directorySize, 12);
  buffer.writeUInt32LE(offset, 16);
  return buffer;
}

async function* archive(entries) {
  const directory = [];
  let offset = 0;
  for (const { handle, name, size } of entries) {
    yield localHeader(name);
    yield name;
    let crc = 0;
    for await (const chunk of handle.createReadStream({ autoClose: false })) {
      crc = crc32(chunk, crc);
      yield chunk;
    }
    yield descriptor(size, crc);
    directory.push({ name, size, crc, offset });
    offset += LOCAL_HEADER + name.length + size + DESCRIPTOR;
  }
  let directorySize = 0;
  for (const entry of directory) {
    yield directoryHeader(entry);
    yield entry.name;
    directorySize += DIRECTORY_HEADER + entry.name.length;
  }
  yield endHeader(entries.length, directorySize, offset);
}

export async function sendZip(res, filename, files) {
  const handles = [];
  try {
    const entries = [];
    for (const { path, name } of files) {
      const handle = await open(path, 'r');
      handles.push(handle);
      entries.push({ handle, name: Buffer.from(name, 'ascii'), size: (await handle.stat()).size });
    }
    const total = entries.reduce((sum, { name, size }) => sum + LOCAL_HEADER + 2 * name.length + size + DESCRIPTOR + DIRECTORY_HEADER, END_HEADER);
    if (total > ZIP32_MAX) throw new AppError(413, 'ZIP_TOO_LARGE', '所选原图超过 ZIP 大小上限，请分批下载');
    res.writeHead(200, {
      'Content-Type': 'application/zip',
      'Content-Disposition': `attachment; filename="${filename}"`,
      'Cache-Control': 'no-store',
      'Content-Length': total
    });
    await pipeline(Readable.from(archive(entries)), res);
  } catch (error) {
    if (error.code === 'ENOENT') throw notFound('所选原图文件已移除');
    throw error;
  } finally {
    await Promise.all(handles.map((handle) => handle.close()));
  }
}
