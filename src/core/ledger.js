'use strict';
/**
 * 上传台账。
 *
 * 为什么需要它：
 *
 * 1. pending 统计要是每次都连服务器，界面每刷新一次就打一轮网络请求，慢且脆。
 *    本地记一笔「这个文件传过、assetId 是什么」，统计就是内存查表，毫秒级。
 *
 * 2. SHA1 要把整个文件读一遍。50MB 的 NEF、1GB 的视频，几百个一遍下来是分钟级。
 *    算出过一次就记住（以 server + path + size + mtime 为签名），下次直接复用。
 *
 * 3. 服务端始终是最终事实。台账只用来「少问一次」，不用于「替服务端下结论」——
 *    真正上传前仍会走 bulk-upload-check。
 *
 * 签名里带 server、size 和 mtime：换 Immich 服务器或改写过文件都会自动失效重算。
 * 没有这个维度的话，从测试服务器切到正式服务器，所有照片都会被台账判成「已传」而漏传。
 */
const fs = require('fs');
const path = require('path');

const MAX_ENTRIES = 200000;

function createLedger(file) {
  let data = { version: 1, files: {} };
  let dirty = false;
  let timer = null;

  try {
    const raw = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (raw && raw.files && typeof raw.files === 'object') data = raw;
  } catch {
    /* 没有就是空的，正常 */
  }

  function normServer(server) {
    return String(server || '').trim().replace(/[\\/]+$/, '').toLowerCase();
  }

  function keyOf(p, server) {
    const abs = path.resolve(p).toLowerCase();
    const srv = normServer(server);
    // 带 server 维度；旧版本（v1）的键没有这个前缀，查不到就自然失效，FIFO 会慢慢清掉
    return srv ? srv + '|' + abs : abs;
  }

  function flush() {
    if (!dirty) return;
    dirty = false;
    try {
      const tmp = `${file}.tmp`;
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(tmp, JSON.stringify(data), 'utf8');
      fs.renameSync(tmp, file);
    } catch {
      /* 台账写失败不该让流转失败，下次再写 */
    }
  }

  function mark() {
    dirty = true;
    if (timer) return;
    timer = setTimeout(() => {
      timer = null;
      flush();
    }, 1200);
    if (timer.unref) timer.unref();
  }

  return {
    /** 命中且签名一致才返回，否则 null */
    get(p, size, mtimeMs, server) {
      const e = data.files[keyOf(p, server)];
      if (!e) return null;
      if (e.size !== size) return null;
      if (Math.abs((e.mtimeMs || 0) - (mtimeMs || 0)) > 1) return null;
      return e;
    },

    /** 记 checksum（可能还没上传成功，此时 assetId 为空） */
    setChecksum(p, size, mtimeMs, sha1, server) {
      const k = keyOf(p, server);
      const prev = data.files[k] || {};
      data.files[k] = { size, mtimeMs, sha1, assetId: prev.assetId || '' };
      mark();
      return data.files[k];
    },

    setUploaded(p, size, mtimeMs, sha1, assetId, server) {
      const k = keyOf(p, server);
      data.files[k] = { size, mtimeMs, sha1, assetId: assetId || '' };
      mark();
    },

    /** 服务端说「已经有了」，也记一笔，省掉下次上传 */
    markUploaded(p, size, mtimeMs, sha1, assetId) {
      this.setUploaded(p, size, mtimeMs, sha1, assetId);
    },

    isUploaded(p, size, mtimeMs, server) {
      const e = this.get(p, size, mtimeMs, server);
      return !!(e && e.assetId);
    },

    /**
     * 清掉已经不在磁盘上的条目。
     * 不做的话，几年下来会攒出一堆指向已删除文件的记录。
     */
    prune(existingPaths) {
      let removed = 0;
      for (const k of Object.keys(data.files)) {
        if (!existingPaths.has(k)) {
          delete data.files[k];
          removed += 1;
        }
      }
      if (removed) mark();
      return removed;
    },

    trim() {
      const keys = Object.keys(data.files);
      if (keys.length <= MAX_ENTRIES) return 0;
      // 台账没有时间戳成本低，FIFO 丢最老的键即可（对象键顺序即插入顺序）
      const drop = keys.length - MAX_ENTRIES;
      for (let i = 0; i < drop; i += 1) delete data.files[keys[i]];
      mark();
      return drop;
    },

    stats() {
      const all = Object.values(data.files);
      return {
        total: all.length,
        uploaded: all.filter((e) => e.assetId).length,
      };
    },

    flush,
    keyOf,
  };
}

module.exports = { createLedger };
