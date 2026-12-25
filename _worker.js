// PVP竞技场 v2.1.1 · KV 数据层（换回 KV，排行榜实时）+ v2.0.2 性能前端（Cloudflare Pages advanced mode）
// v2.1.1 安全修复：/api/reset 需管理员会话；/api/roster 限额去重；后台登录失败边缘限频防刷 KV 写额度。
// 存储沿用 1.3 版 KV 方式：整份 state 读-改-写 lb-v1。注意 KV 同 key 约 1 次写/秒、
// 并发记成绩可能互相覆盖、写入后全球传播约需数十秒；换来的是边缘就近读、排行榜实时无缓存。
// KV binding: LB_KV；key: lb-v1
// 新版结构: { subjects:{zh:{data},en:{data}}, roster:[{name,cls}] }
// 旧版 {data,roster} 自动迁移为语文榜，英语榜从空榜开始，旧成绩不丢。
// 名单与班级两科共用；成绩、胜场与重置按学科隔离。
const KEY = 'lb-v1';

function json(obj, status = 200) {
  return new Response(JSON.stringify(obj), {
    status,
    headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' }
  });
}

/* ---------- v2.0.1 性能：题库清单/单套增量接口 + 题库边缘缓存（排行榜不缓存，实时） ---------- */
async function edgeCached(request, ctx, ttl, producer) {
  if (typeof caches === 'undefined') { const o = await producer(); return Array.isArray(o) ? o[0] : o; }
  const cache = caches.default;
  const key = new Request(request.url, { method: 'GET' });
  const hit = await cache.match(key);
  if (hit) return hit;
  const out0 = await producer();
  const [res, realTtl] = Array.isArray(out0) ? out0 : [out0, ttl];
  if (!res.ok) return res;
  const headers = new Headers(res.headers);
  headers.set('cache-control', `public, max-age=${realTtl}`);
  const out = new Response(res.body, { status: res.status, headers });
  if (ctx) ctx.waitUntil(cache.put(key, out.clone()));
  return out;
}
const DEFAULT_BANK = { zh: '200个重点实词', en: '688高频词' };
async function sha16(text) {
  const buf = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text));
  return [...new Uint8Array(buf)].map(b => b.toString(16).padStart(2, '0')).join('').slice(0, 16);
}
async function splitBanks(data) {
  const banks = [];
  for (const subject of ['zh', 'en']) {
    const groups = new Map();
    for (const q of (data[subject] || [])) {
      const name = (q && q.bank) || DEFAULT_BANK[subject];
      if (!groups.has(name)) groups.set(name, []);
      groups.get(name).push(q);
    }
    for (const [name, qs] of groups) {
      const text = JSON.stringify(qs);
      banks.push({ subject, bank: name, count: qs.length, hash: await sha16(text),
                   bytes: new TextEncoder().encode(text).length, questions: qs });
    }
  }
  return banks;
}

const normSubject = s => s === 'en' ? 'en' : 'zh';
const normCls = c => {
  const s = String(c == null ? '' : c).trim();
  const n = Number(s);
  return (s !== '' && Number.isInteger(n) && n >= 1 && n <= 34) ? String(n) : null;
};
const cleanName = n => typeof n === 'string' ? n.trim().slice(0, 8) : '';
const keyOf = (name, cls) => name + '|' + (cls || '');

function normRoster(list) {
  const out = [], seen = new Set();
  for (const item of Array.isArray(list) ? list : []) {
    const name = typeof item === 'string' ? cleanName(item)
      : (item && typeof item.name === 'string' ? cleanName(item.name) : '');
    if (!name) continue;
    const cls = normCls(item && item.cls);
    const k = keyOf(name, cls);
    if (seen.has(k)) continue;
    seen.add(k);
    out.push(cls ? { name, cls } : { name });
  }
  return out;
}
function rosterUpsert(state, name, cls) {
  if (!state.roster.some(e => e.name === name && (e.cls || null) === (cls || null))) {
    state.roster.push(cls ? { name, cls } : { name });
  }
}
/* 旧键（纯姓名）迁移为 姓名|班级；同键冲突时合并成绩 */
function normData(raw, roster) {
  const out = {};
  for (const e of Object.values(raw || {})) {
    if (!e || !e.name) continue;
    let cls = normCls(e.cls);
    if (!cls) {
      const hit = roster.find(r => r.name === e.name && r.cls);
      if (hit) cls = hit.cls;
    }
    const k = keyOf(e.name, cls);
    if (!out[k]) { out[k] = { ...e, cls }; continue; }
    const o = out[k];
    o.wins = (o.wins || 0) + (e.wins || 0);
    o.games = (o.games || 0) + (e.games || 0);
    o.score = (o.score || 0) + (e.score || 0);
    o.right = (o.right || 0) + (e.right || 0);
    o.tries = (o.tries || 0) + (e.tries || 0);
    o.manualGames = (o.manualGames || 0) + (e.manualGames || 0);
    o.manualScore = (o.manualScore || 0) + (e.manualScore || 0);
    o.bestCombo = Math.max(o.bestCombo || 0, e.bestCombo || 0);
    if (e.fastestMs !== null && e.fastestMs !== undefined && (o.fastestMs === null || o.fastestMs === undefined || e.fastestMs < o.fastestMs)) o.fastestMs = e.fastestMs;
  }
  return out;
}

function emptyState() {
  return { subjects: { zh: { data: {} }, en: { data: {} } }, roster: [] };
}

async function load(env) {
  const raw = await env.LB_KV.get(KEY);
  if (!raw) return emptyState();
  try {
    const v = JSON.parse(raw);
    const roster = normRoster(v.roster);
    if (v.subjects && typeof v.subjects === 'object') {
      return {
        subjects: {
          zh: { data: normData(v.subjects.zh && v.subjects.zh.data, roster) },
          en: { data: normData(v.subjects.en && v.subjects.en.data, roster) }
        },
        roster
      };
    }
    /* 旧版只有一张榜，全部归语文 */
    return {
      subjects: {
        zh: { data: normData(v.data, roster) },
        en: { data: {} }
      },
      roster
    };
  } catch { return emptyState(); }
}

async function save(env, state) {
  await env.LB_KV.put(KEY, JSON.stringify(state));
}

function view(state, subject) {
  return { subject, data: state.subjects[subject].data, roster: state.roster };
}

const num = (v, max) => {
  const n = Number(v);
  return Number.isFinite(n) ? Math.max(0, Math.min(max, Math.round(n))) : 0;
};


/* ---------- 老师后台 /admin：题库管理 ---------- */
const ADMIN_AUTH_KEY = 'admin-auth-v1';
const QUESTIONS_KEY = 'questions-v1';
const SETUP_CODE_SHA256 = 'REPLACE_WITH_SHA256_OF_YOUR_ONE_TIME_SETUP_CODE';
const enc = new TextEncoder();
const hex = buf => [...new Uint8Array(buf)].map(b => b.toString(16).padStart(2, '0')).join('');
const unhex = h => new Uint8Array((h.match(/../g) || []).map(x => parseInt(x, 16)));
async function sha256(text) { return hex(await crypto.subtle.digest('SHA-256', enc.encode(text))); }
async function hashPassword(password, saltHex) {
  const key = await crypto.subtle.importKey('raw', enc.encode(password), 'PBKDF2', false, ['deriveBits']);
  const bits = await crypto.subtle.deriveBits(
    { name: 'PBKDF2', salt: unhex(saltHex), iterations: 5000, hash: 'SHA-256' }, key, 256);
  return hex(bits);
}
function timingSafeEqual(a, b) {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}
const ADMIN_LOG_KEY = 'admin-log-v1';
async function audit(env, request, action, detail) {
  try {
    const raw = await env.LB_KV.get(ADMIN_LOG_KEY);
    const list = raw ? JSON.parse(raw) : [];
    list.unshift({
      at: new Date().toISOString(), action,
      detail: String(detail || '').slice(0, 300),
      ip: request.headers.get('cf-connecting-ip') || '',
      ua: String(request.headers.get('user-agent') || '').slice(0, 120)
    });
    await env.LB_KV.put(ADMIN_LOG_KEY, JSON.stringify(list.slice(0, 500)));
  } catch {}
}
/* 后台登录失败限频：计数放边缘缓存（不耗 KV 写额度），同 IP 15 分钟内失败 5 次锁定 15 分钟；
   失败日志合并：同 IP 10 分钟内只记一条，锁定事件单独记一条。缓存按机房计、可能被淘汰，
   是防刷额度/防爆破的减速带，不替代强密码。 */
const LOGIN_FAIL_MAX = 5, LOGIN_WINDOW_MS = 15 * 60 * 1000, LOGIN_LOCK_MS = 15 * 60 * 1000;
async function loginGuardKey(request) {
  const ip = request.headers.get('cf-connecting-ip') || 'unknown';
  return new Request('https://login-guard.invalid/' + (await sha256(ip)).slice(0, 32));
}
async function loginGuardGet(request) {
  if (typeof caches === 'undefined') return null;
  try {
    const hit = await caches.default.match(await loginGuardKey(request));
    return hit ? await hit.json() : null;
  } catch { return null; }
}
async function loginGuardPut(request, state) {
  if (typeof caches === 'undefined') return;
  try {
    await caches.default.put(await loginGuardKey(request), new Response(JSON.stringify(state), {
      headers: { 'content-type': 'application/json', 'cache-control': 'public, max-age=1800' }
    }));
  } catch {}
}
async function loadAuth(env) {
  const raw = await env.LB_KV.get(ADMIN_AUTH_KEY);
  try { return raw ? JSON.parse(raw) : null; } catch { return null; }
}
async function createSession(env) {
  const token = hex(crypto.getRandomValues(new Uint8Array(32)).buffer);
  await env.LB_KV.put('admin-session:' + token, '1', { expirationTtl: 7 * 24 * 3600 });
  return token;
}
function sessionCookie(token, maxAge) {
  return 'pvp_admin=' + token + '; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=' + maxAge;
}
async function isAdmin(request, env) {
  const cookie = request.headers.get('cookie') || '';
  const m = cookie.match(/(?:^|;\s*)pvp_admin=([0-9a-f]{64})/);
  if (!m) return false;
  return !!(await env.LB_KV.get('admin-session:' + m[1]));
}
async function loadQuestions(env, request) {
  const raw = await env.LB_KV.get(QUESTIONS_KEY);
  if (raw) { try { return JSON.parse(raw); } catch {} }
  /* 云端还没存过题库时，用站点自带的种子题库 */
  const origin = new URL(request.url).origin;
  const [zh, en] = await Promise.all([
    env.ASSETS.fetch(new Request(origin + '/questions-zh.json')).then(r => r.json()),
    env.ASSETS.fetch(new Request(origin + '/questions-en.json')).then(r => r.json())
  ]);
  return { zh, en, version: 0 };
}
function validQuestions(list, subject) {
  if (!Array.isArray(list) || list.length < 10 || list.length > 5000) return false;
  const ids = new Set();
  for (const q of list) {
    if (!q || typeof q.id !== 'string' || !q.id || ids.has(q.id)) return false;
    ids.add(q.id);
    if (typeof q.word !== 'string' || !q.word.trim()) return false;
    if (typeof q.answer !== 'string' || !q.answer.trim()) return false;
    if (!Array.isArray(q.options) || q.options.length !== 3) return false;
    if (!q.options.every(o => typeof o === 'string' && o.trim())) return false;
    if (new Set(q.options).size !== 3 || !q.options.includes(q.answer)) return false;
    if (subject === 'zh' && (typeof q.sentence !== 'string' || !q.sentence.includes(q.word))) return false;
  }
  return true;
}
async function handleAdmin(request, env, url) {
  if (url.pathname === '/api/questions' && request.method === 'GET') {
    const bank = await loadQuestions(env, request);
    const cv = url.searchParams.get('v');
    if (cv !== null && Number(cv) === (bank.version || 0)) {
      return new Response(JSON.stringify({ unchanged: true, version: bank.version || 0 }), {
        headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' }
      });
    }
    return new Response(JSON.stringify(bank), {
      headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'public, max-age=60' }
    });
  }
  if (url.pathname === '/api/admin/status' && request.method === 'GET') {
    const auth = await loadAuth(env);
    return json({ setup: !!auth, loggedIn: auth ? await isAdmin(request, env) : false });
  }
  let body = {};
  if (request.method === 'POST' || request.method === 'PUT') {
    try { body = await request.json(); } catch { return json({ error: 'bad json' }, 400); }
  }
  if (url.pathname === '/api/admin/setup' && request.method === 'POST') {
    if (await loadAuth(env)) return json({ error: 'already set up' }, 409);
    const code = String(body.code || '').trim().toUpperCase();
    const password = String(body.password || '');
    if (!timingSafeEqual(await sha256(code), SETUP_CODE_SHA256)) { await audit(env, request, 'setup_failed', '设置码不对'); return json({ error: '设置码不对' }, 403); }
    if (password.length < 6) return json({ error: '密码至少 6 位' }, 400);
    const salt = hex(crypto.getRandomValues(new Uint8Array(16)).buffer);
    await env.LB_KV.put(ADMIN_AUTH_KEY, JSON.stringify({ salt, hash: await hashPassword(password, salt) }));
    await audit(env, request, 'setup', '首次设置管理员密码');
    const token = await createSession(env);
    return new Response(JSON.stringify({ ok: true }), {
      headers: { 'content-type': 'application/json', 'cache-control': 'no-store', 'set-cookie': sessionCookie(token, 7 * 24 * 3600) }
    });
  }
  if (url.pathname === '/api/admin/login' && request.method === 'POST') {
    const auth = await loadAuth(env);
    if (!auth) return json({ error: 'not set up' }, 409);
    const now = Date.now();
    const guard = await loginGuardGet(request);
    if (guard && guard.lockedUntil > now) {
      return json({ error: '登录失败次数太多，请 15 分钟后再试' }, 429);
    }
    const password = String(body.password || '');
    if (!timingSafeEqual(await hashPassword(password, auth.salt), auth.hash)) {
      const inWindow = guard && now - guard.firstAt < LOGIN_WINDOW_MS;
      const fails = (inWindow ? guard.fails : 0) + 1;
      const locked = fails >= LOGIN_FAIL_MAX;
      const lastAuditAt = inWindow ? (guard.lastAuditAt || 0) : 0;
      const shouldAudit = locked || now - lastAuditAt > 10 * 60 * 1000;
      await loginGuardPut(request, {
        fails, firstAt: inWindow ? guard.firstAt : now,
        lockedUntil: locked ? now + LOGIN_LOCK_MS : 0,
        lastAuditAt: shouldAudit ? now : lastAuditAt
      });
      if (shouldAudit) {
        await audit(env, request, locked ? 'login_locked' : 'login_failed',
          locked ? '登录失败 ' + fails + ' 次，已锁定 15 分钟' : '密码不对（同 IP 失败日志 10 分钟内合并）');
      }
      return json({ error: locked ? '登录失败次数太多，请 15 分钟后再试' : '密码不对' }, locked ? 429 : 403);
    }
    await loginGuardPut(request, { fails: 0, firstAt: now, lockedUntil: 0, lastAuditAt: 0 });
    await audit(env, request, 'login', '登录后台');
    const token = await createSession(env);
    return new Response(JSON.stringify({ ok: true }), {
      headers: { 'content-type': 'application/json', 'cache-control': 'no-store', 'set-cookie': sessionCookie(token, 7 * 24 * 3600) }
    });
  }
  if (!(await isAdmin(request, env))) return json({ error: 'unauthorized' }, 401);
  if (url.pathname === '/api/admin/logout' && request.method === 'POST') {
    const m = (request.headers.get('cookie') || '').match(/pvp_admin=([0-9a-f]{64})/);
    if (m) await env.LB_KV.delete('admin-session:' + m[1]);
    await audit(env, request, 'logout', '退出登录');
    return new Response(JSON.stringify({ ok: true }), {
      headers: { 'content-type': 'application/json', 'cache-control': 'no-store', 'set-cookie': sessionCookie('', 0) }
    });
  }
  if (url.pathname === '/api/admin/questions' && request.method === 'GET') {
    return json(await loadQuestions(env, request));
  }
  if (url.pathname === '/api/admin/questions' && request.method === 'PUT') {
    const subject = normSubject(body.subject);
    if (!validQuestions(body.questions, subject)) return json({ error: '题库格式不对：每题要有 3 个不重复选项且包含正确答案' }, 400);
    const bank = await loadQuestions(env, request);
    const oldCount = (bank[subject] || []).length;
    bank[subject] = body.questions;
    bank.version = (bank.version || 0) + 1;
    bank.updatedAt = new Date().toISOString();
    await env.LB_KV.put(QUESTIONS_KEY, JSON.stringify(bank));
    await audit(env, request, 'questions_save', (subject === 'en' ? '英语' : '语文') + '题库保存：' + oldCount + ' → ' + body.questions.length + ' 题，版本 ' + bank.version);
    return json({ ok: true, version: bank.version, count: body.questions.length });
  }

  /* 老师上传题库文件 + 要求，安安定时检查处理 */
  const SUBMISSIONS_KEY = 'submissions-v1';
  async function loadSubmissions(env) {
    const raw = await env.LB_KV.get(SUBMISSIONS_KEY);
    try { return raw ? JSON.parse(raw) : []; } catch { return []; }
  }
  if (url.pathname === '/api/admin/submissions' && request.method === 'GET') {
    return json({ submissions: await loadSubmissions(env) });
  }
  if (url.pathname === '/api/admin/submissions' && request.method === 'POST') {
    const filename = String(body.filename || '').slice(0, 120);
    const content = String(body.contentBase64 || '');
    if (!filename || !content) return json({ error: '请选择题库文件' }, 400);
    if (content.length > 11 * 1024 * 1024) return json({ error: '文件太大了，请控制在 8MB 以内' }, 413);
    const id = 'sub-' + Date.now().toString(36) + '-' + hex(crypto.getRandomValues(new Uint8Array(4)).buffer);
    const item = {
      id, filename, subject: normSubject(body.subject),
      requirements: String(body.requirements || '').slice(0, 2000),
      bank: String(body.bank || '').slice(0, 60),
      status: 'pending', createdAt: new Date().toISOString(),
      size: Math.round(content.length * 3 / 4), result: ''
    };
    await env.LB_KV.put('submission-file:' + id, content);
    const list = await loadSubmissions(env);
    list.unshift(item);
    await env.LB_KV.put(SUBMISSIONS_KEY, JSON.stringify(list.slice(0, 100)));
    await audit(env, request, 'submission_upload', '上传题库文件《' + filename + '》' + (item.bank ? '，题库名：' + item.bank : '') + '，学科：' + (item.subject === 'en' ? '英语' : '语文'));
    return json({ ok: true, submission: item });
  }
  const subFile = url.pathname.match(/^\/api\/admin\/submissions\/([\w-]+)\/file$/);
  if (subFile && request.method === 'GET') {
    const content = await env.LB_KV.get('submission-file:' + subFile[1]);
    if (!content) return json({ error: '文件不存在' }, 404);
    return json({ contentBase64: content });
  }
  const subStatus = url.pathname.match(/^\/api\/admin\/submissions\/([\w-]+)\/status$/);
  if (subStatus && request.method === 'POST') {
    const list = await loadSubmissions(env);
    const item = list.find(x => x.id === subStatus[1]);
    if (!item) return json({ error: '记录不存在' }, 404);
    item.status = ['pending', 'processing', 'done', 'failed'].includes(body.status) ? body.status : item.status;
    item.result = String(body.result || '').slice(0, 1000);
    item.updatedAt = new Date().toISOString();
    await env.LB_KV.put(SUBMISSIONS_KEY, JSON.stringify(list));
    await audit(env, request, 'submission_status', '题库文件《' + item.filename + '》状态 → ' + item.status + (item.result ? '：' + item.result : ''));
    return json({ ok: true, submission: item });
  }
  /* 老师批量导入线下汇总成绩：只新增、不覆盖；必须写来源，整批留痕，同一批不能重复导入 */
  const OFFLINE_IMPORTS_KEY = 'offline-imports-v1';
  async function loadOfflineImports(env) {
    const raw = await env.LB_KV.get(OFFLINE_IMPORTS_KEY);
    try { return raw ? JSON.parse(raw) : []; } catch { return []; }
  }
  if (url.pathname === '/api/admin/offline-imports' && request.method === 'GET') {
    const imports = await loadOfflineImports(env);
    return json({ imports: imports.map(({ rows, ...rest }) => rest) });
  }
  if (url.pathname === '/api/admin/offline-import' && request.method === 'POST') {
    const subject = normSubject(body.subject);
    const source = String(body.source || '').trim().slice(0, 200);
    const rowsIn = Array.isArray(body.rows) ? body.rows : [];
    const errors = [];
    if (source.length < 4) errors.push('来源说明至少写 4 个字（如：12月20日31班线下对局汇总）');
    if (!rowsIn.length || rowsIn.length > 500) errors.push('每批要导入 1–500 行');
    const intField = (v, label, line, min, max) => {
      if (v === '' || v === null || v === undefined) return 0;
      const n = Number(v);
      if (!Number.isInteger(n) || n < min || n > max) {
        errors.push('第 ' + line + ' 行：' + label + '要是 ' + min + '–' + max + ' 的整数');
        return 0;
      }
      return n;
    };
    const seen = new Set();
    const rows = rowsIn.map((r, i) => {
      const line = i + 1;
      const name = cleanName(r && r.name);
      const cls = normCls(r && r.cls);
      if (!name) errors.push('第 ' + line + ' 行：姓名不能为空');
      if (!cls) errors.push('第 ' + line + ' 行：班级要是 1–34');
      const k = keyOf(name, cls);
      if (name && cls && seen.has(k)) errors.push('第 ' + line + ' 行：' + cls + '班' + name + ' 在这一批里重复了，先合并成一行');
      seen.add(k);
      const games = intField(r && r.games, '场次', line, 1, 200);
      const wins = intField(r && r.wins, '胜场', line, 0, 200);
      const score = intField(r && r.score, '总分', line, 0, 200000);
      const right = intField(r && r.right, '答对', line, 0, 10000);
      const tries = intField(r && r.tries, '答题总数', line, 0, 10000);
      const bestCombo = intField(r && r.bestCombo, '最高连对', line, 0, 50);
      let fastestMs = null;
      const fastestSec = r && r.fastestSec;
      if (fastestSec !== '' && fastestSec !== null && fastestSec !== undefined) {
        const f = Number(fastestSec);
        if (!Number.isFinite(f) || f < 0 || f > 4) errors.push('第 ' + line + ' 行：最快一题要在 0–4 秒之间');
        else fastestMs = Math.round(f * 1000);
      }
      if (wins > games) errors.push('第 ' + line + ' 行：胜场不能比场次多');
      if (games && score > 1000 * games) errors.push('第 ' + line + ' 行：总分超过每场 1000 分的上限');
      if (games && tries > 50 * games) errors.push('第 ' + line + ' 行：答题总数超过每场 50 题的上限');
      if (right > tries) errors.push('第 ' + line + ' 行：答对不能比答题总数多');
      if (right && score > 20 * right) errors.push('第 ' + line + ' 行：总分超过答对题数能拿到的上限');
      if (right && bestCombo > right) errors.push('第 ' + line + ' 行：最高连对不能比答对总数多');
      return { name, cls, games, wins, score, right, tries, bestCombo, fastestMs };
    });
    if (errors.length) return json({ error: errors[0], errors: errors.slice(0, 20) }, 400);
    const batchHash = await sha256(JSON.stringify({ subject, source, rows }));
    const imports = await loadOfflineImports(env);
    const dup = imports.find(x => x.hash === batchHash);
    if (dup) return json({ error: '这一批已经导入过了（' + dup.at + '），不能重复导入' }, 409);
    const state = await load(env);
    const data = state.subjects[subject].data;
    for (const r of rows) {
      const k = keyOf(r.name, r.cls);
      const e = data[k] || { name: r.name, cls: r.cls, wins: 0, games: 0, score: 0, right: 0, tries: 0, fastestMs: null, bestCombo: 0, manualGames: 0, manualScore: 0 };
      e.games += r.games; e.wins += r.wins; e.score += r.score;
      e.right += r.right; e.tries += r.tries;
      e.bestCombo = Math.max(e.bestCombo || 0, r.bestCombo);
      if (r.fastestMs !== null && (e.fastestMs === null || e.fastestMs === undefined || r.fastestMs < e.fastestMs)) e.fastestMs = r.fastestMs;
      e.manualGames = (e.manualGames || 0) + r.games;
      e.manualScore = (e.manualScore || 0) + r.score;
      data[k] = e;
      rosterUpsert(state, r.name, r.cls);
    }
    const totals = rows.reduce((a, r) => ({ games: a.games + r.games, wins: a.wins + r.wins, score: a.score + r.score }), { games: 0, wins: 0, score: 0 });
    const batch = {
      id: 'imp-' + Date.now().toString(36) + '-' + batchHash.slice(0, 8),
      hash: batchHash, subject, source, rows,
      count: rows.length, totals, at: new Date().toISOString()
    };
    await save(env, state);
    imports.unshift(batch);
    await env.LB_KV.put(OFFLINE_IMPORTS_KEY, JSON.stringify(imports.slice(0, 100)));
    await audit(env, request, 'offline_import',
      (subject === 'en' ? '英语' : '语文') + '线下成绩导入 ' + rows.length + ' 人，共 ' + totals.games + ' 场/' + totals.wins + ' 胜/' + totals.score + ' 分；来源：' + source);
    return json({ ok: true, batchId: batch.id, imported: rows.length, totals });
  }
  if (url.pathname === '/api/admin/password' && request.method === 'POST') {
    const auth = await loadAuth(env);
    if (!timingSafeEqual(await hashPassword(String(body.oldPassword || ''), auth.salt), auth.hash)) {
      return json({ error: '旧密码不对' }, 403);
    }
    const password = String(body.newPassword || '');
    if (password.length < 6) return json({ error: '密码至少 6 位' }, 400);
    const salt = hex(crypto.getRandomValues(new Uint8Array(16)).buffer);
    await env.LB_KV.put(ADMIN_AUTH_KEY, JSON.stringify({ salt, hash: await hashPassword(password, salt) }));
    await audit(env, request, 'password_change', '修改管理员密码');
    return json({ ok: true });
  }
  if (url.pathname === '/api/admin/logs' && request.method === 'GET') {
    const raw = await env.LB_KV.get(ADMIN_LOG_KEY);
    let logs = [];
    try { logs = raw ? JSON.parse(raw) : []; } catch {}
    return json({ logs });
  }
  return json({ error: 'not found' }, 404);
}

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    if (url.pathname === '/admin' || url.pathname === '/admin/') {
      const res = await env.ASSETS.fetch(new Request(new URL('/admin.html', url), request));
      const headers = new Headers(res.headers);
      headers.set('cache-control', 'no-store');
      headers.set('x-robots-tag', 'noindex');
      return new Response(res.body, { status: res.status, headers });
    }
    if (!url.pathname.startsWith('/api/')) {
      const res = await env.ASSETS.fetch(request);
      if (url.pathname.startsWith('/audio/') && res.ok) {
        const headers = new Headers(res.headers);
        headers.set('cache-control', 'public, max-age=31536000, immutable');
        return new Response(res.body, { status: res.status, headers });
      }
      return res;
    }
    if (!env.LB_KV) return json({ error: 'KV not bound' }, 500);
    if (url.pathname === '/api/questions/manifest' && request.method === 'GET') {
      // 名单只缓存 10 秒，老师新题库上线后很快能看到
      return edgeCached(request, ctx, 10, async () => {
        const data = await loadQuestions(env, request);
        const banks = (await splitBanks(data)).map(({ questions, ...m }) => m);
        return json({ version: data.version || 0, banks });
      });
    }
    if (url.pathname === '/api/questions/bank' && request.method === 'GET') {
      return edgeCached(request, ctx, 60, async () => {
        const subject = normSubject(url.searchParams.get('subject'));
        const bank = url.searchParams.get('bank') || '';
        const h = url.searchParams.get('h') || '';
        const data = await loadQuestions(env, request);
        const found = (await splitBanks(data)).find(b => b.subject === subject && b.bank === bank);
        if (!found) return json({ error: 'bank not found' }, 404);
        return [json({ subject, bank, hash: found.hash, count: found.count,
                       questions: found.questions, stale: !!h && h !== found.hash }),
                h === found.hash ? 86400 : 60];
      });
    }
    if (url.pathname === '/api/questions' && request.method === 'GET' && !url.searchParams.has('v')) {
      return edgeCached(request, ctx, 60, () => handleAdmin(request, env, url));
    }
    if (url.pathname === '/api/questions' || url.pathname.startsWith('/api/admin/')) {
      return handleAdmin(request, env, url);
    }

    if (url.pathname === '/api/beta/leaderboard' && request.method === 'GET') {
      const raw = await env.LB_KV.get('beta-lb-v1');
      return json({ list: raw ? JSON.parse(raw) : [] });
    }
    if (url.pathname === '/api/beta/record' && request.method === 'POST') {
      let body; try { body = await request.json(); } catch { return json({ error: 'bad json' }, 400); }
      const name = String(body.name || '').slice(0, 12);
      const pairs = Math.min(999, Math.max(0, Number(body.pairs) || 0));
      const time = Math.min(9999, Math.max(0, Number(body.time) || 0));
      if (!name || !pairs || !time) return json({ error: 'bad record' }, 400);
      const raw = await env.LB_KV.get('beta-lb-v1');
      const list = raw ? JSON.parse(raw) : [];
      list.push({ name, mode: body.mode === 'dual' ? 'dual' : 'single', pairs, time, at: Date.now() });
      list.sort((a, b) => b.pairs - a.pairs || a.time - b.time);
      await env.LB_KV.put('beta-lb-v1', JSON.stringify(list.slice(0, 200)));
      return json({ ok: true });
    }
    if (url.pathname === '/api/leaderboard' && request.method === 'GET') {
      const subject = normSubject(url.searchParams.get('subject'));
      return json(view(await load(env), subject));
    }

    if (request.method !== 'POST') return json({ error: 'method not allowed' }, 405);
    let body;
    try { body = await request.json(); } catch { return json({ error: 'bad json' }, 400); }
    const subject = normSubject(body && body.subject);
    const state = await load(env);
    const data = state.subjects[subject].data;

    if (url.pathname === '/api/record') {
      const players = Array.isArray(body.players) ? body.players.slice(0, 2) : [];
      if (!players.length) return json({ error: 'no players' }, 400);
      for (const p of players) {
        const name = cleanName(p.name);
        if (!name) continue;
        const cls = normCls(p.cls);
        const k = keyOf(name, cls);
        const e = data[k] || { name, cls, wins: 0, games: 0, score: 0, right: 0, tries: 0, fastestMs: null, bestCombo: 0 };
        e.games += 1;
        e.score += num(p.score, 1000);
        e.right += num(p.right, 50);
        e.tries += num(p.tries, 50);
        e.bestCombo = Math.max(e.bestCombo, num(p.maxCombo, 50));
        const f = Number(p.fastestMs);
        if (Number.isFinite(f) && f >= 0 && f <= 4000 && (e.fastestMs === null || f < e.fastestMs)) {
          e.fastestMs = Math.round(f);
        }
        data[k] = e;
        rosterUpsert(state, name, cls);
      }
      /* winner 兼容旧版字符串与新版 {name,cls} */
      const w = body.winner;
      const wName = cleanName(typeof w === 'string' ? w : (w && w.name));
      const wCls = normCls(w && w.cls);
      if (wName) {
        const wk = keyOf(wName, wCls);
        if (data[wk]) data[wk].wins += 1;
        else {
          const hit = Object.values(data).find(e => e.name === wName);
          if (hit) hit.wins += 1;
        }
      }
      await save(env, state);
      return json(view(state, subject));
    }

    if (url.pathname === '/api/roster') {
      /* 限制：必须带合法班级、名单总量封顶、已存在不写 KV（防刷写额度/灌名单） */
      const name = cleanName(body.name);
      const cls = normCls(body.cls);
      if (!name || !cls) return json({ error: '姓名和班级（1–34）都要填' }, 400);
      const exists = state.roster.some(e => e.name === name && (e.cls || null) === cls);
      if (!exists) {
        if (state.roster.length >= 2500) return json({ error: '名单已满' }, 409);
        rosterUpsert(state, name, cls);
        await save(env, state);
      }
      return json(view(state, subject));
    }

    if (url.pathname === '/api/reset') {
      /* v2.1.1：清成绩必须有管理员会话（先在 /admin 登录），无会话直接拒绝、不动数据 */
      if (!(await isAdmin(request, env))) return json({ error: '需要先登录老师后台才能重置成绩' }, 401);
      /* 只清当前学科，另一科与共用名单保留 */
      state.subjects[subject].data = {};
      await save(env, state);
      await audit(env, request, 'reset_scores', '重置' + (subject === 'en' ? '英语' : '语文') + '云端成绩');
      return json(view(state, subject));
    }

    return json({ error: 'not found' }, 404);
  }
};
