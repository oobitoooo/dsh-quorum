// dsh-quorum / test/moshuan.test.mjs —— 四道闸的单元测试（不依赖 HTTP）
import assert from 'node:assert/strict';
import { Shield, bootScript, inject, DEFAULT_CSP } from '../lib/moshuan.mjs';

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

const PORT = 8787;
const TOKEN = 'test-token-0123456789abcdef';
const HOST = `127.0.0.1:${PORT}`;
const ORIGIN = `http://127.0.0.1:${PORT}`;

const make = (extra = {}) => new Shield({ port: PORT, token: TOKEN, ...extra });
const req = (path, { method = 'GET', headers = {} } = {}) => ({
  path,
  method,
  headers: { host: HOST, ...headers },
});

/** 走一遍浏览器会话：拿 sid + csrf。 */
function session(shield) {
  const cookies = shield.issueCookies(null);
  const sid = cookies[0].split(';')[0];
  const csrf = decodeURIComponent(cookies[1].split(';')[0].split('=')[1]);
  return { cookie: sid, 'x-moshuan-csrf': csrf };
}

console.log('\n[M] moshuan 四道闸');

await test('Host 不在白名单 → bad_host（DNS rebinding）', () => {
  const shield = make();
  const v = shield.check(req('/api/state', { headers: { host: 'evil.example:8787' } }));
  assert.equal(v.ok, false);
  assert.equal(v.code, 'bad_host');
  assert.equal(v.status, 403);
});

await test('缺 Host 同样拒绝', () => {
  const v = make().check({ path: '/api/state', method: 'GET', headers: {} });
  assert.equal(v.code, 'bad_host');
});

await test('跨源 Origin → bad_origin', () => {
  const v = make().check(req('/api/state', { headers: { origin: 'https://evil.example' } }));
  assert.equal(v.code, 'bad_origin');
});

await test('Sec-Fetch-Site: cross-site → bad_fetch_site', () => {
  const v = make().check(req('/api/state', { headers: { 'sec-fetch-site': 'cross-site' } }));
  assert.equal(v.code, 'bad_fetch_site');
});

await test('无会话无令牌 → token_required', () => {
  const v = make().check(req('/api/state'));
  assert.equal(v.code, 'token_required');
});

await test('浏览器会话 + CSRF 头放行；缺 CSRF 头被拒', () => {
  const shield = make();
  const s = session(shield);
  assert.equal(shield.check(req('/api/state', { headers: s })).ok, true);
  const v = shield.check(req('/api/state', { headers: { cookie: s.cookie } }));
  assert.equal(v.code, 'csrf');
});

await test('CSRF 头错误的值也拒绝', () => {
  const shield = make();
  const s = session(shield);
  const v = shield.check(req('/api/state', { headers: { cookie: s.cookie, 'x-moshuan-csrf': 'deadbeef' } }));
  assert.equal(v.code, 'csrf');
});

await test('令牌通道：header 正确放行，错误拒绝', () => {
  const shield = make();
  assert.equal(shield.check(req('/api/state', { headers: { 'x-moshuan-token': TOKEN } })).ok, true);
  assert.equal(shield.check(req('/api/state', { headers: { 'x-moshuan-token': 'nope' } })).code, 'token_required');
});

await test('Authorization: Bearer 也认', () => {
  const shield = make();
  assert.equal(shield.check(req('/api/state', { headers: { authorization: `Bearer ${TOKEN}` } })).ok, true);
});

await test('openPaths 跳过身份，但仍过 Host/限流', () => {
  const shield = make({ openPaths: ['/api/health'], rateLimits: { '/api/health': 2 } });
  assert.equal(shield.check(req('/api/health')).ok, true);
  assert.equal(shield.check(req('/api/health')).ok, true);
  assert.equal(shield.check(req('/api/health')).code, 'rate_limited');
  assert.equal(shield.check(req('/api/health', { headers: { host: 'evil:8787' } })).code, 'bad_host');
});

await test('限流按路径每分钟配额', () => {
  const shield = make({ rateLimits: { '/api/debate': 1 } });
  const s = session(shield);
  assert.equal(shield.check(req('/api/debate', { method: 'POST', headers: { ...s, 'content-type': 'application/json' } })).ok, true);
  const v = shield.check(req('/api/debate', { method: 'POST', headers: { ...s, 'content-type': 'application/json' } }));
  assert.equal(v.code, 'rate_limited');
  assert.equal(v.status, 429);
});

await test('非 JSON 的 POST → 415', () => {
  const shield = make();
  const s = session(shield);
  const v = shield.check(req('/api/debate', { method: 'POST', headers: { ...s, 'content-type': 'text/plain' } }));
  assert.equal(v.code, 'bad_content_type');
  assert.equal(v.status, 415);
});

await test('会话过期后失效（滑动 + 绝对上限）', () => {
  let now = 1000;
  const shield = make({ sessionTtl: 10, sessionMax: 30, clock: () => now });
  const [sid] = shield.newSession();
  assert.equal(shield.touch(sid), true);
  now += 11;
  assert.equal(shield.touch(sid), false, '闲置超时');
  const [sid2] = shield.newSession();
  now += 31;
  assert.equal(shield.touch(sid2), false, '绝对上限超时');
});

await test('revokeAll 之后旧 cookie 全部失效', () => {
  const shield = make();
  const s = session(shield);
  assert.equal(shield.revokeAll(), 1);
  assert.equal(shield.check(req('/api/state', { headers: s })).code, 'token_required');
});

await test('securityHeaders 带 CSP / nosniff / DENY', () => {
  const h = make().securityHeaders();
  assert.equal(h['content-security-policy'], DEFAULT_CSP);
  assert.equal(h['x-frame-options'], 'DENY');
  assert.equal(h['x-content-type-options'], 'nosniff');
  assert.equal(h['cache-control'], 'no-store');
});

await test('corsHeaders 只对白名单来源下发', () => {
  const shield = make();
  assert.equal(shield.corsHeaders(ORIGIN)['access-control-allow-origin'], ORIGIN);
  assert.deepEqual(shield.corsHeaders('https://evil.example'), {});
});

await test('boot 脚本注入到 head 之后，含 cookie/header 名', () => {
  const html = inject('<html><head><title>t</title></head><body></body></html>', bootScript());
  assert.ok(html.indexOf('moshuan') > html.indexOf('<head>'));
  assert.ok(html.indexOf('moshuan') < html.indexOf('<title>'));
  assert.match(html, /"moshuan_csrf"/);
  assert.match(html, /"x-moshuan-csrf"/);
});

await test('没有 head 时插到最前面', () => {
  const html = inject('<body>x</body>', bootScript());
  assert.ok(html.startsWith('<script>'));
});

await test('setPort 重算默认 Host/Origin', () => {
  const shield = make();
  shield.setPort(9900);
  assert.equal(shield.check({ path: '/x', method: 'GET', headers: { host: '127.0.0.1:9900' } }).code, 'token_required');
  assert.equal(shield.check({ path: '/x', method: 'GET', headers: { host: '127.0.0.1:8787' } }).code, 'bad_host');
});

console.log(`\n结果：${passed} 通过，${failures.length} 失败`);
if (failures.length > 0) {
  for (const f of failures) console.error(`\n--- ${f.name} ---\n${f.error?.stack ?? f.error}`);
  process.exit(1);
}
process.exit(0);
