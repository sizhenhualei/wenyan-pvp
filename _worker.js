// PVP竞技场 v2.0.1 · D1 数据层 + 性能优化（主页内嵌题库名单、后台增量下载、边缘缓存）（Cloudflare Pages advanced mode）
// 绑定: DB (D1)。接口与 KV 版完全兼容，前端 index/beta/admin 无需改动。
// 成绩用单条 UPSERT 原子累加，不再整份 state 读+写；无 KV 同 key 1次/秒与并发覆盖问题。
function json(obj, status = 200) {
  return new Response(JSON.stringify(obj), {
    status,
    headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' }
  });
}

/* ---------- v2.0.1 性能：边缘缓存 + 题库清单/单套增量接口（KV 零增量） ---------- */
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
const num = (v, max) => {
  const n = Number(v);
  return Number.isFinite(n) ? Math.max(0, Math.min(max, Math.round(n))) : 0;
};

/* ---------- 建表（与 migrations/0001_init.sql 一致，首次请求幂等执行） ---------- */
const SCHEMA = [
  `CREATE TABLE IF NOT EXISTS scores(
     subject TEXT NOT NULL, name TEXT NOT NULL, cls TEXT NOT NULL DEFAULT '',
     wins INTEGER NOT NULL DEFAULT 0, games INTEGER NOT NULL DEFAULT 0,
     score INTEGER NOT NULL DEFAULT 0, right INTEGER NOT NULL DEFAULT 0,
     tries INTEGER NOT NULL DEFAULT 0, fastest_ms INTEGER,
     best_combo INTEGER NOT NULL DEFAULT 0,
     manual_games INTEGER NOT NULL DEFAULT 0, manual_score INTEGER NOT NULL DEFAULT 0,
     PRIMARY KEY(subject, name, cls))`,
  `CREATE TABLE IF NOT EXISTS roster(
     name TEXT NOT NULL, cls TEXT NOT NULL DEFAULT '', PRIMARY KEY(name, cls))`,
  `CREATE TABLE IF NOT EXISTS beta_records(
     id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT NOT NULL, mode TEXT NOT NULL,
     pairs INTEGER NOT NULL, time REAL NOT NULL, at INTEGER NOT NULL)`,
  `CREATE TABLE IF NOT EXISTS questions(
     subject TEXT PRIMARY KEY, data TEXT NOT NULL)`,
  `CREATE TABLE IF NOT EXISTS meta(key TEXT PRIMARY KEY, value TEXT NOT NULL)`,
  `CREATE TABLE IF NOT EXISTS admin_auth(
     id INTEGER PRIMARY KEY CHECK(id=1), salt TEXT NOT NULL, hash TEXT NOT NULL)`,
  `CREATE TABLE IF NOT EXISTS admin_sessions(
     token TEXT PRIMARY KEY, expires_at INTEGER NOT NULL)`,
  `CREATE TABLE IF NOT EXISTS admin_log(
     id INTEGER PRIMARY KEY AUTOINCREMENT, at TEXT NOT NULL, action TEXT NOT NULL,
     detail TEXT NOT NULL DEFAULT '', ip TEXT NOT NULL DEFAULT '', ua TEXT NOT NULL DEFAULT '')`,
  `CREATE TABLE IF NOT EXISTS submissions(
     id TEXT PRIMARY KEY, filename TEXT NOT NULL, subject TEXT NOT NULL,
     requirements TEXT NOT NULL DEFAULT '', bank TEXT NOT NULL DEFAULT '',
     status TEXT NOT NULL DEFAULT 'pending', created_at TEXT NOT NULL,
     updated_at TEXT, size INTEGER NOT NULL DEFAULT 0, result TEXT NOT NULL DEFAULT '')`,
  // 上传文件 base64 分块存（D1 单行上限约 2MB，8MB 文件切 500KB 一块）
  `CREATE TABLE IF NOT EXISTS submission_chunks(
     id TEXT NOT NULL, idx INTEGER NOT NULL, data TEXT NOT NULL,
     PRIMARY KEY(id, idx))`,
  `CREATE TABLE IF NOT EXISTS offline_imports(
     id TEXT PRIMARY KEY, hash TEXT NOT NULL UNIQUE, subject TEXT NOT NULL,
     source TEXT NOT NULL, rows_json TEXT NOT NULL, count INTEGER NOT NULL,
     totals_json TEXT NOT NULL, at TEXT NOT NULL)`
];
let schemaReady = null;
function ensureSchema(env) {
  if (!schemaReady) {
    schemaReady = env.DB.batch(SCHEMA.map(sql => env.DB.prepare(sql)))
      .catch(e => { schemaReady = null; throw e; });
  }
  return schemaReady;
}

/* ---------- 榜单视图（与 KV 版返回结构一致） ---------- */
async function view(env, subject) {
  const [scoreRows, rosterRows] = await Promise.all([
    env.DB.prepare('SELECT * FROM scores WHERE subject=?').bind(subject).all(),
    env.DB.prepare('SELECT name, cls FROM roster').all()
  ]);
  const data = {};
  for (const r of scoreRows.results) {
    const cls = r.cls || null;
    data[r.name + '|' + (cls || '')] = {
      name: r.name, cls, wins: r.wins, games: r.games, score: r.score,
      right: r.right, tries: r.tries, fastestMs: r.fastest_ms,
      bestCombo: r.best_combo, manualGames: r.manual_games, manualScore: r.manual_score
    };
  }
  const roster = rosterRows.results.map(r => r.cls ? { name: r.name, cls: r.cls } : { name: r.name });
  return { subject, data, roster };
}
const rosterStmt = (env, name, cls) =>
  env.DB.prepare('INSERT OR IGNORE INTO roster(name, cls) VALUES(?,?)').bind(name, cls || '');

/* 一局成绩：单条 UPSERT 原子累加（games/score/right/tries 相加，best_combo 取大，fastest 取小） */
function recordStmt(env, subject, p) {
  const name = cleanName(p.name);
  if (!name) return null;
  const cls = normCls(p.cls) || '';
  const f = Number(p.fastestMs);
  const fastest = (Number.isFinite(f) && f >= 0 && f <= 4000) ? Math.round(f) : null;
  return env.DB.prepare(
    `INSERT INTO scores(subject,name,cls,wins,games,score,right,tries,fastest_ms,best_combo)
     VALUES(?,?,?,0,1,?,?,?,?,?)
     ON CONFLICT(subject,name,cls) DO UPDATE SET
       games=games+1, score=score+excluded.score, right=right+excluded.right,
       tries=tries+excluded.tries,
       best_combo=MAX(best_combo, excluded.best_combo),
       fastest_ms=CASE WHEN excluded.fastest_ms IS NULL THEN fastest_ms
                       WHEN fastest_ms IS NULL THEN excluded.fastest_ms
                       ELSE MIN(fastest_ms, excluded.fastest_ms) END`
  ).bind(subject, name, cls, num(p.score, 1000), num(p.right, 50), num(p.tries, 50),
         fastest, num(p.maxCombo, 50));
}

/* ---------- 老师后台 /admin ---------- */
// SETUP_CODE_SHA256 与线上版相同（一次性设置码哈希，迁移后已有管理员时不会用到）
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
async function audit(env, request, action, detail) {
  try {
    await env.DB.prepare('INSERT INTO admin_log(at,action,detail,ip,ua) VALUES(?,?,?,?,?)')
      .bind(new Date().toISOString(), action, String(detail || '').slice(0, 300),
            request.headers.get('cf-connecting-ip') || '',
            String(request.headers.get('user-agent') || '').slice(0, 120)).run();
  } catch {}
}
async function loadAuth(env) {
  return env.DB.prepare('SELECT salt, hash FROM admin_auth WHERE id=1').first();
}
async function createSession(env) {
  const token = hex(crypto.getRandomValues(new Uint8Array(32)).buffer);
  await env.DB.prepare('INSERT INTO admin_sessions(token, expires_at) VALUES(?,?)')
    .bind(token, Date.now() + 7 * 24 * 3600 * 1000).run();
  return token;
}
function sessionCookie(token, maxAge) {
  return 'pvp_admin=' + token + '; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=' + maxAge;
}
async function isAdmin(request, env) {
  const m = (request.headers.get('cookie') || '').match(/(?:^|;\s*)pvp_admin=([0-9a-f]{64})/);
  if (!m) return false;
  const row = await env.DB.prepare('SELECT expires_at FROM admin_sessions WHERE token=?').bind(m[1]).first();
  return !!row && row.expires_at > Date.now();
}
async function loadQuestions(env, request) {
  const rows = await env.DB.prepare('SELECT subject, data FROM questions').all();
  if (rows.results.length) {
    const bank = { version: 0 };
    for (const r of rows.results) { try { bank[r.subject] = JSON.parse(r.data); } catch {} }
    const meta = await env.DB.prepare("SELECT value FROM meta WHERE key='questions'").first();
    if (meta) { try { Object.assign(bank, JSON.parse(meta.value)); } catch {} }
    if (bank.zh && bank.en) return bank;
  }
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
const subView = r => ({
  id: r.id, filename: r.filename, subject: r.subject, requirements: r.requirements,
  bank: r.bank, status: r.status, createdAt: r.created_at,
  ...(r.updated_at ? { updatedAt: r.updated_at } : {}),
  size: r.size, result: r.result
});

async function handleAdmin(request, env, url) {
  if (url.pathname === '/api/questions' && request.method === 'GET') {
    const cv = url.searchParams.get('v');
    if (cv !== null) {
      // 先只读 meta 版本号，一致直接回 unchanged，不读题库全文
      const meta = await env.DB.prepare("SELECT value FROM meta WHERE key='questions'").first();
      let version = 0;
      if (meta) { try { version = JSON.parse(meta.value).version || 0; } catch {} }
      if (Number(cv) === version) {
        return new Response(JSON.stringify({ unchanged: true, version }), {
          headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' }
        });
      }
    }
    const bank = await loadQuestions(env, request);
    if (false) {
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
    await env.DB.prepare('INSERT INTO admin_auth(id,salt,hash) VALUES(1,?,?)')
      .bind(salt, await hashPassword(password, salt)).run();
    await audit(env, request, 'setup', '首次设置管理员密码');
    const token = await createSession(env);
    return new Response(JSON.stringify({ ok: true }), {
      headers: { 'content-type': 'application/json', 'cache-control': 'no-store', 'set-cookie': sessionCookie(token, 7 * 24 * 3600) }
    });
  }
  if (url.pathname === '/api/admin/login' && request.method === 'POST') {
    const auth = await loadAuth(env);
    if (!auth) return json({ error: 'not set up' }, 409);
    if (!timingSafeEqual(await hashPassword(String(body.password || ''), auth.salt), auth.hash)) {
      await audit(env, request, 'login_failed', '密码不对'); return json({ error: '密码不对' }, 403);
    }
    await audit(env, request, 'login', '登录后台');
    const token = await createSession(env);
    return new Response(JSON.stringify({ ok: true }), {
      headers: { 'content-type': 'application/json', 'cache-control': 'no-store', 'set-cookie': sessionCookie(token, 7 * 24 * 3600) }
    });
  }
  if (!(await isAdmin(request, env))) return json({ error: 'unauthorized' }, 401);
  if (url.pathname === '/api/admin/logout' && request.method === 'POST') {
    const m = (request.headers.get('cookie') || '').match(/pvp_admin=([0-9a-f]{64})/);
    if (m) await env.DB.prepare('DELETE FROM admin_sessions WHERE token=?').bind(m[1]).run();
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
    await env.DB.batch([
      env.DB.prepare('INSERT INTO questions(subject,data) VALUES(?,?) ON CONFLICT(subject) DO UPDATE SET data=excluded.data')
        .bind(subject, JSON.stringify(body.questions)),
      // 另一科也落库，避免之后只剩一科时回退种子
      env.DB.prepare('INSERT OR IGNORE INTO questions(subject,data) VALUES(?,?)')
        .bind(subject === 'en' ? 'zh' : 'en', JSON.stringify(bank[subject === 'en' ? 'zh' : 'en'] || [])),
      env.DB.prepare("INSERT INTO meta(key,value) VALUES('questions',?) ON CONFLICT(key) DO UPDATE SET value=excluded.value")
        .bind(JSON.stringify({ version: bank.version, updatedAt: bank.updatedAt }))
    ]);
    await audit(env, request, 'questions_save', (subject === 'en' ? '英语' : '语文') + '题库保存：' + oldCount + ' → ' + body.questions.length + ' 题，版本 ' + bank.version);
    return json({ ok: true, version: bank.version, count: body.questions.length });
  }
  if (url.pathname === '/api/admin/submissions' && request.method === 'GET') {
    const rows = await env.DB.prepare('SELECT * FROM submissions ORDER BY created_at DESC LIMIT 100').all();
    return json({ submissions: rows.results.map(subView) });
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
    const stmts = [env.DB.prepare(
      'INSERT INTO submissions(id,filename,subject,requirements,bank,status,created_at,size,result) VALUES(?,?,?,?,?,?,?,?,?)')
      .bind(id, filename, item.subject, item.requirements, item.bank, 'pending', item.createdAt, item.size, '')];
    for (let i = 0, idx = 0; i < content.length; i += 500000, idx++) {
      stmts.push(env.DB.prepare('INSERT INTO submission_chunks(id,idx,data) VALUES(?,?,?)')
        .bind(id, idx, content.slice(i, i + 500000)));
    }
    await env.DB.batch(stmts);
    await audit(env, request, 'submission_upload', '上传题库文件《' + filename + '》' + (item.bank ? '，题库名：' + item.bank : '') + '，学科：' + (item.subject === 'en' ? '英语' : '语文'));
    return json({ ok: true, submission: item });
  }
  const subFile = url.pathname.match(/^\/api\/admin\/submissions\/([\w-]+)\/file$/);
  if (subFile && request.method === 'GET') {
    const rows = await env.DB.prepare('SELECT data FROM submission_chunks WHERE id=? ORDER BY idx').bind(subFile[1]).all();
    if (!rows.results.length) return json({ error: '文件不存在' }, 404);
    return json({ contentBase64: rows.results.map(r => r.data).join('') });
  }
  const subStatus = url.pathname.match(/^\/api\/admin\/submissions\/([\w-]+)\/status$/);
  if (subStatus && request.method === 'POST') {
    const row = await env.DB.prepare('SELECT * FROM submissions WHERE id=?').bind(subStatus[1]).first();
    if (!row) return json({ error: '记录不存在' }, 404);
    const status = ['pending', 'processing', 'done', 'failed'].includes(body.status) ? body.status : row.status;
    const result = String(body.result || '').slice(0, 1000);
    const updatedAt = new Date().toISOString();
    await env.DB.prepare('UPDATE submissions SET status=?, result=?, updated_at=? WHERE id=?')
      .bind(status, result, updatedAt, subStatus[1]).run();
    await audit(env, request, 'submission_status', '题库文件《' + row.filename + '》状态 → ' + status + (result ? '：' + result : ''));
    return json({ ok: true, submission: { ...subView(row), status, result, updatedAt } });
  }
  if (url.pathname === '/api/admin/offline-imports' && request.method === 'GET') {
    const rows = await env.DB.prepare('SELECT * FROM offline_imports ORDER BY at DESC LIMIT 100').all();
    return json({ imports: rows.results.map(r => ({
      id: r.id, hash: r.hash, subject: r.subject, source: r.source,
      count: r.count, totals: JSON.parse(r.totals_json), at: r.at
    })) });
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
      const k = name + '|' + (cls || '');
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
    const dup = await env.DB.prepare('SELECT at FROM offline_imports WHERE hash=?').bind(batchHash).first();
    if (dup) return json({ error: '这一批已经导入过了（' + dup.at + '），不能重复导入' }, 409);
    const totals = rows.reduce((a, r) => ({ games: a.games + r.games, wins: a.wins + r.wins, score: a.score + r.score }), { games: 0, wins: 0, score: 0 });
    const batch = {
      id: 'imp-' + Date.now().toString(36) + '-' + batchHash.slice(0, 8),
      hash: batchHash, subject, source, rows,
      count: rows.length, totals, at: new Date().toISOString()
    };
    const stmts = [env.DB.prepare(
      'INSERT INTO offline_imports(id,hash,subject,source,rows_json,count,totals_json,at) VALUES(?,?,?,?,?,?,?,?)')
      .bind(batch.id, batchHash, subject, source, JSON.stringify(rows), rows.length, JSON.stringify(totals), batch.at)];
    for (const r of rows) {
      stmts.push(env.DB.prepare(
        `INSERT INTO scores(subject,name,cls,wins,games,score,right,tries,fastest_ms,best_combo,manual_games,manual_score)
         VALUES(?,?,?,?,?,?,?,?,?,?,?,?)
         ON CONFLICT(subject,name,cls) DO UPDATE SET
           wins=wins+excluded.wins, games=games+excluded.games, score=score+excluded.score,
           right=right+excluded.right, tries=tries+excluded.tries,
           best_combo=MAX(best_combo, excluded.best_combo),
           fastest_ms=CASE WHEN excluded.fastest_ms IS NULL THEN fastest_ms
                           WHEN fastest_ms IS NULL THEN excluded.fastest_ms
                           ELSE MIN(fastest_ms, excluded.fastest_ms) END,
           manual_games=manual_games+excluded.manual_games,
           manual_score=manual_score+excluded.manual_score`
      ).bind(subject, r.name, r.cls, r.wins, r.games, r.score, r.right, r.tries,
             r.fastestMs, r.bestCombo, r.games, r.score));
      stmts.push(rosterStmt(env, r.name, r.cls));
    }
    await env.DB.batch(stmts); // 整批一个事务：要么全进、要么全不进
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
    await env.DB.prepare('UPDATE admin_auth SET salt=?, hash=? WHERE id=1')
      .bind(salt, await hashPassword(password, salt)).run();
    await audit(env, request, 'password_change', '修改管理员密码');
    return json({ ok: true });
  }
  if (url.pathname === '/api/admin/logs' && request.method === 'GET') {
    const rows = await env.DB.prepare(
      'SELECT at, action, detail, ip, ua FROM admin_log ORDER BY id DESC LIMIT 500').all();
    return json({ logs: rows.results });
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
    if (!env.DB) return json({ error: 'D1 not bound' }, 500);
    await ensureSchema(env);
    if (url.pathname === '/api/questions/manifest' && request.method === 'GET') {
      return edgeCached(request, ctx, 60, async () => {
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
      return edgeCached(request, ctx, 15, async () => {
        const rows = await env.DB.prepare(
          'SELECT name, mode, pairs, time, at FROM beta_records ORDER BY pairs DESC, time ASC LIMIT 200').all();
        return json({ list: rows.results });
      });
    }
    if (url.pathname === '/api/beta/record' && request.method === 'POST') {
      let body; try { body = await request.json(); } catch { return json({ error: 'bad json' }, 400); }
      const name = String(body.name || '').slice(0, 12);
      const pairs = Math.min(999, Math.max(0, Number(body.pairs) || 0));
      const time = Math.min(9999, Math.max(0, Number(body.time) || 0));
      if (!name || !pairs || !time) return json({ error: 'bad record' }, 400);
      await env.DB.prepare('INSERT INTO beta_records(name,mode,pairs,time,at) VALUES(?,?,?,?,?)')
        .bind(name, body.mode === 'dual' ? 'dual' : 'single', pairs, time, Date.now()).run();
      return json({ ok: true });
    }
    if (url.pathname === '/api/leaderboard' && request.method === 'GET') {
      return edgeCached(request, ctx, 15, async () =>
        json(await view(env, normSubject(url.searchParams.get('subject')))));
    }
    if (request.method !== 'POST') return json({ error: 'method not allowed' }, 405);
    let body;
    try { body = await request.json(); } catch { return json({ error: 'bad json' }, 400); }
    const subject = normSubject(body && body.subject);

    if (url.pathname === '/api/record') {
      const players = Array.isArray(body.players) ? body.players.slice(0, 2) : [];
      if (!players.length) return json({ error: 'no players' }, 400);
      const stmts = [];
      for (const p of players) {
        const stmt = recordStmt(env, subject, p);
        if (stmt) { stmts.push(stmt); stmts.push(rosterStmt(env, cleanName(p.name), normCls(p.cls))); }
      }
      const w = body.winner;
      const wName = cleanName(typeof w === 'string' ? w : (w && w.name));
      const wCls = normCls(w && w.cls);
      if (wName && stmts.length) {
        // 先按姓名+班级精确加胜场；同名多班且没给班级时退回任意一班（兼容旧版）
        stmts.push(env.DB.prepare(
          `UPDATE scores SET wins=wins+1 WHERE rowid=
             (SELECT rowid FROM scores WHERE subject=? AND name=?
              ORDER BY (cls=?) DESC LIMIT 1)`
        ).bind(subject, wName, wCls || ''));
      }
      if (stmts.length) await env.DB.batch(stmts);
      return json(await view(env, subject));
    }
    if (url.pathname === '/api/roster') {
      const name = cleanName(body.name);
      if (name) await rosterStmt(env, name, normCls(body.cls)).run();
      return json(await view(env, subject));
    }
    if (url.pathname === '/api/reset') {
      await env.DB.prepare('DELETE FROM scores WHERE subject=?').bind(subject).run();
      return json(await view(env, subject));
    }
    return json({ error: 'not found' }, 404);
  }
};
