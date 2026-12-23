// PVP竞技场 · 云端排行榜 API（Cloudflare Pages advanced mode）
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
    { name: 'PBKDF2', salt: unhex(saltHex), iterations: 100000, hash: 'SHA-256' }, key, 256);
  return hex(bits);
}
function timingSafeEqual(a, b) {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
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
    if (!timingSafeEqual(await sha256(code), SETUP_CODE_SHA256)) return json({ error: '设置码不对' }, 403);
    if (password.length < 6) return json({ error: '密码至少 6 位' }, 400);
    const salt = hex(crypto.getRandomValues(new Uint8Array(16)).buffer);
    await env.LB_KV.put(ADMIN_AUTH_KEY, JSON.stringify({ salt, hash: await hashPassword(password, salt) }));
    const token = await createSession(env);
    return new Response(JSON.stringify({ ok: true }), {
      headers: { 'content-type': 'application/json', 'cache-control': 'no-store', 'set-cookie': sessionCookie(token, 7 * 24 * 3600) }
    });
  }
  if (url.pathname === '/api/admin/login' && request.method === 'POST') {
    const auth = await loadAuth(env);
    if (!auth) return json({ error: 'not set up' }, 409);
    const password = String(body.password || '');
    if (!timingSafeEqual(await hashPassword(password, auth.salt), auth.hash)) return json({ error: '密码不对' }, 403);
    const token = await createSession(env);
    return new Response(JSON.stringify({ ok: true }), {
      headers: { 'content-type': 'application/json', 'cache-control': 'no-store', 'set-cookie': sessionCookie(token, 7 * 24 * 3600) }
    });
  }
  if (!(await isAdmin(request, env))) return json({ error: 'unauthorized' }, 401);
  if (url.pathname === '/api/admin/logout' && request.method === 'POST') {
    const m = (request.headers.get('cookie') || '').match(/pvp_admin=([0-9a-f]{64})/);
    if (m) await env.LB_KV.delete('admin-session:' + m[1]);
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
    bank[subject] = body.questions;
    bank.version = (bank.version || 0) + 1;
    bank.updatedAt = new Date().toISOString();
    await env.LB_KV.put(QUESTIONS_KEY, JSON.stringify(bank));
    return json({ ok: true, version: bank.version, count: body.questions.length });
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
    return json({ ok: true });
  }
  return json({ error: 'not found' }, 404);
}

export default {
  async fetch(request, env) {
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
    if (url.pathname === '/api/questions' || url.pathname.startsWith('/api/admin/')) {
      return handleAdmin(request, env, url);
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
      const name = cleanName(body.name);
      if (name) {
        rosterUpsert(state, name, normCls(body.cls));
        await save(env, state);
      }
      return json(view(state, subject));
    }

    if (url.pathname === '/api/reset') {
      /* 只清当前学科，另一科与共用名单保留 */
      state.subjects[subject].data = {};
      await save(env, state);
      return json(view(state, subject));
    }

    return json({ error: 'not found' }, 404);
  }
};
