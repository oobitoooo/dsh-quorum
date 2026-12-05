// dsh-quorum / test/logs.test.mjs —— 项目识别 + 事件日志 + 面板日志接口
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { detectProject, projectLabel, resetProjectCache, workspaceFromSession } from '../lib/project.js';
import { appendEvent, readEvents, clearLog, logFile, listProjects, levelFor } from '../lib/logstore.js';
import { runQuorum } from '../lib/orchestrator.js';
import { createMockProvider } from '../lib/llm/mock.js';
import { resolveConfig } from '../lib/config.js';
import { startPanel } from '../lib/panel.js';

const home = path.join(os.tmpdir(), `quorum-logs-${Date.now()}`);
process.env.DSH_HOME = home;

let passed = 0;
const failures = [];
async function test(name, fn) {
  try {
    await fn();
    passed += 1;
    console.log(`  ok   ${name}`);
  } catch (error) {
    failures.push({ name, error });
    console.log(`  FAIL ${name}\n       ${String(error?.message ?? error).split('\n')[0]}`);
  }
}

const proj = path.join(home, 'proj-a');
fs.mkdirSync(path.join(proj, '.git'), { recursive: true });
fs.mkdirSync(path.join(proj, 'src', 'deep'), { recursive: true });
fs.writeFileSync(path.join(proj, 'package.json'), JSON.stringify({ name: 'alpha-core' }), 'utf8');
fs.writeFileSync(path.join(proj, '.git', 'HEAD'), 'ref: refs/heads/feat/logs\n', 'utf8');

const projectA = { name: 'alpha-core', root: proj, branch: 'feat/logs', cwd: proj, source: 'session-cwd' };

function rawGet(port, p, headers = {}) {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port, path: p, method: 'GET', headers }, (res) => {
      let body = '';
      res.on('data', (c) => (body += c));
      res.on('end', () => resolve({ status: res.statusCode, body }));
    });
    req.on('error', reject);
    req.end();
  });
}

console.log('\n[L] 项目识别与日志');

await test('从子目录向上找到项目根、package.json 名与 git 分支', () => {
  resetProjectCache();
  const info = detectProject({ cwd: path.join(proj, 'src', 'deep') });
  assert.equal(info.name, 'alpha-core');
  assert.equal(info.root, proj);
  assert.equal(info.branch, 'feat/logs');
  assert.equal(projectLabel(info), 'alpha-core@feat/logs');
});

await test('显式路径优先于会话目录', () => {
  const other = path.join(home, 'proj-b');
  fs.mkdirSync(other, { recursive: true });
  resetProjectCache();
  const info = detectProject({ explicit: other, cwd: proj });
  assert.equal(info.name, 'proj-b');
  assert.equal(info.source, 'explicit');
});

await test('目录不存在也不抛错', () => {
  resetProjectCache();
  const info = detectProject({ explicit: path.join(home, 'nope', 'deeper') });
  assert.equal(typeof info.name, 'string');
  assert.ok(info.name.length > 0);
});

await test('事件级别的判定', () => {
  assert.equal(levelFor('agent/failed'), 'error');
  assert.equal(levelFor('chairman/egress-dropped'), 'error');
  assert.equal(levelFor('critic/fallback'), 'warn');
  assert.equal(levelFor('round/end'), 'info');
});

await test('追加后能读回，且按 project / type / level 过滤', () => {
  clearLog();
  appendEvent({ project: projectA, runId: 'r1', type: 'run/start', payload: { requirement: '甲' } });
  appendEvent({ project: projectA, runId: 'r1', type: 'agent/failed', payload: { id: 'red_team', error: 'boom' } });
  appendEvent({ project: { name: 'beta', root: '/beta' }, runId: 'r2', type: 'run/start', payload: {} });

  assert.equal(readEvents({}).length, 3);
  assert.equal(readEvents({ project: 'alpha-core' }).length, 2);
  assert.equal(readEvents({ runId: 'r2' }).length, 1);
  assert.equal(readEvents({ type: 'agent/failed' }).length, 1);
  assert.equal(readEvents({ level: 'error' }).length, 1);
  assert.equal(readEvents({ limit: 1 }).length, 1);
  assert.equal(readEvents({ limit: 1 })[0].runId, 'r2');
});

await test('payload 里的超长字符串被截断，不把全文写进日志', () => {
  clearLog();
  appendEvent({ project: projectA, runId: 'r3', type: 'run/start', payload: { requirement: 'x'.repeat(2000) } });
  const [entry] = readEvents({ runId: 'r3' });
  assert.ok(entry.payload.requirement.length <= 241);
  assert.ok(fs.existsSync(logFile()));
});

await test('日志文件里混入坏行：跳过，不影响其余记录', () => {
  clearLog();
  appendEvent({ project: projectA, runId: 'r4', type: 'round/end', payload: { round: 1 } });
  fs.appendFileSync(logFile(), '{ not json\n', 'utf8');
  appendEvent({ project: projectA, runId: 'r4', type: 'run/end', payload: { rounds: 1 } });
  const rows = readEvents({ runId: 'r4' });
  assert.equal(rows.length, 2);
  assert.equal(rows.at(-1).type, 'run/end');
});

await test('listProjects 按项目聚合', () => {
  const rows = listProjects();
  assert.ok(rows.some((r) => r.project === 'alpha-core'));
});

await test('一场评审：meta 带项目，事件全部带 project，且有 run/end', async () => {
  const config = resolveConfig({ provider: 'mock', chairman: 'off', llmCritic: false, maxRounds: 1 });
  const llm = createMockProvider({ config, requirement: '给插件加一个日志页' });
  const events = [];
  const result = await runQuorum({
    requirement: '给插件加一个日志页',
    config,
    llm,
    project: projectA,
    onEvent: (type, payload) => events.push({ type, payload }),
  });
  assert.equal(result.meta.project.name, 'alpha-core');
  assert.equal(result.meta.project.branch, 'feat/logs');
  assert.ok(result.markdown.includes('alpha-core'), '报告元数据里应出现项目名');
  const types = events.map((e) => e.type);
  assert.ok(types.includes('run/start'));
  assert.ok(types.includes('run/end'));
  for (const event of events) {
    assert.equal(event.payload.runId, result.meta.runId);
    assert.equal(event.payload.project?.name, 'alpha-core');
  }
});

await test('面板：/logs 页面可打开，/api/logs 要 token，Host 非本机回 403', async () => {
  const panel = await startPanel({
    getState: () => ({ version: 'test' }),
    runDebate: async () => ({ meta: {}, markdown: '' }),
    savePersonas: (p) => ({ personas: p, warnings: [] }),
    translate: async () => ({ text: '' }),
    port: 0,
  });
  try {
    const page = await rawGet(panel.port, '/logs', { host: `127.0.0.1:${panel.port}` });
    assert.equal(page.status, 200);
    assert.ok(page.body.includes('运行日志'));
    assert.ok(!page.body.includes('__TOKEN__'), 'token 必须被注入');

    const denied = await rawGet(panel.port, '/api/logs', { host: `127.0.0.1:${panel.port}` });
    assert.equal(denied.status, 403);

    const allowed = await rawGet(panel.port, '/api/logs?limit=5', {
      host: `127.0.0.1:${panel.port}`,
      'x-quorum-token': panel.token,
    });
    assert.equal(allowed.status, 200);
    const data = JSON.parse(allowed.body);
    assert.ok(Array.isArray(data.entries));
    assert.ok(data.entries.length > 0);

    const rebinding = await rawGet(panel.port, '/api/logs', { host: 'evil.example' });
    assert.equal(rebinding.status, 403);
  } finally {
    await panel.close();
  }
});

await test('会话目录反查工作区：DSH 的 slug 能回溯成真实路径', () => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'quorum-ws-'));
  const slug = `--${base.replace(/[\\/:]/g, '-')}--`;
  fs.mkdirSync(path.join(home, 'sessions', slug, 'session-smoke'), { recursive: true });
  const prev = process.env.DSH_SESSION_ID;
  process.env.DSH_SESSION_ID = 'session-smoke';
  try {
    assert.equal(workspaceFromSession(), base);
  } finally {
    if (prev === undefined) delete process.env.DSH_SESSION_ID;
    else process.env.DSH_SESSION_ID = prev;
  }
});

await test('没有会话 ID 或目录不存在：返回空串，不抛错', () => {
  const prev = process.env.DSH_SESSION_ID;
  delete process.env.DSH_SESSION_ID;
  try {
    assert.equal(workspaceFromSession(), '');
    process.env.DSH_SESSION_ID = 'session-nope';
    assert.equal(workspaceFromSession(), '');
  } finally {
    if (prev === undefined) delete process.env.DSH_SESSION_ID;
    else process.env.DSH_SESSION_ID = prev;
  }
});

await test('没有 DSH_SESSION_ID 时退到最近写过的会话', () => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'quorum-ws2-'));
  const slug = `--${base.replace(/[\\/:]/g, '-')}--`;
  const sidDir = path.join(home, 'sessions', slug, 'session-latest');
  fs.mkdirSync(sidDir, { recursive: true });
  fs.writeFileSync(path.join(sidDir, 'session.v4.jsonl.zstd'), 'x', 'utf8');
  const prev = process.env.DSH_SESSION_ID;
  delete process.env.DSH_SESSION_ID;
  try {
    assert.equal(workspaceFromSession(), base);
  } finally {
    if (prev === undefined) delete process.env.DSH_SESSION_ID;
    else process.env.DSH_SESSION_ID = prev;
  }
});

console.log(`\n结果：${passed} 通过，${failures.length} 失败`);
if (failures.length > 0) {
  for (const f of failures) console.error(`\n--- ${f.name} ---\n${f.error?.stack ?? f.error}`);
  process.exit(1);
}
process.exit(0);
