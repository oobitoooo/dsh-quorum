// dsh-quorum / project.js —— 会话项目识别
//
// 一场评审属于哪个项目，决定三件事：日志怎么按项目归、报告元数据写什么、
// 席位的判断要不要贴着这个项目的实际约束（接手项目与绿地项目的结论完全不同）。
//
// 纯文件探测，不起 git 子进程：插件跑在宿主进程里，别为了一行分支名去 fork。

import fs from 'node:fs';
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
