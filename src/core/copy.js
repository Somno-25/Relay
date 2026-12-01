'use strict';
/**
 * 拷贝 + 校验。
 *
 * 三个刻意的选择：
 * 1. 先写 .part，校验通过才改成正式名 —— 中断留下的半截文件不会被误认为完整。
 * 2. 边读边写边算源哈希（一次读盘），再读一遍目标算哈希比对。
 *    总 I/O = 源读 1 + 目标写 1 + 目标读 1，比"先拷再从头校验"少一次源读。
 * 3. 保留源文件的时间戳（COPY:DAT 的语义），后续按时间排序才不会乱。
 */
const fs = require('fs');
const fsp = fs.promises;
const path = require('path');
const crypto = require('crypto');
const { pipeline } = require('stream/promises');

function hashFile(file) {
  return new Promise((resolve, reject) => {
    const h = crypto.createHash('sha256');
    const rs = fs.createReadStream(file, { highWaterMark: 4 * 1024 * 1024 });
    rs.on('data', (c) => h.update(c));
    rs.on('error', reject);
    rs.on('end', () => resolve(h.digest('hex')));
  });
}

/**
 * @param {object} opts
 * @param {string} opts.src
 * @param {string} opts.dst
 * @param {boolean} opts.verify
 * @param {(n:number)=>void} [opts.onBytes]
 */
async function copyOne({ src, dst, verify, onBytes, mtime }) {
  await fsp.mkdir(path.dirname(dst), { recursive: true });

  const part = `${dst}.part`;
  const srcHash = verify ? crypto.createHash('sha256') : null;
  const rs = fs.createReadStream(src, { highWaterMark: 4 * 1024 * 1024 });
  const ws = fs.createWriteStream(part);

  rs.on('data', (chunk) => {
    if (srcHash) srcHash.update(chunk);
    if (onBytes) onBytes(chunk.length);
  });

  try {
    await pipeline(rs, ws);

    if (verify) {
      const expected = srcHash.digest('hex');
      const actual = await hashFile(part);
      if (expected !== actual) {
        throw new Error('校验失败：写入内容与源文件不一致');
      }
    }

    await fsp.rename(part, dst);
  } catch (err) {
    // 任意阶段中断（拔卡、磁盘满、校验失败）都清掉半截 .part，不留垃圾文件
    await fsp.unlink(part).catch(() => {});
    throw err;
  }

  // 修改时间沿用源文件的。原来这里写的是 new Date()，和文件头的注释说的正相反：
  // 拷完的 NEF 在资源管理器里全变成「今天」，按修改时间排序就乱了
  const when = mtime instanceof Date && !isNaN(mtime) ? mtime : new Date();
  await fsp.utimes(dst, new Date(), when).catch(() => {});
  return dst;
}

module.exports = { copyOne, hashFile };
