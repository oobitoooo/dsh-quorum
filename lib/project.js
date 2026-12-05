// dsh-quorum / project.js —— 会话项目识别
//
// 一场评审属于哪个项目，决定三件事：日志怎么按项目归、报告元数据写什么、
// 席位的判断要不要贴着这个项目的实际约束（接手项目与绿地项目的结论完全不同）。
//
// 纯文件探测，不起 git 子进程：插件跑在宿主进程里，别为了一行分支名去 fork。

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const MARKERS = ['.git', 'package.json', 'pyproject.toml', 'Cargo.toml', 'go.mod', 'pom.xml', 'composer.json', '.dsh-project'];
const MAX_ASCEND = 8;
const cache = new Map();

function readPackageName(file) {
  try {
    const pkg = JSON.parse(fs.readFileSync(file, 'utf8'));
    return typeof pkg?.name === 'string' ? pkg.name.trim() : '';
  } catch {
    return '';
  }
}

/** 直接读 .git/HEAD，不依赖 git 可执行文件；detached 时给短 sha。 */
function readGitBranch(root) {
  try {
    const head = fs.readFileSync(path.join(root, '.git', 'HEAD'), 'utf8').trim();
    const m = head.match(/^ref:\s*refs\/heads\/(.+)$/);
    if (m) return m[1];
    return /^[0-9a-f]{7,40}$/i.test(head) ? head.slice(0, 7) : '';
  } catch {
    return '';
  }
}

function findRoot(start) {
  let dir = start;
  for (let i = 0; i < MAX_ASCEND; i++) {
    try {
      if (MARKERS.some((m) => fs.existsSync(path.join(dir, m)))) return dir;
    } catch {
      /* 权限不足就当没找到，继续往上 */
    }
    const parent = path.dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  return start;
}

/**
 * 识别当前会话的项目。
 *
 * 优先级：显式传入 > 宿主给的 cwd > DSH_WORKSPACE > 进程 cwd。
 * 任何一步失败都退化成「不知道」，绝不因为探测不到项目就让评审跑不起来。
 *
 * @param {{explicit?: string, cwd?: string}} [input]
 * @returns {{name: string, root: string, branch: string, cwd: string, source: string}}
 */
export function detectProject({ explicit, cwd } = {}) {
  const raw = (typeof explicit === 'string' && explicit.trim()) || cwd || process.env.DSH_WORKSPACE || process.cwd();
  let start;
  try {
    start = path.resolve(String(raw));
  } catch {
    start = process.cwd();
  }
  if (cache.has(start)) return cache.get(start);

  const root = findRoot(start);
  const info = {
    name: readPackageName(path.join(root, 'package.json')) || path.basename(root) || 'unknown',
    root,
    branch: readGitBranch(root),
    cwd: start,
    source: typeof explicit === 'string' && explicit.trim() ? 'explicit' : cwd ? 'session-cwd' : process.env.DSH_WORKSPACE ? 'dsh-env' : 'process-cwd',
  };
  cache.set(start, info);
  return info;
}

/** 报告与日志里的一行标签：`项目名@分支`。 */
export function projectLabel(project) {
  if (!project) return '未识别';
  return project.branch ? `${project.name}@${project.branch}` : project.name;
}

/** 测试用：清掉缓存（探测结果按目录缓存，避免每个事件重复走文件系统）。 */
export function resetProjectCache() {
  cache.clear();
}

function dshHome() {
  const fromEnv = (process.env.DSH_HOME ?? '').trim();
  return fromEnv || path.join(os.homedir(), '.dsh');
}

/**
 * DSH 把工作区压成目录名：`C:\Users\temp\x` → `--C-Users-temp-x--`。
 * `:`、`\` 和路径里本来就有的 `-` 全变成 `-`，所以不能直接替换还原
 * （`deepseek-harness` 和 `deepseek\harness` 会撞车）。
 * 做法是按「路径真的存在」回溯切分：先试短段，不行就把 `-` 并进字面量再试。
 */
function decodeSlug(slug, depth = 0) {
  if (depth > 12) return '';
  const body = String(slug ?? '').replace(/^-+|-+$/g, '');
  // DSH 把连续的非字母数字压成一个 '-'：`C:\Users` → `C-Users`。
  // 手工拼出来的 slug 可能保留 `C--Users`，两种都认。
  const m = body.match(/^([A-Za-z])-+(.*)$/);
  if (!m) return '';
  return walkPath(`${m[1]}:\\`, m[2], 0) ?? '';
}

function walkPath(base, rest, depth) {
  if (depth > 12) return null;
  if (!rest) return base;
  // 整段可能就是最后一层的真名（名字里带 '-'，如 default-workspace）
  try {
    const whole = path.join(base, rest);
    if (fs.existsSync(whole)) return whole;
  } catch {
    /* 非法字符，继续按 '-' 切 */
  }
  const dash = rest.indexOf('-');
  if (dash < 0) return null;
  for (let i = dash; i < rest.length; i++) {
    if (rest[i] !== '-') continue;
    const piece = rest.slice(0, i);
    if (!piece) continue;
    const candidate = path.join(base, piece);
    let exists = false;
    try {
      exists = fs.existsSync(candidate);
    } catch {
      exists = false;
    }
    if (!exists) continue;
    const hit = walkPath(candidate, rest.slice(i + 1), depth + 1);
    if (hit) return hit;
  }
  return null;
}

/**
 * 从 DSH 的会话目录反查工作区。
 * 宿主进程的 cwd 是 profile 目录，ctx 上也没暴露工作区，唯一线索是
 * `$DSH_HOME/sessions/<slug>/<sessionId>/` 的目录名。
 *
 * 插件跑在宿主主进程里，不一定拿得到 DSH_SESSION_ID（那是给 shell 子进程的），
 * 所以支持显式传 id；都没有时退到「最近被写过的会话」——调用发生在当前会话里，
 * 它的会话文件通常就是最新的。
 */
export function workspaceFromSession(sessionId) {
  const root = path.join(dshHome(), 'sessions');
  let entries = [];
  try {
    entries = fs.readdirSync(root);
  } catch {
    return '';
  }
  const id = String(sessionId ?? process.env.DSH_SESSION_ID ?? '').trim();
  if (id) {
    for (const name of entries) {
      try {
        if (!fs.existsSync(path.join(root, name, id))) continue;
      } catch {
        continue;
      }
      const decoded = decodeSlug(name);
      if (decoded) return decoded;
    }
  }
  return decodeSlug(latestSessionSlug(root, entries));
}

function latestSessionSlug(root, entries) {
  let best = null;
  for (const name of entries) {
    const dir = path.join(root, name);
    let subs = [];
    try {
      subs = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const sub of subs) {
      if (!sub.isDirectory()) continue;
      for (const file of ['session.v4.jsonl.zstd', 'session.jsonl']) {
        try {
          const m = fs.statSync(path.join(dir, sub.name, file)).mtimeMs;
          if (!best || m > best.m) best = { m, name };
        } catch {
          /* 没有这个文件就试下一个 */
        }
      }
    }
  }
  return best ? best.name : '';
}
