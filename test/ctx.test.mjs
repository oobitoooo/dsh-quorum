// dsh-quorum / test/ctx.test.mjs —— 宿主 ctx 的受保护属性不能让插件崩
//
// Cordis 里未 inject 的服务属性会直接抛 "cannot get property X without inject"。
// 这里用一个会抛错的 getter 复现该行为，确认 currentProject 的每个探测点都各自兜住。
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

process.env.DSH_HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'quorum-ctx-'));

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

const mod = await import('../lib/index.js');

function makeCtx({ guarded = true } = {}) {
  const tools = new Map();
  const ctx = {
    tools: { register: (t) => tools.set(t.name, t) },
    logger: { info() {}, warn() {} },
    effect: () => {},
  };
  if (guarded) {
    const boom = (name) => () => {
      throw new Error(`cannot get property "${name}" without inject`);
    };
    Object.defineProperty(ctx, 'session', { get: boom('session'), configurable: true });
    Object.defineProperty(ctx, 'workspace', { get: boom('workspace'), configurable: true });
  }
  return { ctx, tools };
}

console.log('\n[C] 宿主 ctx 兼容');

await test('ctx.session / ctx.workspace 抛错时，debate 仍能跑完', async () => {
  const { ctx, tools } = makeCtx();
  mod.apply(ctx, { provider: 'mock', chairman: 'off', llmCritic: false });
  const out = await tools.get('quorum_debate').execute({
    requirement: 'ctx 受保护属性下的冒烟',
    provider: 'mock',
    maxRounds: 1,
    json: true,
  });
  const meta = JSON.parse(out);
  assert.equal(meta.rounds, 1);
  assert.ok(meta.runId.startsWith('quorum-'));
  assert.ok(meta.project && typeof meta.project.name === 'string');
});

await test('没有任何受保护属性时行为一致', async () => {
  const { ctx, tools } = makeCtx({ guarded: false });
  mod.apply(ctx, { provider: 'mock', chairman: 'off', llmCritic: false });
  const out = await tools.get('quorum_debate').execute({
    requirement: 'ctx 普通属性下的冒烟',
    provider: 'mock',
    maxRounds: 1,
    json: true,
  });
  const meta = JSON.parse(out);
  assert.equal(meta.rounds, 1);
  assert.ok(meta.project && typeof meta.project.name === 'string');
});

console.log(`\n结果：${passed} 通过，${failures.length} 失败`);
if (failures.length > 0) {
  for (const f of failures) console.error(`\n--- ${f.name} ---\n${f.error?.stack ?? f.error}`);
  process.exit(1);
}
process.exit(0);
