// dsh-quorum / logstore.js —— 事件日志（JSONL，可按项目/run 过滤）
//
// 为什么单独落一份日志，而不是只丢给 ctx.logger：
//   宿主的日志是给人翻文件的，面板要的是「结构化、可过滤、能按项目分组」的记录。
//   评审出问题的第一现场往往是 agent/failed 或 critic/fallback，这些事件必须能回查。
//
// 写入策略：append 一行一条，不同步压缩；文件过 1.5MB 时保留后 60% 重写。
// 读取策略：只读尾部 512KB，面板每 3 秒拉一次也不会把磁盘读穿。

import fs from 'node:fs';
import path from 'node:path';
import { quorumDir } from './history.js';

export const LOG_LIMIT = 4000;
const ROTATE_BYTES = 1_500_000;
const TAIL_BYTES = 512 * 1024;

let writes = 0;

export function logDir() {
  return path.join(quorumDir(), 'logs');
}

export function logFile() {
  return path.join(logDir(), 'events.jsonl');
}

/** 事件类型 → 级别。失败的、泄漏的、被丢弃的都算 error，降级与告警算 warn。 */
export function levelFor(type) {
  const t = String(type ?? '');
  if (/failed|error|leak|dropped/.test(t)) return 'error';
  if (/fallback|budget|rejected|warn|no-progress/.test(t)) return 'warn';
  return 'info';
}

/** 截断任意 payload：日志是给人看的索引，不是全文存档。 */
function slim(value, depth = 0) {
  if (value == null || typeof value === 'number' || typeof value === 'boolean') return value;
  if (typeof value === 'string') return value.length > 240 ? `${value.slice(0, 240)}…` : value;
  if (depth >= 3) return '[deep]';
  if (Array.isArray(value)) return value.slice(0, 12).map((v) => slim(v, depth + 1));
  if (typeof value === 'object') {
    const out = {};
    for (const [k, v] of Object.entries(value)) out[k] = slim(v, depth + 1);
    return out;
  }
  return String(value);
}

function maybeRotate() {
  if (++writes % 200 !== 0) return;
  try {
    const file = logFile();
    if (fs.statSync(file).size < ROTATE_BYTES) return;
    const lines = fs.readFileSync(file, 'utf8').split('\n').filter(Boolean);
    fs.writeFileSync(file, `${lines.slice(-Math.floor(LOG_LIMIT * 0.6)).join('\n')}\n`, 'utf8');
  } catch {
    /* 轮转失败不影响继续追加 */
  }
}

/**
 * 追加一条事件。任何异常都吞掉——日志写不进去，也不能让评审失败。
 *
 * @param {{project?: object, runId?: string, type: string, payload?: object, at?: string}} input
 */
export function appendEvent({ project, runId, type, payload = {}, at } = {}) {
  if (!type) return null;
  const entry = {
    at: at ?? new Date().toISOString(),
    project: project?.name ?? null,
    projectRoot: project?.root ?? null,
    runId: runId ?? null,
    type,
    level: levelFor(type),
    payload: slim(payload),
  };
  try {
    fs.mkdirSync(logDir(), { recursive: true });
    fs.appendFileSync(logFile(), `${JSON.stringify(entry)}\n`, 'utf8');
    maybeRotate();
  } catch {
    return null;
  }
  return entry;
}

/** 只读文件尾部，避免面板轮询把整个日志读进内存。 */
function readTail() {
  const file = logFile();
  const { size } = fs.statSync(file);
  const from = Math.max(0, size - TAIL_BYTES);
  if (from === 0) return fs.readFileSync(file, 'utf8');
  const fd = fs.openSync(file, 'r');
  try {
    const buf = Buffer.alloc(size - from);
    fs.readSync(fd, buf, 0, buf.length, from);
    const text = buf.toString('utf8');
    // 第一行大概率被截断，丢掉
    const nl = text.indexOf('\n');
    return nl >= 0 ? text.slice(nl + 1) : '';
  } finally {
    fs.closeSync(fd);
  }
}

/**
 * 倒序取最近的事件。
 *
 * @param {{project?: string, runId?: string, type?: string, level?: string, limit?: number}} [filter]
 */
export function readEvents({ project, runId, type, level, limit = 300 } = {}) {
  const max = Math.max(1, Math.min(LOG_LIMIT, Number(limit) || 300));
  try {
    if (!fs.existsSync(logFile())) return [];
    const text = readTail();
    const lines = text.split('\n');
    const out = [];
    for (let i = lines.length - 1; i >= 0 && out.length < max; i--) {
      const line = lines[i];
      if (!line) continue;
      let entry;
      try {
        entry = JSON.parse(line);
      } catch {
        continue;
      }
      if (project && entry.project !== project) continue;
      if (runId && entry.runId !== runId) continue;
      if (type && entry.type !== type) continue;
      if (level && entry.level !== level) continue;
      out.push(entry);
    }
    return out.reverse();
  } catch {
    return [];
  }
}

/** 面板顶部用：有哪些项目出现过、各多少条（只看尾部窗口，够用）。 */
export function listProjects() {
  const seen = new Map();
  for (const entry of readEvents({ limit: LOG_LIMIT })) {
    const key = entry.project ?? '未识别';
    const row = seen.get(key) ?? { project: key, count: 0, lastAt: entry.at };
    row.count += 1;
    seen.set(key, row);
  }
  return [...seen.values()].sort((a, b) => b.count - a.count);
}

/** 测试用：清空日志文件。 */
export function clearLog() {
  try {
    fs.writeFileSync(logFile(), '', 'utf8');
    return true;
  } catch {
    return false;
  }
}
