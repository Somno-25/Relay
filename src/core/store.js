'use strict';
/**
 * 配置与历史记录的持久化。
 * 一律原子写：先写 .tmp，再 rename，避免断电留下半截 JSON。
 */
const fs = require('fs');
const path = require('path');

// 落点、分支这些都在节点上，全局配置只剩一个校验开关
const DEFAULTS = {
  verify: true,           // 拷完逐文件校验 SHA-256
};

function createStore(dataDir, opts = {}) {
  fs.mkdirSync(dataDir, { recursive: true });

  const log = typeof opts.log === 'function' ? opts.log : () => {};
  // 读坏的文件不会被悄悄丢掉，而是改名留档，并把这件事报给外面
  const corrupted = [];

  const configFile = path.join(dataDir, 'config.json');
  const historyFile = path.join(dataDir, 'history.json');
  const flowFile = path.join(dataDir, 'flow.json');

  // 起点就是一个普通文件夹节点：不预设它是卡，用户选卡根目录还是别的目录都行
  const DEFAULT_FLOW = {
    version: 4,
    nodes: [{
      id: 'n1',
      type: 'folder',
      name: '素材',
      path: '',
      parentId: null,
      x: 80,
      y: 220,
      action: 'copy',
      landing: { mode: 'date', template: '' },
      filter: { mode: 'all', ext: '' },
    }],
  };

  /**
   * 读 JSON。文件不存在 = 第一次运行，安静地用默认值；
   * 文件存在但解析不了 = 出事了，把原文改名留档再回默认，绝不能默默覆盖掉。
   */
  function readJson(file, fallback) {
    let text;
    try {
      text = fs.readFileSync(file, 'utf8');
    } catch {
      return fallback;
    }
    try {
      return JSON.parse(text);
    } catch (err) {
      const stamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
      const keep = `${file}.corrupt-${stamp}`;
      try {
        fs.renameSync(file, keep);
        corrupted.push({ file: path.basename(file), backup: path.basename(keep), reason: err.message });
        log(`${path.basename(file)} 读不出来（${err.message}），已另存为 ${path.basename(keep)}`);
      } catch (renameErr) {
        log(`${path.basename(file)} 读不出来，且备份失败：${renameErr.message}`);
      }
      return fallback;
    }
  }

  function writeJson(file, value) {
    const tmp = file + '.tmp';
    fs.writeFileSync(tmp, JSON.stringify(value, null, 2), 'utf8');
    fs.renameSync(tmp, file);
  }

  return {
    getConfig() {
      const saved = readJson(configFile, {});
      // 只认自己知道的键：线性流程时代的 rootDir / photoSub 留在旧文件里也没人读了
      const out = { ...DEFAULTS };
      for (const k of Object.keys(DEFAULTS)) {
        if (saved && saved[k] !== undefined) out[k] = saved[k];
      }
      return out;
    },
    saveConfig(patch) {
      const next = Object.assign({}, this.getConfig(), patch || {});
      writeJson(configFile, next);
      return next;
    },
    getHistory() {
      const list = readJson(historyFile, []);
      return Array.isArray(list) ? list : [];
    },
    addHistory(entry) {
      const list = this.getHistory();
      list.unshift(entry);
      // 一天两三次的量，500 条大约是一年的记录
      writeJson(historyFile, list.slice(0, 500));
      return entry;
    },

    getFlow() {
      const flow = readJson(flowFile, null);
      // 只有「文件不存在或写坏了」才回到起点那一张卡。
      // nodes 是空数组 = 用户自己删光的，不能一重启又给人冒出来一个
      if (!flow || !Array.isArray(flow.nodes)) return JSON.parse(JSON.stringify(DEFAULT_FLOW));
      return flow;
    },
    saveFlow(flow) {
      writeJson(flowFile, flow);
      return flow;
    },

    dataDir,
    corrupted,
  };
}

module.exports = { createStore, DEFAULTS };
