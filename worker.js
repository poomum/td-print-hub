// TD Print Hub — เซิร์ฟเวอร์กลางบน Cloudflare Workers (ฐานข้อมูล + ล็อกอิน + LINE)
// D1 (DB) เก็บข้อมูล · KV (FILES) เก็บไฟล์ที่อัปโหลด · ตารางสร้างให้เองครั้งแรก
// ความลับใส่ใน Cloudflare > Settings > Variables and Secrets เท่านั้น:
//   SETUP_KEY, LINE_CHANNEL_SECRET, LINE_CHANNEL_ACCESS_TOKEN

const SESSION_HOURS = 12;
const MAX_FILE = 25 * 1024 * 1024; // ขีดจำกัดของ KV
const TRASH_DAYS = 30; // ของในถังขยะลบถาวรเองเมื่อครบกำหนด
const LOW = 30;    // เตือนเมื่อแบต <= 30%
const REARM = 50;  // ชาร์จเกิน 50% แล้วจึงเตือนรอบใหม่ได้
const DOC_KEY = /^(project:|roi:)[\w.-]{1,80}$|^prefs$|^logo$/;
const FILE_ID = /^[\w.-]{1,80}$/;

const enc = new TextEncoder();
const hex = (b) => [...new Uint8Array(b)].map((x) => x.toString(16).padStart(2, '0')).join('');
const random = (n) => hex(crypto.getRandomValues(new Uint8Array(n)));
const sha256 = async (s) => hex(await crypto.subtle.digest('SHA-256', enc.encode(s)));
async function hmac(secret, message) {
  const key = await crypto.subtle.importKey('raw', enc.encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  return crypto.subtle.sign('HMAC', key, enc.encode(message));
}
// เทียบแบบใช้เวลาเท่ากันทุกครั้ง กันการเดาทีละตัวอักษร
function safeEqual(a, b) {
  a = String(a); b = String(b);
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}
class HttpError extends Error { constructor(status, code) { super(code); this.status = status; } }
const need = (ok, status, code) => { if (!ok) throw new HttpError(status, code); };

/* ---------- ฐานข้อมูล ---------- */
let schemaReady = null;
function ensureSchema(env) {
  schemaReady ??= env.DB.batch([
    'CREATE TABLE IF NOT EXISTS config (key TEXT PRIMARY KEY, value TEXT NOT NULL)',
    'CREATE TABLE IF NOT EXISTS docs (key TEXT PRIMARY KEY, value TEXT NOT NULL, rev INTEGER NOT NULL, updated INTEGER NOT NULL)',
    'CREATE TABLE IF NOT EXISTS events (id TEXT PRIMARY KEY, ts TEXT NOT NULL, project_id TEXT NOT NULL, region TEXT NOT NULL, country TEXT, event TEXT NOT NULL, source TEXT, version_id TEXT, deleted INTEGER)',
    'CREATE TABLE IF NOT EXISTS visits (id TEXT PRIMARY KEY, ts INTEGER NOT NULL, project_id TEXT NOT NULL, version_id TEXT NOT NULL, source TEXT, country TEXT, region TEXT, len INTEGER, seen TEXT, pauses TEXT, clicks TEXT, secs INTEGER)',
    'CREATE INDEX IF NOT EXISTS visits_ts ON visits (ts)',
    'CREATE TABLE IF NOT EXISTS trash (id TEXT PRIMARY KEY, kind TEXT NOT NULL, name TEXT, detail TEXT, size INTEGER, data TEXT NOT NULL, at INTEGER NOT NULL)',
    'CREATE TABLE IF NOT EXISTS sessions (hash TEXT PRIMARY KEY, role TEXT NOT NULL, expires INTEGER NOT NULL)',
    'CREATE TABLE IF NOT EXISTS attempts (ip TEXT PRIMARY KEY, n INTEGER NOT NULL, reset INTEGER NOT NULL)',
    'CREATE TABLE IF NOT EXISTS devices (id TEXT PRIMARY KEY, user_id TEXT UNIQUE NOT NULL, battery INTEGER, ts INTEGER, alerted INTEGER NOT NULL DEFAULT 0)'
  ].map((sql) => env.DB.prepare(sql)))
    // ฐานข้อมูลที่ติดตั้งจากรุ่นก่อนยังไม่มีสองช่องนี้
    .then(async () => { for (const c of ['version_id TEXT', 'deleted INTEGER']) await env.DB.prepare(`ALTER TABLE events ADD COLUMN ${c}`).run().catch(() => {}); })
    .catch((e) => { schemaReady = null; throw e; });
  return schemaReady;
}
async function getConfig(env) {
  const { results } = await env.DB.prepare('SELECT key, value FROM config').all();
  return Object.fromEntries(results.map((r) => [r.key, r.value]));
}
const setConfig = (env, key, value) => env.DB.prepare('INSERT INTO config (key, value) VALUES (?1, ?2) ON CONFLICT(key) DO UPDATE SET value = ?2').bind(key, value);

/* ---------- ล็อกอิน ---------- */
// ใส่รหัสผิดเกิน 10 ครั้งใน 15 นาที ต้องรอ
async function throttle(env, ip) {
  const now = Date.now();
  const row = await env.DB.prepare(`INSERT INTO attempts (ip, n, reset) VALUES (?1, 1, ?2)
    ON CONFLICT(ip) DO UPDATE SET n = CASE WHEN reset < ?3 THEN 1 ELSE n + 1 END, reset = CASE WHEN reset < ?3 THEN ?2 ELSE reset END
    RETURNING n`).bind(ip, now + 15 * 60000, now).first();
  need(row.n <= 10, 429, 'too_many');
}
const forgive = (env, ip) => env.DB.prepare('DELETE FROM attempts WHERE ip = ? OR reset < ?').bind(ip, Date.now()).run();

async function openSession(env, role) {
  const token = random(32);
  await env.DB.batch([
    env.DB.prepare('DELETE FROM sessions WHERE expires < ?').bind(Date.now()),
    env.DB.prepare('INSERT INTO sessions (hash, role, expires) VALUES (?, ?, ?)').bind(await sha256(token), role, Date.now() + SESSION_HOURS * 3600000)
  ]);
  return { token, role };
}
async function auth(request, env, role) {
  const token = (request.headers.get('authorization') || '').replace(/^Bearer /, '');
  need(/^[0-9a-f]{64}$/.test(token), 401, 'login');
  const hash = await sha256(token);
  const s = await env.DB.prepare('SELECT role FROM sessions WHERE hash = ? AND expires > ?').bind(hash, Date.now()).first();
  need(s, 401, 'login');
  need(role !== 'admin' || s.role === 'admin', 403, 'admin_only');
  return { role: s.role, hash };
}
// เบราว์เซอร์ส่งรหัสที่ผ่าน PBKDF2 แล้ว เซิร์ฟเวอร์จึงไม่เคยเห็นรหัสจริง
const isProof = (p) => typeof p === 'string' && /^[0-9a-f]{64}$/.test(p);

/* ---------- LINE ---------- */
async function lineApi(env, path, payload, retryKey) {
  const res = await fetch(`${env.LINE_API || 'https://api.line.me'}/v2/bot/${path}`, {
    method: payload ? 'POST' : 'GET',
    headers: {
      authorization: `Bearer ${env.LINE_CHANNEL_ACCESS_TOKEN}`,
      ...(payload ? { 'content-type': 'application/json' } : {}),
      ...(retryKey ? { 'x-line-retry-key': retryKey } : {})
    },
    body: payload ? JSON.stringify(payload) : undefined
  });
  if (!res.ok) { console.error('LINE', path, res.status, await res.text()); return null; }
  return res.json().catch(() => ({}));
}
const text = (t) => [{ type: 'text', text: t }];
const deviceKey = async (master, id) => hex(await hmac(master, `device:${id}`));
const pairCode = async (master, id) => `${id}-${hex(await hmac(master, `pair:${id}`)).slice(0, 10).toUpperCase()}`;

const HELP = 'พิมพ์ได้ดังนี้\n• สถานะ — ดูแบตล่าสุด\n• ผูก รหัส — ผูกน้องกับ LINE นี้ (รหัสอยู่ในการ์ดคู่มือ)\n• ยกเลิก — เลิกผูกและลบข้อมูล';

async function lineAnswer(env, userId, raw) {
  const msg = raw.trim();
  const mine = () => env.DB.prepare('SELECT * FROM devices WHERE user_id = ?').bind(userId).first();
  const code = msg.match(/^(?:ผูก|pair)\s+([0-9A-F]{12})-([0-9A-F]{10})$/i);
  if (code) {
    const id = code[1].toUpperCase(), { master } = await getConfig(env);
    if (!master || !safeEqual(`${id}-${code[2].toUpperCase()}`, await pairCode(master, id))) return 'รหัสไม่ถูกต้อง ลองดูที่การ์ดคู่มืออีกครั้ง';
    const old = await env.DB.prepare('SELECT user_id FROM devices WHERE id = ?').bind(id).first();
    if (old && old.user_id !== userId) return 'น้องตัวนี้ผูกกับ LINE อื่นอยู่ ให้เจ้าของเดิมพิมพ์ "ยกเลิก" ก่อน';
    if (!old) await env.DB.batch([
      env.DB.prepare('DELETE FROM devices WHERE user_id = ?').bind(userId),
      env.DB.prepare('INSERT INTO devices (id, user_id) VALUES (?, ?)').bind(id, userId)
    ]);
    return 'ผูกน้องเรียบร้อย ถ้าแบตเหลือน้อยจะเตือนที่นี่';
  }
  if (/^(สถานะ|status)$/i.test(msg)) {
    const d = await mine();
    if (!d) return `ยังไม่ได้ผูกน้องกับ LINE นี้\n\n${HELP}`;
    if (d.battery === null) return 'ผูกแล้ว แต่น้องยังไม่เคยส่งข้อมูลมา ลองเปิดน้องใกล้ Wi-Fi ที่ตั้งไว้';
    return `แบต ${d.battery}%\nอัปเดตเมื่อ ${new Date(d.ts).toLocaleString('th-TH', { timeZone: 'Asia/Bangkok', dateStyle: 'medium', timeStyle: 'short' })}`;
  }
  if (/^(ยกเลิก|unlink)$/i.test(msg)) {
    const r = await env.DB.prepare('DELETE FROM devices WHERE user_id = ?').bind(userId).run();
    return r.meta.changes ? 'เลิกผูกและลบข้อมูลแล้ว' : 'LINE นี้ยังไม่ได้ผูกกับน้องตัวไหน';
  }
  if (/^(ช่วย|help|เมนู)$/i.test(msg)) return HELP;
  return null; // ข้อความอื่นปล่อยให้แอดมินร้านตอบเอง
}
async function lineEvent(env, ev) {
  const userId = ev.source?.userId;
  if (!userId || ev.source.type !== 'user') return;
  if (ev.type === 'unfollow') { await env.DB.prepare('DELETE FROM devices WHERE user_id = ?').bind(userId).run(); return; }
  let reply = null;
  if (ev.type === 'follow') reply = `สวัสดีจาก TD Print\n\n${HELP}`;
  else if (ev.type === 'message' && ev.message?.type === 'text') reply = await lineAnswer(env, userId, ev.message.text);
  if (reply && ev.replyToken) await lineApi(env, 'message/reply', { replyToken: ev.replyToken, messages: text(reply) });
}
async function webhook(request, env, ctx) {
  need(env.LINE_CHANNEL_SECRET && env.LINE_CHANNEL_ACCESS_TOKEN, 503, 'line_not_configured');
  const raw = await request.text(); // ต้องตรวจจากข้อความดิบ ห้ามแปลงก่อน
  const sign = btoa(String.fromCharCode(...new Uint8Array(await hmac(env.LINE_CHANNEL_SECRET, raw))));
  need(safeEqual(request.headers.get('x-line-signature') || '', sign), 401, 'bad_signature');
  const { events = [] } = JSON.parse(raw);
  ctx.waitUntil(Promise.allSettled(events.map((ev) => lineEvent(env, ev))).then((all) => all.forEach((r) => r.status === 'rejected' && console.error(r.reason))));
  return new Response('ok');
}
async function battery(request, env) {
  const id = (request.headers.get('x-device-id') || '').toUpperCase();
  const { master } = await getConfig(env);
  need(master && /^[0-9A-F]{12}$/.test(id) && safeEqual((request.headers.get('x-device-key') || '').toLowerCase(), await deviceKey(master, id)), 401, 'bad_device_key');
  const pct = (await request.json().catch(() => null))?.battery;
  need(Number.isInteger(pct) && pct >= 0 && pct <= 100, 400, 'bad_battery');
  const d = await env.DB.prepare('SELECT * FROM devices WHERE id = ?').bind(id).first();
  if (!d) return Response.json({ ok: true, linked: false });
  let alerted = d.alerted && pct <= REARM ? 1 : 0, sent = false;
  if (pct <= LOW && !alerted && env.LINE_CHANNEL_ACCESS_TOKEN) {
    sent = !!(await lineApi(env, 'message/push', { to: d.user_id, messages: text(`น้องแบตเหลือ ${pct}% ชาร์จให้น้องหน่อยนะ`) }, crypto.randomUUID()));
    alerted = sent ? 1 : 0; // ส่งไม่สำเร็จจะลองใหม่รอบหน้า
  }
  await env.DB.prepare('UPDATE devices SET battery = ?, ts = ?, alerted = ? WHERE id = ?').bind(pct, Date.now(), alerted, id).run();
  return Response.json({ ok: true, linked: true, sent });
}

/* ---------- หน้าลูกค้า: เก็บความสนใจอัตโนมัติ ---------- */
const MIDDLE_EAST = new Set('AE SA QA KW BH OM YE IQ IR IL PS JO LB SY TR CY GE AM AZ'.split(' '));
function regionOf(cf) {
  const { country = '', continent = '' } = cf || {};
  if (continent === 'EU') return 'Europe';
  if (continent === 'NA' || continent === 'SA') return 'Americas';
  if (continent === 'OC' || (continent === 'AS' && !MIDDLE_EAST.has(country))) return 'APAC';
  return 'Other';
}
async function getPage(env, pid, vid) {
  need(DOC_KEY.test(`project:${pid}`), 404, 'not_found');
  const row = await env.DB.prepare('SELECT value FROM docs WHERE key = ?').bind(`project:${pid}`).first();
  const project = row && JSON.parse(row.value), version = project?.versions?.find((v) => v.id === vid);
  need(version?.page?.on, 404, 'not_found');
  return { project, version, page: version.page };
}
const recent = new Map(); // กันยิงซ้ำถี่ๆ จาก IP เดียว (จำในหน่วยความจำ ไม่บันทึก)
async function track(request, env) {
  const ip = request.headers.get('cf-connecting-ip') || 'local', minute = Math.floor(Date.now() / 60000);
  if (recent.size > 5000) recent.clear();
  const hit = recent.get(ip);
  const n = hit?.minute === minute ? hit.n + 1 : 1;
  recent.set(ip, { minute, n });
  need(n <= 60, 429, 'too_many');
  if (/bot|crawl|spider|preview|facebookexternalhit/i.test(request.headers.get('user-agent') || '')) return new Response(null, { status: 204 });
  const raw = await request.text();
  need(raw.length <= 4000, 413, 'too_large');
  let b; try { b = JSON.parse(raw); } catch { throw new HttpError(400, 'bad_json'); }
  need(b && /^[0-9a-f]{32}$/.test(b.id), 400, 'bad_input');
  await getPage(env, String(b.p), String(b.v)); // รับเฉพาะหน้าที่เปิดอยู่จริง
  const int = (x, max) => Math.min(max, Math.max(0, Math.floor(Number(x) || 0)));
  const len = int(b.len, 600), seen = /^[01]*$/.test(b.seen) ? String(b.seen).slice(0, len) : '';
  const pauses = (Array.isArray(b.pauses) ? b.pauses : []).slice(0, 30).map((x) => int(x, 600));
  const clicks = { play: int(b.clicks?.play, 99), order: int(b.clicks?.order, 99), manual: int(b.clicks?.manual, 99) };
  const src = String(b.s || '').toLowerCase().replace(/[^a-z0-9_-]/g, '').slice(0, 20) || 'direct';
  const country = /^[A-Z]{2}$/.test(request.cf?.country || '') ? request.cf.country : 'XX', region = regionOf(request.cf);
  const now = Date.now(), ts = new Date(now).toISOString();
  const event = (kind, name) => env.DB.prepare('INSERT OR IGNORE INTO events (id, ts, project_id, region, country, event, source, version_id) VALUES (?, ?, ?, ?, ?, ?, ?, ?)')
    .bind(`${b.id}-${kind}`, ts, b.p, region, country, name, `auto-${src}`, b.v);
  await env.DB.batch([
    env.DB.prepare(`INSERT INTO visits (id, ts, project_id, version_id, source, country, region, len, seen, pauses, clicks, secs) VALUES (?1,?2,?3,?4,?5,?6,?7,?8,?9,?10,?11,?12)
      ON CONFLICT(id) DO UPDATE SET len = ?8, seen = ?9, pauses = ?10, clicks = ?11, secs = ?12 WHERE ?12 >= secs AND project_id = ?3 AND version_id = ?4`)
      .bind(b.id, now, b.p, b.v, src, country, region, len, seen, JSON.stringify(pauses), JSON.stringify(clicks), int(b.secs, 86400)),
    event('v', 'view'), ...(clicks.manual ? [event('d', 'download')] : []), ...(clicks.order ? [event('o', 'preorder_interest')] : [])
  ]);
  return new Response(null, { status: 204 });
}
async function getVisits(env, days, limit) {
  const { results } = await env.DB.prepare(`SELECT ts, project_id AS projectId, version_id AS versionId, source, country, region, len, seen, pauses, clicks, secs
    FROM visits WHERE ts > ? ORDER BY ts DESC LIMIT ?`).bind(Date.now() - days * 86400000, limit).all();
  return results.map((r) => ({ ...r, pauses: JSON.parse(r.pauses || '[]'), clicks: JSON.parse(r.clicks || '{}') }));
}
// iPhone ต้องการ Range จึงจะเล่นคลิปได้
async function media(request, env, path) {
  const [, , pid, vid, kind] = path.split('/').map(decodeURIComponent);
  const { version, page } = await getPage(env, pid, vid);
  need(kind === 'video' || kind === 'manual', 404, 'not_found');
  const file = (version.files || []).find((f) => f.id === page[kind]), data = file && await env.FILES.get(file.id, 'arrayBuffer');
  need(data, 404, 'not_found');
  const size = data.byteLength;
  const headers = { 'accept-ranges': 'bytes', 'cache-control': 'public, max-age=3600', 'x-content-type-options': 'nosniff',
    'content-type': kind === 'video' ? 'video/mp4' : /\.pdf$/i.test(file.name) ? 'application/pdf' : 'application/octet-stream' };
  const m = (request.headers.get('range') || '').match(/^bytes=(\d*)-(\d*)$/);
  if (!m || (!m[1] && !m[2])) return new Response(data, { headers });
  const start = m[1] ? Number(m[1]) : Math.max(0, size - Number(m[2])), end = m[1] && m[2] ? Math.min(size - 1, Number(m[2])) : size - 1;
  if (start > end) return new Response(null, { status: 416, headers: { 'content-range': `bytes */${size}` } });
  return new Response(data.slice(start, end + 1), { status: 206, headers: { ...headers, 'content-range': `bytes ${start}-${end}/${size}` } });
}

/* ---------- ถังขยะ ---------- */
const fileSize = (files) => (files || []).reduce((n, f) => n + (Number(f.size) || 0), 0);
function findRemoved(old, now) {
  const item = (kind, name, detail, size, data) => { const json = JSON.stringify(data); return { id: random(8), kind, name, detail, size: size + json.length, data: json }; };
  if (!now) return [item('project', old.name, `${old.versions?.length || 0} เวอร์ชัน`, (old.versions || []).reduce((n, v) => n + fileSize(v.files), 0), old)];
  const out = [], kept = new Set((now.versions || []).flatMap((v) => (v.files || []).map((f) => f.id)));
  for (const v of old.versions || []) {
    const next = (now.versions || []).find((x) => x.id === v.id);
    if (!next) out.push(item('version', v.name, old.name, fileSize(v.files), { pid: old.id, version: v }));
    else for (const f of v.files || []) if (!f.seeded && !kept.has(f.id)) out.push(item('file', f.name, `${old.name} · ${v.name}`, Number(f.size) || 0, { pid: old.id, vid: v.id, file: f }));
  }
  return out;
}
async function restore(env, id) {
  if (id.startsWith('events:')) { await env.DB.prepare('UPDATE events SET deleted = NULL WHERE deleted = ?').bind(Number(id.slice(7))).run(); return null; }
  const t = await env.DB.prepare('SELECT kind, data FROM trash WHERE id = ?').bind(id).first();
  if (!t) return 'not_found';
  const d = JSON.parse(t.data), pid = t.kind === 'project' ? d.id : d.pid, key = `project:${pid}`;
  const drop = env.DB.prepare('DELETE FROM trash WHERE id = ? AND changes() > 0').bind(id); // ลบออกจากถังเมื่อใส่กลับสำเร็จเท่านั้น
  let put;
  if (t.kind === 'project') put = env.DB.prepare('INSERT OR IGNORE INTO docs (key, value, rev, updated) VALUES (?, ?, 1, ?)').bind(key, t.data, Date.now());
  else {
    const row = await env.DB.prepare('SELECT value, rev FROM docs WHERE key = ?').bind(key).first();
    if (!row) return 'parent_gone';
    const p = JSON.parse(row.value);
    if (t.kind === 'version') { if (!p.versions.some((v) => v.id === d.version.id)) p.versions.push(d.version); }
    else {
      const v = p.versions.find((x) => x.id === d.vid);
      if (!v) return 'parent_gone';
      v.files = [...(v.files || []).filter((f) => f.id !== d.file.id), d.file];
    }
    put = env.DB.prepare('UPDATE docs SET value = ?, rev = rev + 1, updated = ? WHERE key = ? AND rev = ?').bind(JSON.stringify(p), Date.now(), key, row.rev);
  }
  const [r] = await env.DB.batch([put, drop]);
  return r.meta.changes ? null : 'exists';
}
async function purge(env, ids) {
  const list = JSON.stringify(ids);
  const { results } = await env.DB.prepare('SELECT data FROM trash WHERE id IN (SELECT value FROM json_each(?))').bind(list).all();
  const files = results.flatMap(({ data }) => {
    const d = JSON.parse(data);
    return d.file ? [d.file] : (d.version ? [d.version] : d.versions || []).flatMap((v) => v.files || []);
  }).map((f) => f.id).filter((x) => FILE_ID.test(x));
  if (files.length) {
    // ลบไฟล์จริงเฉพาะที่ไม่มีโปรเจกต์หรือของในถังขยะอื่นใช้อยู่
    const free = await env.DB.prepare(`SELECT DISTINCT j.value AS id FROM json_each(?1) j WHERE NOT EXISTS (SELECT 1 FROM docs WHERE instr(docs.value, j.value) > 0)
      AND NOT EXISTS (SELECT 1 FROM trash WHERE instr(trash.data, j.value) > 0 AND trash.id NOT IN (SELECT value FROM json_each(?2)))`).bind(JSON.stringify(files), list).all();
    for (const f of free.results) await env.FILES.delete(f.id);
  }
  await env.DB.batch([
    env.DB.prepare('DELETE FROM trash WHERE id IN (SELECT value FROM json_each(?))').bind(list),
    env.DB.prepare('DELETE FROM events WHERE deleted IN (SELECT value FROM json_each(?))').bind(JSON.stringify(ids.filter((x) => x.startsWith('events:')).map((x) => Number(x.slice(7)))))
  ]);
}
async function purgeExpired(env) {
  const limit = Date.now() - TRASH_DAYS * 86400000;
  const { results } = await env.DB.prepare('SELECT id FROM trash WHERE at < ? LIMIT 100').bind(limit).all();
  if (results.length) await purge(env, results.map((r) => r.id));
  await env.DB.prepare('DELETE FROM events WHERE deleted < ?').bind(limit).run();
}

/* ---------- MCP: ให้ AI อ่านข้อมูล (อ่านอย่างเดียว) ---------- */
const DAYS = { days: { type: 'integer', minimum: 1, maximum: 3650, description: 'ย้อนหลังกี่วัน (ค่าเริ่มต้น 30)' } };
const MCP_TOOLS = [
  ['list_projects', 'โปรเจกต์ทั้งหมดพร้อมเวอร์ชันและสถานะ', {}],
  ['get_project', 'รายละเอียดโปรเจกต์ โน้ต และรายชื่อไฟล์', { projectId: { type: 'string' } }, ['projectId']],
  ['get_roi', 'ต้นทุน ราคา กำไร และ ROI ของแต่ละโปรเจกต์', {}],
  ['get_customer_interest', 'ความสนใจของลูกค้าแยกตามเวอร์ชัน ประเทศ ช่องทาง และช่วงคลิปที่คนดู/หยุด', { ...DAYS, projectId: { type: 'string' } }],
  ['get_customer_preferences', 'โปรไฟล์ความชอบลูกค้าที่ร้านบันทึกไว้', {}]
].map(([name, description, properties, required]) => ({ name, description, inputSchema: { type: 'object', properties, ...(required ? { required } : {}) }, annotations: { readOnlyHint: true } }));

function summarize(visits) {
  const group = (key) => Object.entries(visits.reduce((o, v) => { const g = (o[key(v)] ??= { visits: 0, orders: 0 }); g.visits++; if (v.clicks.order) g.orders++; return o; }, {}))
    .sort((a, b) => b[1].visits - a[1].visits).map(([name, g]) => ({ name, ...g }));
  const versions = {};
  visits.forEach((v) => (versions[`${v.projectId}/${v.versionId}`] ??= []).push(v));
  const clips = Object.entries(versions).map(([name, list]) => {
    const played = list.filter((v) => v.len && v.seen.includes('1')), len = Math.max(0, ...played.map((v) => v.len)), pauses = {};
    played.forEach((v) => v.pauses.forEach((s) => { pauses[s] = (pauses[s] || 0) + 1; }));
    return { name, plays: played.length, lengthSeconds: len, avgWatchedSeconds: played.length ? Math.round(played.reduce((n, v) => n + v.seen.split('1').length - 1, 0) / played.length) : 0,
      retentionPercentBySecond: Array.from({ length: len }, (_, i) => Math.round(played.filter((v) => v.seen[i] === '1').length / played.length * 100)),
      topPauseSeconds: Object.entries(pauses).sort((a, b) => b[1] - a[1]).slice(0, 5).map(([second, count]) => ({ second: Number(second), count })) };
  }).filter((c) => c.plays);
  return { totalVisits: visits.length, byVersion: group((v) => `${v.projectId}/${v.versionId}`), byRegion: group((v) => v.region), byCountry: group((v) => v.country), bySource: group((v) => v.source), clips };
}
async function mcp(request, env, path) {
  const key = path.split('/')[2] || (request.headers.get('authorization') || '').replace(/^Bearer /, '');
  const c = await getConfig(env);
  need(c.mcp && key && safeEqual(await sha256(key), c.mcp), 401, 'unauthorized');
  if (request.method !== 'POST') return new Response(null, { status: 405 });
  const msg = await request.json().catch(() => null);
  need(msg && !Array.isArray(msg), 400, 'bad_json');
  const { id, method, params = {} } = msg;
  if (id === undefined) return new Response(null, { status: 202 });
  const ok = (result) => Response.json({ jsonrpc: '2.0', id, result });
  const fail = (code, message) => Response.json({ jsonrpc: '2.0', id, error: { code, message } });
  if (method === 'initialize') {
    const versions = ['2025-06-18', '2025-03-26', '2024-11-05'];
    return ok({ protocolVersion: versions.includes(params.protocolVersion) ? params.protocolVersion : versions[0], capabilities: { tools: {} }, serverInfo: { name: 'tdprint-hub', version: '1.0.0' } });
  }
  if (method === 'ping') return ok({});
  if (method === 'tools/list') return ok({ tools: MCP_TOOLS });
  if (method !== 'tools/call') return fail(-32601, 'Method not found');
  const args = params.arguments || {};
  const docs = async (prefix) => (await env.DB.prepare('SELECT key, value FROM docs WHERE key LIKE ?').bind(`${prefix}%`).all()).results.map((d) => [d.key.slice(d.key.indexOf(':') + 1), JSON.parse(d.value)]);
  let out;
  if (params.name === 'list_projects') out = (await docs('project:')).map(([, p]) => ({ id: p.id, name: p.name, status: p.status, chip: p.chip, versions: p.versions.map((v) => ({ id: v.id, name: v.name, status: v.status })) }));
  else if (params.name === 'get_project') {
    const p = (await docs('project:')).find(([pid]) => pid === args.projectId)?.[1];
    if (!p) return ok({ isError: true, content: [{ type: 'text', text: 'ไม่พบโปรเจกต์นี้' }] });
    out = { ...p, versions: p.versions.map((v) => ({ id: v.id, name: v.name, status: v.status, notes: v.notes, files: (v.files || []).map((f) => ({ name: f.name, size: f.size })) })) };
  } else if (params.name === 'get_roi') out = (await docs('roi:')).map(([projectId, r]) => {
    const revenue = r.qty * r.price, totalCost = r.qty * r.unitCost + r.extraCost;
    return { projectId, ...r, revenue, totalCost, netProfit: revenue - totalCost, roiPercent: totalCost > 0 ? Math.round((revenue - totalCost) / totalCost * 1000) / 10 : null };
  });
  else if (params.name === 'get_customer_interest') out = summarize((await getVisits(env, Math.min(3650, Math.max(1, Number(args.days) || 30)), 2000)).filter((v) => !args.projectId || v.projectId === args.projectId));
  else if (params.name === 'get_customer_preferences') out = (await docs('prefs'))[0]?.[1] || {};
  else return fail(-32602, 'Unknown tool');
  return ok({ content: [{ type: 'text', text: JSON.stringify(out) }] });
}

/* ---------- API ของหน้าเว็บ ---------- */
async function api(request, env, path) {
  const method = request.method, ip = request.headers.get('cf-connecting-ip') || 'local';
  const body = async () => { const b = await request.json().catch(() => null); need(b && typeof b === 'object', 400, 'bad_json'); return b; };
  const route = `${method} ${path}`;

  if (route === 'GET /api/info') {
    const c = await getConfig(env);
    return { ready: !!c.admin, salt: c.salt || null, canSetup: (env.SETUP_KEY || '').length >= 16 };
  }
  // ตั้งรหัสครั้งแรก หรือตั้งใหม่เมื่อลืมรหัส ต้องมี SETUP_KEY
  if (route === 'POST /api/setup') {
    need((env.SETUP_KEY || '').length >= 16, 503, 'no_setup_key');
    await throttle(env, ip);
    const b = await body();
    need(safeEqual(await sha256(String(b.setupKey || '')), await sha256(env.SETUP_KEY)), 401, 'bad_setup_key');
    need(isProof(b.admin) && (!b.viewer || isProof(b.viewer)) && b.admin !== b.viewer && /^[0-9a-f]{32}$/.test(b.salt), 400, 'bad_input');
    const c = await getConfig(env);
    await env.DB.batch([
      setConfig(env, 'salt', b.salt), setConfig(env, 'admin', await sha256(b.admin)), setConfig(env, 'viewer', b.viewer ? await sha256(b.viewer) : ''), // ว่าง = ไม่มีรหัส Viewer
      setConfig(env, 'master', c.master || random(32)), // กุญแจแม่ของเครื่อง ห้ามเปลี่ยนหลังส่งของให้ลูกค้า
      env.DB.prepare('DELETE FROM sessions')
    ]);
    await forgive(env, ip);
    return openSession(env, 'admin');
  }
  if (route === 'POST /api/login') {
    await throttle(env, ip);
    const { proof } = await body(), c = await getConfig(env);
    need(isProof(proof) && c.admin, 401, 'bad_pass');
    const h = await sha256(proof);
    const role = safeEqual(h, c.admin) ? 'admin' : safeEqual(h, c.viewer) ? 'viewer' : null;
    need(role, 401, 'bad_pass');
    await forgive(env, ip);
    return openSession(env, role);
  }
  if (route === 'POST /api/logout') {
    const s = await auth(request, env);
    await env.DB.prepare('DELETE FROM sessions WHERE hash = ?').bind(s.hash).run();
    return { ok: true };
  }
  if (route === 'POST /api/passcodes') {
    const s = await auth(request, env, 'admin'), b = await body(), c = await getConfig(env);
    need((!b.admin || isProof(b.admin)) && (!b.viewer || isProof(b.viewer)), 400, 'bad_input');
    const admin = b.admin ? await sha256(b.admin) : c.admin, viewer = b.viewer ? await sha256(b.viewer) : c.viewer;
    need(admin !== viewer, 400, 'same_pass');
    await env.DB.batch([setConfig(env, 'admin', admin), setConfig(env, 'viewer', viewer), env.DB.prepare('DELETE FROM sessions WHERE hash != ?').bind(s.hash)]);
    return { ok: true };
  }
  if (route === 'GET /api/state') {
    const s = await auth(request, env);
    const [docs, events] = await env.DB.batch([
      env.DB.prepare(s.role === 'admin' ? 'SELECT key, value, rev FROM docs' : "SELECT key, value, rev FROM docs WHERE key != 'prefs'"),
      env.DB.prepare('SELECT id, ts, project_id AS projectId, region, country, event, source, version_id AS versionId FROM events WHERE deleted IS NULL ORDER BY ts DESC LIMIT 5000')
    ]);
    return { role: s.role, docs: docs.results.map((d) => ({ ...d, value: JSON.parse(d.value) })), events: events.results };
  }
  // แต่ละรายการมีเลขรุ่น (rev) ถ้ามีคนแก้ไปก่อนจะไม่เขียนทับ
  if (route === 'POST /api/docs') {
    await auth(request, env, 'admin');
    const { changes } = await body();
    need(Array.isArray(changes) && changes.length <= 10, 400, 'bad_input');
    const results = [];
    for (const { key, value, base } of changes) {
      need(DOC_KEY.test(key) && Number.isInteger(base), 400, 'bad_input');
      const json = JSON.stringify(value ?? null);
      need(json.length <= 600000, 413, 'too_large');
      const q = value === null
        ? env.DB.prepare('DELETE FROM docs WHERE key = ? AND rev = ?').bind(key, base)
        : base === 0
          ? env.DB.prepare('INSERT OR IGNORE INTO docs (key, value, rev, updated) VALUES (?, ?, 1, ?)').bind(key, json, Date.now())
          : env.DB.prepare('UPDATE docs SET value = ?, rev = rev + 1, updated = ? WHERE key = ? AND rev = ?').bind(json, Date.now(), key, base);
      // ของที่หายไปจากโปรเจกต์ (ทั้งโปรเจกต์ เวอร์ชัน หรือไฟล์) ย้ายเข้าถังขยะก่อน
      const old = base > 0 && key.startsWith('project:') ? await env.DB.prepare('SELECT value FROM docs WHERE key = ? AND rev = ?').bind(key, base).first() : null;
      const gone = old ? findRemoved(JSON.parse(old.value), value) : [];
      const batch = gone.length ? [env.DB.prepare(`INSERT INTO trash (id, kind, name, detail, size, data, at)
        SELECT json_extract(value,'$.id'), json_extract(value,'$.kind'), json_extract(value,'$.name'), json_extract(value,'$.detail'), json_extract(value,'$.size'), json_extract(value,'$.data'), ?1
        FROM json_each(?2) WHERE EXISTS (SELECT 1 FROM docs WHERE key = ?3 AND rev = ?4)`).bind(Date.now(), JSON.stringify(gone), key, base), q] : [q];
      if ((await env.DB.batch(batch)).at(-1).meta.changes) results.push({ key, ok: true, rev: base + 1 });
      else {
        const now = await env.DB.prepare('SELECT value, rev FROM docs WHERE key = ?').bind(key).first();
        results.push({ key, ok: false, value: now ? JSON.parse(now.value) : null, rev: now?.rev || 0 });
      }
    }
    return { results };
  }
  if (route === 'POST /api/events') {
    await auth(request, env, 'admin');
    const { add = [], remove = [] } = await body();
    need(Array.isArray(add) && Array.isArray(remove) && add.length <= 500 && remove.length <= 2000, 400, 'bad_input');
    await env.DB.batch([
      env.DB.prepare('UPDATE events SET deleted = ? WHERE id IN (SELECT value FROM json_each(?))').bind(Date.now(), JSON.stringify(remove)),
      env.DB.prepare(`INSERT OR IGNORE INTO events (id, ts, project_id, region, country, event, source, version_id)
        SELECT json_extract(value,'$.id'), json_extract(value,'$.ts'), json_extract(value,'$.projectId'), json_extract(value,'$.region'),
        json_extract(value,'$.country'), json_extract(value,'$.event'), json_extract(value,'$.source'), json_extract(value,'$.versionId') FROM json_each(?)`).bind(JSON.stringify(add))
    ]);
    return { ok: true };
  }
  const file = path.match(/^\/api\/files\/([^/]+)$/);
  if (file) {
    const id = file[1];
    need(FILE_ID.test(id), 400, 'bad_id');
    await auth(request, env, method === 'GET' ? undefined : 'admin');
    if (method === 'GET') {
      const data = await env.FILES.get(id, 'stream');
      need(data, 404, 'not_found');
      return new Response(data, { headers: { 'content-type': 'application/octet-stream', 'content-disposition': 'attachment', 'x-content-type-options': 'nosniff' } });
    }
    if (method === 'PUT') {
      const size = Number(request.headers.get('content-length'));
      need(size > 0 && size <= MAX_FILE, 413, 'too_large');
      await env.FILES.put(id, request.body);
      return { ok: true };
    }
    
  }
  if (route === 'GET /api/trash') {
    await auth(request, env, 'admin');
    await purgeExpired(env);
    const [t, e] = await env.DB.batch([
      env.DB.prepare('SELECT id, kind, name, detail, size, at FROM trash ORDER BY at DESC LIMIT 1000'),
      env.DB.prepare('SELECT deleted AS at, COUNT(*) AS n FROM events WHERE deleted IS NOT NULL GROUP BY deleted')
    ]);
    return { days: TRASH_DAYS, items: [...t.results, ...e.results.map((x) => ({ id: `events:${x.at}`, kind: 'events', name: `เหตุการณ์ ROI ${x.n} รายการ`, detail: '', size: x.n * 200, at: x.at }))].sort((a, b) => b.at - a.at) };
  }
  if (route === 'POST /api/trash/delete') {
    await auth(request, env, 'admin');
    const { ids } = await body();
    need(Array.isArray(ids) && ids.length <= 100, 400, 'bad_input');
    await purge(env, ids.map(String));
    return { ok: true };
  }
  if (route === 'POST /api/trash/restore') {
    await auth(request, env, 'admin');
    const { ids } = await body();
    need(Array.isArray(ids) && ids.length <= 8, 400, 'bad_input');
    const failed = [];
    for (const id of ids.map(String)) { const why = await restore(env, id); if (why) failed.push({ id, why }); }
    return { failed };
  }
  if (route === 'GET /api/insights') {
    await auth(request, env);
    const days = Math.min(3650, Math.max(1, Number(new URL(request.url).searchParams.get('days')) || 30));
    return { visits: await getVisits(env, days, 10000) };
  }
  if (route === 'POST /api/mcp-key') {
    await auth(request, env, 'admin');
    const key = random(24);
    await setConfig(env, 'mcp', await sha256(key)).run();
    return { key };
  }
  if (route === 'GET /api/line') {
    await auth(request, env, 'admin');
    const secret = !!env.LINE_CHANNEL_SECRET, token = !!env.LINE_CHANNEL_ACCESS_TOKEN;
    const [bot, quota, used, devices] = await Promise.all([
      token ? lineApi(env, 'info') : null, token ? lineApi(env, 'message/quota') : null, token ? lineApi(env, 'message/quota/consumption') : null,
      env.DB.prepare('SELECT id, battery, ts, alerted FROM devices ORDER BY ts DESC LIMIT 200').all()
    ]);
    return { secret, token, bot: bot && { name: bot.displayName, basicId: bot.basicId }, limit: quota?.value ?? null, used: used?.totalUsage ?? null, devices: devices.results };
  }
  if (route === 'POST /api/line/device') {
    await auth(request, env, 'admin');
    const id = String((await body()).mac || '').replace(/[^0-9a-f]/gi, '').toUpperCase(), { master } = await getConfig(env);
    need(id.length === 12, 400, 'bad_mac');
    return { id, key: await deviceKey(master, id), pair: `ผูก ${await pairCode(master, id)}` };
  }
  if (route === 'POST /api/line/test') {
    await auth(request, env, 'admin');
    need(env.LINE_CHANNEL_ACCESS_TOKEN, 503, 'line_not_configured');
    const d = await env.DB.prepare('SELECT user_id FROM devices WHERE id = ?').bind(String((await body()).id)).first();
    need(d, 404, 'not_found');
    need(await lineApi(env, 'message/push', { to: d.user_id, messages: text('ทดสอบการแจ้งเตือนจาก TD Print') }, crypto.randomUUID()), 502, 'line_failed');
    return { ok: true };
  }
  throw new HttpError(404, 'not_found');
}

export default {
  // ทำงานเองวันละครั้ง (ตั้งเวลาใน wrangler.toml)
  async scheduled(_event, env) { await ensureSchema(env); await purgeExpired(env); },
  async fetch(request, env, ctx) {
    const { pathname } = new URL(request.url);
    const origin = request.headers.get('origin');
    const allowed = origin && (env.ALLOWED_ORIGINS || '').split(',').map((s) => s.trim()).includes(origin);
    const cors = allowed ? { 'access-control-allow-origin': origin, vary: 'Origin' } : {};
    const done = (res) => { const r = new Response(res.body, res); for (const [k, v] of Object.entries({ ...cors, 'cache-control': 'no-store' })) r.headers.set(k, v); return r; };
    try {
      if (request.method === 'OPTIONS') {
        need(allowed, 403, 'origin');
        return new Response(null, { status: 204, headers: { ...cors, 'access-control-allow-methods': 'GET, POST, PUT, DELETE', 'access-control-allow-headers': 'authorization, content-type', 'access-control-max-age': '86400' } });
      }
      if (pathname === '/') return new Response('TD Print Hub server ทำงานอยู่', { headers: { 'content-type': 'text/plain; charset=utf-8' } });
      await ensureSchema(env);
      if (pathname === '/webhook' && request.method === 'POST') return await webhook(request, env, ctx);
      if (pathname === '/device/battery' && request.method === 'POST') return await battery(request, env);
      if (pathname === '/mcp' || pathname.startsWith('/mcp/')) return await mcp(request, env, pathname);
      if (pathname.startsWith('/media/') && request.method === 'GET') return await media(request, env, pathname);
      need(!origin || allowed, 403, 'origin');
      if (pathname === '/t' && request.method === 'POST') { need(allowed, 403, 'origin'); return done(await track(request, env)); }
      if (pathname === '/public/page' && request.method === 'GET') {
        const u = new URL(request.url).searchParams, { project, page } = await getPage(env, u.get('p') || '', u.get('v') || '');
        return done(Response.json({ title: page.title || project.name, text: page.text || '', order: page.order || '', video: !!page.video, manual: !!page.manual }));
      }
      const out = await api(request, env, pathname);
      return done(out instanceof Response ? out : Response.json(out));
    } catch (err) {
      if (!(err instanceof HttpError)) console.error(err);
      return done(Response.json({ error: err instanceof HttpError ? err.message : 'server_error' }, { status: err.status || 500 }));
    }
  }
};
