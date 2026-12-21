// 文言实词对战 · 云端排行榜 API（Cloudflare Pages advanced mode）
// KV binding: LB_KV；key: lb-v1 -> { data:{name:entry}, roster:[custom names] }
const KEY = 'lb-v1';

function json(obj, status = 200) {
  return new Response(JSON.stringify(obj), {
    status,
    headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' }
  });
}

async function load(env) {
  const raw = await env.LB_KV.get(KEY);
  if (!raw) return { data: {}, roster: [] };
  try {
    const v = JSON.parse(raw);
    return { data: v.data || {}, roster: Array.isArray(v.roster) ? v.roster : [] };
  } catch { return { data: {}, roster: [] }; }
}

async function save(env, state) {
  await env.LB_KV.put(KEY, JSON.stringify(state));
}

const cleanName = n => typeof n === 'string' ? n.trim().slice(0, 8) : '';
const num = (v, max) => {
  const n = Number(v);
  return Number.isFinite(n) ? Math.max(0, Math.min(max, Math.round(n))) : 0;
};

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    if (!url.pathname.startsWith('/api/')) return env.ASSETS.fetch(request);
    if (!env.LB_KV) return json({ error: 'KV not bound' }, 500);

    if (url.pathname === '/api/leaderboard' && request.method === 'GET') {
      return json(await load(env));
    }

    if (request.method !== 'POST') return json({ error: 'method not allowed' }, 405);
    let body;
    try { body = await request.json(); } catch { return json({ error: 'bad json' }, 400); }
    const state = await load(env);

    if (url.pathname === '/api/record') {
      const players = Array.isArray(body.players) ? body.players.slice(0, 2) : [];
      if (!players.length) return json({ error: 'no players' }, 400);
      for (const p of players) {
        const name = cleanName(p.name);
        if (!name) continue;
        const e = state.data[name] || { name, wins: 0, games: 0, score: 0, right: 0, tries: 0, fastestMs: null, bestCombo: 0 };
        e.games += 1;
        e.score += num(p.score, 1000);
        e.right += num(p.right, 50);
        e.tries += num(p.tries, 50);
        e.bestCombo = Math.max(e.bestCombo, num(p.maxCombo, 50));
        const f = Number(p.fastestMs);
        if (Number.isFinite(f) && f >= 0 && f <= 4000 && (e.fastestMs === null || f < e.fastestMs)) {
          e.fastestMs = Math.round(f);
        }
        state.data[name] = e;
        if (!state.roster.includes(name)) state.roster.push(name);
      }
      const winner = cleanName(body.winner);
      if (winner && state.data[winner]) state.data[winner].wins += 1;
      await save(env, state);
      return json(state);
    }

    if (url.pathname === '/api/roster') {
      const name = cleanName(body.name);
      if (name && !state.roster.includes(name)) {
        state.roster.push(name);
        await save(env, state);
      }
      return json(state);
    }

    if (url.pathname === '/api/reset') {
      const fresh = { data: {}, roster: state.roster };
      await save(env, fresh);
      return json(fresh);
    }

    return json({ error: 'not found' }, 404);
  }
};
