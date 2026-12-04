// moshuan.mjs —— 本地服务四道闸的 Node 移植版（零依赖，只用 node: 内置模块）
//
// 来源：moshuan（墨闩）Python 库的 guard.py / boot.py，语义逐条对齐：
//   1) Host 白名单        —— 挡 DNS rebinding（静态页也要过，页面会下发会话 cookie）
//   2) Origin + Sec-Fetch-Site —— 挡跨站请求（有些跨站表单不带 Origin）
//   3) HttpOnly 会话 + 双提交 CSRF —— 挡 XSS 偷凭据 / 跨站伪造（CSRF 只认请求头）
//   4) 令牌通道           —— 给命令行、脚本、SDK 用；可落盘复用
// 外加按路径的每分钟配额。
//
// 与 Python 版的一处刻意差异：openPaths 只跳过「身份闸」，后面的 JSON 类型和限流仍然生效。
// 本机面板的 /api/health 之类确实该全放行，但 OpenAI 兼容端点这类"公开但会烧钱"的路径，
// 身份可以不要，限流不能没有。
//
// 改这个文件请同步另一份（dsh-quorum 与 dsh-free-api-router 各一份，插件要能独立发布）。

import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

export const DEFAULT_CSP = [
  "default-src 'self'",
  "script-src 'self' 'unsafe-inline'",
  "style-src 'self' 'unsafe-inline'",
  "img-src 'self' data: blob:",
  "font-src 'self' data:",
  "connect-src 'self'",
  "object-src 'none'",
  "base-uri 'none'",
  "form-action 'none'",
  "frame-ancestors 'none'",
].join('; ');

const OK = Object.freeze({ ok: true, code: null, status: 200, message: '' });

function verdict(code, status, message) {
  return { ok: false, code, status, message };
}

function header(headers, name) {
  if (!headers) return '';
  const lower = name.toLowerCase();
  const value = headers[lower];
  if (Array.isArray(value)) return String(value[0] ?? '');
  if (value !== undefined) return String(value);
  // 有些调用方给的是 Node 原始对象但大小写不统一
  for (const key of Object.keys(headers)) {
    if (key.toLowerCase() === lower) return String(headers[key] ?? '');
  }
  return '';
}

function parseCookies(raw) {
  const out = {};
  for (const part of String(raw ?? '').split(';')) {
    const i = part.indexOf('=');
    if (i <= 0) continue;
    const key = part.slice(0, i).trim();
    if (!key) continue;
    try {
      out[key] = decodeURIComponent(part.slice(i + 1).trim());
    } catch {
      out[key] = part.slice(i + 1).trim();
    }
  }
  return out;
}

function safeEqual(a, b) {
  const left = Buffer.from(String(a ?? ''), 'utf8');
  const right = Buffer.from(String(b ?? ''), 'utf8');
  if (left.length !== right.length || left.length === 0) return false;
  return crypto.timingSafeEqual(left, right);
}

const defaultHosts = (port) => [`127.0.0.1:${port}`, `localhost:${port}`, `[::1]:${port}`];
const defaultOrigins = (port) => [`http://127.0.0.1:${port}`, `http://localhost:${port}`, `http://[::1]:${port}`];

function isLoopbackHost(host) {
  const name = String(host ?? '').replace(/:\d+$/, '');
  return name === '127.0.0.1' || name === 'localhost' || name === '[::1]' || name === '::1';
}

/** 从 Node 的 IncomingMessage 取鉴权相关的最小信息集。 */
export function requestOf(req) {
  return {
    headers: req?.headers ?? {},
    path: String(req?.url ?? '/'),
    method: String(req?.method ?? 'GET').toUpperCase(),
  };
}

export function sendDenied(res, value, { securityHeaders = null } = {}) {
  const body = JSON.stringify({ ok: false, code: value.code, error: value.message });
  res.statusCode = value.status;
  res.setHeader('content-type', 'application/json; charset=utf-8');
  res.setHeader('cache-control', 'no-store');
  for (const [k, v] of Object.entries(securityHeaders ?? {})) res.setHeader(k, v);
  res.end(body);
}

export class Shield {
  /**
   * @param {object} options
   * @param {number} [options.port]   监听端口；listen 之后拿到真实端口再调 setPort()
   * @param {string[]} [options.hosts] Host 白名单（缺省按 port 生成 127.0.0.1/localhost/[::1]）
   * @param {string[]} [options.origins] Origin 白名单（缺省同上，http）
   * @param {string[]} [options.openPaths] 免身份的路径（仍过 Host/Origin/Fetch-Site/限流）
   * @param {Record<string, number>} [options.rateLimits] 路径 → 次/分钟
   * @param {string} [options.token] 直接给定的令牌（命令行通道）
   * @param {string} [options.tokenFile] 令牌文件（不存在则生成并 0600）
   */
  constructor({
    port = 0,
    hosts = null,
    origins = null,
    openPaths = [],
    rateLimits = {},
    token = null,
    tokenFile = null,
    tokenHeader = 'x-moshuan-token',
    sidCookie = 'moshuan_sid',
    csrfCookie = 'moshuan_csrf',
    csrfHeader = 'x-moshuan-csrf',
    sessionTtl = 12 * 3600,
    sessionMax = 24 * 3600,
    maxSessions = 500,
    requireJsonPost = true,
    csp = null,
    clock = () => Date.now() / 1000,
    onDeny = null,
  } = {}) {
    this.port = Number(port) || 0;
    this._explicitHosts = Array.isArray(hosts);
    this._explicitOrigins = Array.isArray(origins);
    this.hosts = new Set((hosts ?? defaultHosts(this.port)).map((h) => String(h).toLowerCase()));
    this.origins = new Set((origins ?? defaultOrigins(this.port)).map((o) => String(o).toLowerCase()));
    this.openPaths = new Set(openPaths);
    this.rateLimits = { ...rateLimits };
    this.tokenHeader = tokenHeader;
    this.sidCookie = sidCookie;
    this.csrfCookie = csrfCookie;
    this.csrfHeader = csrfHeader;
    this.sessionTtl = sessionTtl;
    this.sessionMax = sessionMax;
    this.maxSessions = maxSessions;
    this.requireJsonPost = requireJsonPost;
    this.csp = csp;
    this._clock = clock;
    this._onDeny = onDeny;

    this.sessions = new Map();
    // 重启即换 key：旧 cookie 一律失效，不留可重放的凭据。
    this._sessionKey = crypto.randomBytes(32);
    this._rate = new Map();

    this.tokenFile = tokenFile;
    this._token = token || (tokenFile ? loadToken(tokenFile) : null);
  }

  get token() {
    return this._token;
  }

  /** listen 拿到真实端口后调用：只在调用方没显式指定 hosts/origins 时生效。 */
  setPort(port) {
    const next = Number(port) || 0;
    if (!next || next === this.port) return this;
    if (!this._explicitHosts) this.hosts = new Set(defaultHosts(next).map((h) => h.toLowerCase()));
    if (!this._explicitOrigins) this.origins = new Set(defaultOrigins(next).map((o) => o.toLowerCase()));
    this.port = next;
    return this;
  }

  // ---------------------------------------------------------------- 会话

  _csrfFor(sid) {
    return crypto.createHmac('sha256', this._sessionKey).update(String(sid)).digest('hex').slice(0, 32);
  }

  newSession() {
    const sid = crypto.randomBytes(24).toString('base64url');
    const now = this._clock();
    for (const [key, entry] of [...this.sessions]) {
      if (now - entry.last > this.sessionTtl || now - entry.created > this.sessionMax) this.sessions.delete(key);
    }
    if (this.sessions.size >= this.maxSessions) {
      const order = [...this.sessions].sort((a, b) => a[1].last - b[1].last);
      const drop = order.slice(0, this.sessions.size - this.maxSessions + 1);
      for (const [key] of drop) this.sessions.delete(key);
    }
    this.sessions.set(sid, { created: now, last: now });
    return [sid, this._csrfFor(sid)];
  }

  touch(sid) {
    const entry = this.sessions.get(sid);
    if (!entry) return false;
    const now = this._clock();
    if (now - entry.last > this.sessionTtl || now - entry.created > this.sessionMax) {
      this.sessions.delete(sid);
      return false;
    }
    entry.last = now;
    return true;
  }

  revoke(sid) {
    return this.sessions.delete(sid);
  }

  revokeAll() {
    const n = this.sessions.size;
    this.sessions.clear();
    return n;
  }

  /** 给页面下发两个 cookie；已有有效会话就沿用（刷新页面不会踢掉别的标签页）。 */
  issueCookies(sid) {
    if (sid && this.touch(sid)) {
      return [this._cookie(this.sidCookie, sid, true), this._cookie(this.csrfCookie, this._csrfFor(sid), false)];
    }
    const [nextSid, csrf] = this.newSession();
    return [this._cookie(this.sidCookie, nextSid, true), this._cookie(this.csrfCookie, csrf, false)];
  }

  clearCookies() {
    return [this._cookie(this.sidCookie, '', true, 0), this._cookie(this.csrfCookie, '', false, 0)];
  }

  _cookie(name, value, httpOnly, maxAge = this.sessionTtl) {
    const parts = [`${name}=${value}`, 'Path=/', 'SameSite=Strict', `Max-Age=${maxAge}`];
    if (httpOnly) parts.push('HttpOnly');
    return parts.join('; ');
  }

  // ---------------------------------------------------------------- 鉴权主路径

  /**
   * 只跑暴露面三道闸（Host / Origin / Fetch-Site）。
   * 页面这种「必须先下发会话 cookie 才能谈身份」的响应用它。
   */
  checkExposure(req) {
    for (const gate of [this._gateHost, this._gateOrigin, this._gateFetchSite]) {
      const hit = gate.call(this, req);
      if (hit) return this._deny(req, hit);
    }
    return OK;
  }

  /**
   * @param {{headers: object, path: string, method: string}} req
   * @returns {{ok: boolean, code: string|null, status: number, message: string}}
   */
  check(req) {
    const target = String(req?.path ?? '/').split('?')[0] || '/';

    const exposure = this.checkExposure(req);
    if (!exposure.ok) return exposure;

    if (!this.openPaths.has(target)) {
      const hit = this._gateIdentity(req);
      if (hit) return this._deny(req, hit);
    }

    if (this.requireJsonPost && ['POST', 'PUT', 'PATCH'].includes(String(req?.method ?? '').toUpperCase())) {
      const type = header(req.headers, 'content-type').toLowerCase();
      if (type && !type.includes('json')) {
        return this._deny(req, verdict('bad_content_type', 415, '只接受 JSON 请求体'));
      }
    }

    if (!this.rateOk(target)) {
      return this._deny(req, verdict('rate_limited', 429, '请求过于频繁'));
    }

    return OK;
  }

  _gateHost(req) {
    const host = header(req.headers, 'host').toLowerCase();
    if (this.hosts.has(host)) return null;
    // 端口未知（还没 listen、或调用方拿不到真实端口）时退化为「Host 必须是回环名」。
    // DNS rebinding 的 Host 是攻击者域名，仍然过不了这一关。
    if (!this.port && isLoopbackHost(host)) return null;
    return verdict('bad_host', 403, `Host 不在白名单（DNS rebinding 防护）：${host || '<缺失>'}`);
  }

  _gateOrigin(req) {
    const origin = header(req.headers, 'origin').toLowerCase();
    if (origin && !this.origins.has(origin)) return verdict('bad_origin', 403, `跨源请求已拒绝：${origin}`);
    return null;
  }

  _gateFetchSite(req) {
    if (header(req.headers, 'sec-fetch-site').toLowerCase() === 'cross-site') {
      return verdict('bad_fetch_site', 403, 'Sec-Fetch-Site: cross-site');
    }
    return null;
  }

  _gateIdentity(req) {
    const cookies = parseCookies(header(req.headers, 'cookie'));
    const sid = cookies[this.sidCookie] ?? '';
    if (sid && this.touch(sid)) {
      // 只认请求头，不认 cookie 里的同名值——否则等于没校验
      if (safeEqual(header(req.headers, this.csrfHeader), this._csrfFor(sid))) return null;
      return verdict('csrf', 403, 'CSRF 校验失败（刷新页面一次）');
    }
    if (safeEqual(header(req.headers, this.tokenHeader), this._token ?? '')) return null;
    if (safeEqual(header(req.headers, 'authorization').replace(/^Bearer\s+/i, ''), this._token ?? '')) return null;
    const where = this.tokenFile ? `命令行令牌见 ${this.tokenFile}` : '';
    return verdict('token_required', 403, `缺会话。刷新页面一次；${where}`);
  }

  rateOk(target) {
    const limit = Number(this.rateLimits[target]);
    if (!limit || limit <= 0) return true;
    const win = Math.floor(this._clock() / 60);
    const key = `${target}|${win}`;
    if (this._rate.size > 600) {
      for (const k of [...this._rate.keys()]) {
        const w = Number(k.split('|').pop());
        if (w < win - 1) this._rate.delete(k);
      }
    }
    const n = (this._rate.get(key) ?? 0) + 1;
    this._rate.set(key, n);
    return n <= limit;
  }

  _deny(req, value) {
    if (this._onDeny) {
      try {
        this._onDeny(value, req);
      } catch {
        /* 审计坏了不能连累鉴权 */
      }
    }
    return value;
  }

  // ---------------------------------------------------------------- 响应头

  securityHeaders() {
    return {
      'content-security-policy': this.csp ?? DEFAULT_CSP,
      'x-frame-options': 'DENY',
      'x-content-type-options': 'nosniff',
      'referrer-policy': 'no-referrer',
      'cross-origin-opener-policy': 'same-origin',
      'cache-control': 'no-store',
    };
  }

  /** 只对白名单来源回 CORS 头；同源请求本来不需要。 */
  corsHeaders(origin) {
    const value = String(origin ?? '');
    if (!value || !this.origins.has(value.toLowerCase())) return {};
    return {
      'access-control-allow-origin': value,
      'access-control-allow-credentials': 'true',
      vary: 'Origin',
    };
  }
}

function loadToken(file) {
  try {
    const existing = fs.readFileSync(file, 'utf8').trim();
    if (existing.length >= 16) return existing;
  } catch {
    /* 不存在就生成 */
  }
  const token = crypto.randomBytes(24).toString('base64url');
  try {
    fs.mkdirSync(path.dirname(path.resolve(file)), { recursive: true });
    fs.writeFileSync(file, token, 'utf8');
    try {
      fs.chmodSync(file, 0o600);
    } catch {
      /* Windows 上不生效，别处别漏 */
    }
  } catch {
    /* 写不进去也不该让服务起不来 */
  }
  return token;
}

// ---------------------------------------------------------------- 浏览器侧引导

/**
 * 会话 ID 在 HttpOnly cookie 里，JS 读不到，XSS 也外带不走。
 * 双提交 CSRF 需要页面能读那个非 HttpOnly 的 csrf，并把它塞进请求头。
 * 这段脚本由服务端在响应时注入，磁盘上的 HTML 不含它。
 */
export function bootScript({ csrfCookie = 'moshuan_csrf', csrfHeader = 'x-moshuan-csrf', reloadOn403 = true } = {}) {
  return `<script>
/* moshuan —— 同源会话引导。由服务端在响应时注入，磁盘上的 HTML 不含它。 */
(function () {
  var CSRF_COOKIE = ${JSON.stringify(csrfCookie)};
  var CSRF_HEADER = ${JSON.stringify(csrfHeader)};
  var RELOAD_ON_403 = ${reloadOn403 ? 'true' : 'false'};

  function readCookie(name) {
    var parts = ("; " + document.cookie).split("; " + name + "=");
    return parts.length === 2 ? decodeURIComponent(parts[1].split(";")[0]) : "";
  }

  var rawFetch = window.fetch.bind(window);
  window.fetch = function (input, init) {
    init = init || {};
    var url;
    try {
      url = new URL(typeof input === "string" ? input : input.url, location.href);
    } catch (e) {
      return rawFetch(input, init);
    }
    /* 跨源请求不加头：加了会触发预检，被 CORS 挡回来 */
    if (url.origin !== location.origin) return rawFetch(input, init);
    var headers = new Headers(init.headers || (input && input.headers) || {});
    var token = readCookie(CSRF_COOKIE);
    if (token) headers.set(CSRF_HEADER, token);
    init.headers = headers;
    init.credentials = "same-origin";
    return rawFetch(input, init).then(function (resp) {
      /* 服务重启过、页面还是旧的：刷一次就好 */
      if (RELOAD_ON_403 && resp.status === 403 && !window.__moshuanReload) {
        window.__moshuanReload = 1;
        setTimeout(function () { location.reload(); }, 60);
      }
      return resp;
    });
  };
})();
</script>`;
}

/** 把引导脚本插到 <head> 之后；没有 head 就放最前面。 */
export function inject(html, script) {
  const body = String(html ?? '');
  const code = script ?? bootScript();
  const match = body.match(/<head[^>]*>/i);
  if (!match) return code + body;
  const cut = match.index + match[0].length;
  return body.slice(0, cut) + '\n' + code + body.slice(cut);
}

/** 一次性把「页面 + 会话 cookie + 安全头」装好，调用方只负责发出去。 */
export function pageResponse(shield, req, html) {
  const sid = parseCookies(header(req?.headers, 'cookie'))[shield.sidCookie] ?? '';
  return {
    html: inject(html, bootScript({ csrfCookie: shield.csrfCookie, csrfHeader: shield.csrfHeader })),
    cookies: shield.issueCookies(sid || null),
    headers: shield.securityHeaders(),
  };
}
