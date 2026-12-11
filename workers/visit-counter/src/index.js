// osep-judge累計造訪次數計數器：POST /hit 讓計數器+1，回傳目前總數；GET /count 只讀。
// 單純統計用途，不做去重、不記錄任何個人資訊，只有一個固定key累加。
//
// 2026-12-11起計數改存D1（原本存KV）：KV免費方案每天只有1,000次寫入，每開一次osep-judge
// 頁面就寫一次KV，12/7、12/8上課日超過額度，連帶讓同一個Cloudflare帳號底下其他用KV的
// Worker（Bebras、BlocklyYdws）也寫不進去。D1免費方案每天10萬次寫入，而且
// `UPDATE ... SET n = n + 1` 是原子操作，不會像KV的get-then-put那樣在併發時漏算。
//
// 搬家方式：D1還沒有這一列時，第一次請求會讀KV舊值當起點寫進D1（INSERT ... ON CONFLICT
// DO NOTHING，併發時只會有一個成功），之後就只用D1，不再寫KV。KV綁定只為了這次搬家保留
// 唯讀用途，確認D1數字正確後可以從wrangler.toml拿掉。

const COUNTER_KEY = 'total';

function corsHeaders(origin, allowedOrigins) {
  const allowOrigin = allowedOrigins.includes(origin) ? origin : allowedOrigins[0];
  return {
    'Access-Control-Allow-Origin': allowOrigin,
    'Access-Control-Allow-Methods': 'POST, GET, OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type',
    Vary: 'Origin',
  };
}

function jsonResponse(body, status, headers) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json; charset=utf-8', ...headers },
  });
}

function parseAllowedOrigins(env) {
  return (env.ALLOWED_ORIGINS || '')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
}

// KV裡的舊累計值（只讀，搬家用）。沒有KV綁定或讀不到時當作0。
async function readLegacyKvCount(env) {
  if (!env.VISIT_COUNTER) return 0;
  return parseInt((await env.VISIT_COUNTER.get(COUNTER_KEY)) || '0', 10) || 0;
}

async function ensureSeeded(env) {
  const legacy = await readLegacyKvCount(env);
  await env.COUNTER_DB.prepare('INSERT INTO counter (k, n) VALUES (?, ?) ON CONFLICT(k) DO NOTHING')
    .bind(COUNTER_KEY, legacy)
    .run();
}

async function incrementCount(env) {
  const stmt = env.COUNTER_DB.prepare('UPDATE counter SET n = n + 1 WHERE k = ? RETURNING n').bind(COUNTER_KEY);
  let row = await stmt.first();
  if (!row) {
    await ensureSeeded(env);
    row = await stmt.first();
  }
  return row ? row.n : 0;
}

async function readCount(env) {
  const row = await env.COUNTER_DB.prepare('SELECT n FROM counter WHERE k = ?').bind(COUNTER_KEY).first();
  return row ? row.n : readLegacyKvCount(env);
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    const origin = request.headers.get('Origin') || '';
    const allowedOrigins = parseAllowedOrigins(env);
    const headers = corsHeaders(origin, allowedOrigins);

    if (request.method === 'OPTIONS') {
      return new Response(null, { status: 204, headers });
    }

    if (url.pathname === '/hit' && (request.method === 'POST' || request.method === 'GET')) {
      return jsonResponse({ count: await incrementCount(env) }, 200, headers);
    }

    if (url.pathname === '/count' && request.method === 'GET') {
      return jsonResponse({ count: await readCount(env) }, 200, headers);
    }

    return jsonResponse({ error: 'not found' }, 404, headers);
  },
};
