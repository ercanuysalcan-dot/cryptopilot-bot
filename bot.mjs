/* CryptoPilot Telegram Botu — GitHub Actions sürümü
 * Gizli anahtarlar (Settings → Secrets and variables → Actions): BOT_TOKEN, CG_KEY
 * Durum (alarmlar, coin listesi) state.json dosyasında saklanır.
 */
import fs from 'node:fs';

const DEFAULT_COINS = {
  BTC: 'bitcoin', ETH: 'ethereum', SOL: 'solana', LINK: 'chainlink', AAVE: 'aave', AVAX: 'avalanche-2',
  SUI: 'sui', XRP: 'ripple', EIGEN: 'eigenlayer', HNT: 'helium', NEAR: 'near', ONDO: 'ondo-finance', HYPE: 'hyperliquid'
};
const CG = 'https://api.coingecko.com/api/v3';

/* ---------- Veri ---------- */
async function load(env) {
  const s = await env.DB.get('state', 'json');
  return Object.assign({ owner: null, coins: Object.assign({}, DEFAULT_COINS), alarms: [], threshold: 10, moveDir: 'both', moved: {}, nextId: 1 }, s || {});
}
const save = (env, s) => env.DB.put('state', JSON.stringify(s));

async function prices(env, ids, maxAgeMs) {
  const cache = await env.DB.get('prices', 'json');
  if (cache && Date.now() - cache.ts < maxAgeMs && ids.every(i => cache.data[i])) return cache;
  const headers = { accept: 'application/json' };
  if (env.CG_KEY) headers['x-cg-demo-api-key'] = env.CG_KEY;
  const r = await fetch(CG + '/simple/price?ids=' + ids.join(',') + '&vs_currencies=try,usd&include_24hr_change=true', { headers });
  if (!r.ok) { if (cache) return Object.assign(cache, { stale: true }); throw new Error('CoinGecko ' + r.status); }
  const j = await r.json(); const data = {};
  for (const id of ids) if (j[id]) data[id] = { try: j[id].try, usd: j[id].usd, ch: j[id].try_24h_change };
  const out = { ts: Date.now(), data };
  await env.DB.put('prices', JSON.stringify(out));
  return out;
}

/* ---------- Zamanlanmış kontrol ---------- */
async function check(env) {
  const s = await load(env);
  if (!s.owner) return;
  const ids = [...new Set(Object.values(s.coins))];
  let p; try { p = await prices(env, ids, 60e3); } catch (e) { console.log(e.message); return; }
  if (p.stale) return;
  let changed = false; const msgs = [];
  // fiyat alarmları (tetiklenince silinir)
  s.alarms = s.alarms.filter(a => {
    const d = p.data[s.coins[a.sym]]; if (!d || d.try == null) return true;
    const hit = a.dir === 'alti' ? d.try <= a.price : d.try >= a.price;
    if (hit) { changed = true; msgs.push(`🔔 <b>${a.sym}</b> ${a.dir === 'alti' ? 'düştü' : 'yükseldi'}!\nFiyat: <b>${tl(d.try)}</b> (hedef ${a.dir === 'alti' ? '≤' : '≥'} ${tl(a.price)})\n<i>Bu alarm silindi. Yeniden kurmak için: /alarm ${a.sym} ${plain(a.price)} ${a.dir === 'alti' ? 'altı' : 'üstü'}</i>`); }
    return !hit;
  });
  // 24 saatlik büyük hareket
  if (s.threshold > 0) {
    const day = new Date(Date.now() + 3 * 3600e3).toISOString().slice(0, 10);
    for (const sym in s.coins) {
      const d = p.data[s.coins[sym]]; if (!d || d.ch == null || Math.abs(d.ch) < s.threshold) continue;
      if (s.moveDir === 'down' && d.ch > 0) continue;
      if (s.moveDir === 'up' && d.ch < 0) continue;
      const key = sym + (d.ch > 0 ? '+' : '-') + day;
      if (s.moved[key]) continue;
      s.moved[key] = 1; changed = true;
      msgs.push(d.ch > 0 ? `🚀 <b>${sym}</b> 24 saatte <b>${pct(d.ch)}</b> yükseldi\nFiyat: ${tl(d.try)}` : `📉 <b>${sym}</b> 24 saatte <b>${pct(d.ch)}</b> düştü\nFiyat: ${tl(d.try)}`);
    }
    for (const k in s.moved) if (!k.endsWith(day)) { delete s.moved[k]; changed = true; }
  }
  if (changed) await save(env, s);
  for (const m of msgs) await send(env, s.owner, m);
}

/* ---------- Komutlar ---------- */
const HELP = `<b>CryptoPilot Bot</b> 🤖

<b>Alarm kur</b>
/alarm ETH 70000 altı
/alarm AVAX 400 üstü
(&lt; ve &gt; da olur: /alarm SOL &lt; 5000)

/liste — alarmlarım
/sil 2 — 2 numaralı alarmı sil (/sil hepsi)
/fiyat — tüm fiyatlar (/fiyat ETH)
/takip — takip edilen coinler
/ekle PEPE — coin ekle · /cikar PEPE — çıkar
/esik 10 düşüş — sadece %10+ düşüşlerde haber ver
/esik 10 — düşüş ve yükselişte · /esik 0 — kapalı

Bot 5-15 dakikada bir uyanır; komutlara ve fiyat uyarılarına bu süre içinde cevap verir. Fiyatlar ₺ cinsindendir.`;

async function onUpdate(upd, env) {
  const m = upd.message; if (!m || !m.text) return;
  const chat = m.chat.id;
  const s = await load(env);
  if (!s.owner) { s.owner = chat; await save(env, s); await send(env, chat, '✅ Bot size bağlandı. Artık yalnızca bu sohbete cevap verir.\n\n' + HELP); return; }
  if (s.owner !== chat) { await send(env, chat, 'Bu bot özel kullanımdadır.'); return; }

  const text = m.text.trim().replace(/@\w+/, '');
  const [cmdRaw, ...args] = text.split(/\s+/);
  const cmd = norm(cmdRaw.replace(/^\//, ''));
  const reply = t => send(env, chat, t);

  if (cmd === 'start' || cmd === 'yardim' || cmd === 'help') return reply(HELP);

  if (cmd === 'alarm') {
    const sym = (args[0] || '').toUpperCase();
    let dir = null, priceStr = null;
    for (const a of args.slice(1)) {
      const n = norm(a);
      if (n === '<' || n.startsWith('alt') || n === 'asagi') dir = 'alti';
      else if (n === '>' || n.startsWith('ust') || n === 'yukari') dir = 'ustu';
      else if (/^[<>]/.test(a)) { dir = a[0] === '<' ? 'alti' : 'ustu'; priceStr = a.slice(1); }
      else priceStr = a;
    }
    const price = num(priceStr);
    if (!s.coins[sym]) return reply(`"${esc(sym)}" takip listesinde yok. Önce /ekle ${esc(sym || 'COIN')}`);
    if (!(price > 0)) return reply('Örnek: /alarm ETH 70000 altı');
    if (!dir) { // yön yazılmadıysa güncel fiyata göre belirle
      try { const p = await prices(env, [s.coins[sym]], 120e3); const cur = p.data[s.coins[sym]]?.try; dir = cur != null && price < cur ? 'alti' : 'ustu'; } catch { dir = 'alti'; }
    }
    if (s.alarms.length >= 50) return reply('En fazla 50 alarm kurabilirsiniz.');
    s.alarms.push({ id: s.nextId++, sym, dir, price });
    await save(env, s);
    return reply(`✅ Alarm kuruldu: <b>${sym}</b> ${dir === 'alti' ? '≤' : '≥'} <b>${tl(price)}</b>`);
  }

  if (cmd === 'liste' || cmd === 'alarmlar') {
    if (!s.alarms.length) return reply('Kurulu alarm yok. Örnek: /alarm ETH 70000 altı');
    let p = null; try { p = await prices(env, [...new Set(s.alarms.map(a => s.coins[a.sym]).filter(Boolean))], 120e3); } catch {}
    return reply('<b>Alarmlarınız</b>\n' + s.alarms.map((a, i) => { const cur = p?.data[s.coins[a.sym]]?.try;
      return `${i + 1}) ${a.sym} ${a.dir === 'alti' ? '≤' : '≥'} ${tl(a.price)}${cur != null ? ` <i>(şu an ${tl(cur)})</i>` : ''}`; }).join('\n') + '\n\nSilmek için: /sil 1');
  }

  if (cmd === 'sil') {
    if (norm(args[0] || '') === 'hepsi') { s.alarms = []; await save(env, s); return reply('🗑 Tüm alarmlar silindi.'); }
    const i = parseInt(args[0], 10) - 1;
    if (!(i >= 0 && i < s.alarms.length)) return reply('Örnek: /sil 1  (numaralar için /liste)');
    const [a] = s.alarms.splice(i, 1); await save(env, s);
    return reply(`🗑 Silindi: ${a.sym} ${a.dir === 'alti' ? '≤' : '≥'} ${tl(a.price)}`);
  }

  if (cmd === 'fiyat' || cmd === 'fiyatlar') {
    const want = args[0] ? [args[0].toUpperCase()] : Object.keys(s.coins);
    const bad = want.filter(x => !s.coins[x]); if (bad.length) return reply(`"${esc(bad[0])}" takip listesinde yok.`);
    let p; try { p = await prices(env, [...new Set(want.map(x => s.coins[x]))], 120e3); } catch (e) { return reply('Fiyat alınamadı: ' + esc(e.message)); }
    return reply(want.map(x => { const d = p.data[s.coins[x]]; return d ? `<b>${x}</b>  ${tl(d.try)}  <i>${pct(d.ch)}</i>` : `<b>${x}</b>  —`; }).join('\n')
      + `\n\n<i>${p.stale ? '⚠ Son kayıtlı fiyatlar · ' : ''}${new Date(p.ts).toLocaleTimeString('tr-TR', { timeZone: 'Europe/Istanbul', hour: '2-digit', minute: '2-digit' })}</i>`);
  }

  if (cmd === 'takip') return reply('<b>Takip edilen coinler</b>\n' + Object.keys(s.coins).join(', ') + `\n\n24s hareket eşiği: ${s.threshold ? '%' + s.threshold + ' (' + dirName(s.moveDir) + ')' : 'kapalı'}`);

  if (cmd === 'ekle') {
    const sym = (args[0] || '').toUpperCase(); if (!sym) return reply('Örnek: /ekle PEPE');
    if (s.coins[sym]) return reply(`${sym} zaten takipte.`);
    if (Object.keys(s.coins).length >= 40) return reply('En fazla 40 coin takip edilebilir.');
    const headers = { accept: 'application/json' }; if (env.CG_KEY) headers['x-cg-demo-api-key'] = env.CG_KEY;
    const r = await fetch(CG + '/search?query=' + encodeURIComponent(sym), { headers });
    const j = r.ok ? await r.json() : { coins: [] };
    const hit = (j.coins || []).filter(c => (c.symbol || '').toUpperCase() === sym).sort((a, b) => (a.market_cap_rank || 1e9) - (b.market_cap_rank || 1e9))[0];
    if (!hit) return reply(`"${esc(sym)}" CoinGecko'da bulunamadı.`);
    s.coins[sym] = hit.id; await save(env, s);
    return reply(`✅ ${sym} eklendi (${esc(hit.name)}${hit.market_cap_rank ? ', #' + hit.market_cap_rank : ''}).`);
  }

  if (cmd === 'cikar') {
    const sym = (args[0] || '').toUpperCase(); if (!s.coins[sym]) return reply(`${esc(sym || 'Coin')} takipte değil.`);
    delete s.coins[sym]; const before = s.alarms.length; s.alarms = s.alarms.filter(a => a.sym !== sym); await save(env, s);
    return reply(`🗑 ${sym} takipten çıkarıldı${before !== s.alarms.length ? ' (alarmları da silindi)' : ''}.`);
  }

  if (cmd === 'esik') {
    const v = num(args[0]); if (!(v >= 0) || v > 100) return reply('Örnek: /esik 10 düşüş  (kapatmak için /esik 0)');
    const w = norm(args[1] || '');
    if (w.startsWith('dus')) s.moveDir = 'down'; else if (w.startsWith('yuk')) s.moveDir = 'up'; else if (w) s.moveDir = 'both'; else if (!s.moveDir) s.moveDir = 'both';
    s.threshold = v; await save(env, s);
    return reply(v ? `✅ 24 saatte %${v} ve üzeri <b>${dirName(s.moveDir)}</b> olunca haber vereceğim.` : '✅ Büyük hareket uyarıları kapatıldı.');
  }

  return reply('Komutu anlamadım. /yardim yazın.');
}

/* ---------- Yardımcılar ---------- */
async function tg(env, method, body) {
  const r = await fetch(`https://api.telegram.org/bot${env.BOT_TOKEN}/${method}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
  return r.json().catch(() => null);
}
const send = (env, chat, text) => tg(env, 'sendMessage', { chat_id: chat, text, parse_mode: 'HTML', disable_web_page_preview: true });
function dirName(d) { return d === 'down' ? 'düşüş' : d === 'up' ? 'yükseliş' : 'düşüş ve yükseliş'; }
function norm(s) { return String(s).toLocaleLowerCase('tr-TR').replace(/ı/g, 'i').replace(/ü/g, 'u').replace(/ö/g, 'o').replace(/ş/g, 's').replace(/ç/g, 'c').replace(/ğ/g, 'g'); }
function num(v) {
  let s = String(v == null ? '' : v).trim().replace(/[₺\s]|tl$/gi, '');
  if (!s) return NaN;
  if (s.includes(',') && s.includes('.')) s = s.lastIndexOf(',') > s.lastIndexOf('.') ? s.replace(/\./g, '').replace(',', '.') : s.replace(/,/g, '');
  else if (s.includes(',')) s = (s.match(/,/g).length > 1) ? s.replace(/,/g, '') : s.replace(',', '.');
  else if ((s.match(/\./g) || []).length > 1 || /^[1-9]\d{0,2}\.\d{3}$/.test(s)) s = s.replace(/\./g, ''); // 70.000 → 70000
  return Number(s);
}
function tl(v) { if (v == null || isNaN(v)) return '—'; const a = Math.abs(v); return v.toLocaleString('tr-TR', a < 1 ? { maximumSignificantDigits: 4 } : { maximumFractionDigits: 2 }) + ' ₺'; }
function plain(v) { return String(v).replace('.', ','); }
function pct(v) { return v == null ? '' : (v > 0 ? '+' : '') + v.toFixed(2).replace('.', ',') + '%'; }
function esc(s) { return String(s).replace(/[&<>]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;' }[c])); }


/* ---------- Çalıştırıcı ---------- */
const FILE = 'state.json';
let store = {}; try { store = JSON.parse(fs.readFileSync(FILE, 'utf8')); } catch {}
const mem = {}; // fiyat önbelleği dosyaya yazılmaz
const env = { BOT_TOKEN: process.env.BOT_TOKEN, CG_KEY: process.env.CG_KEY, DB: {
  get: async k => (k === 'prices' ? mem[k] : store[k]) ?? null,
  put: async (k, v) => { if (k === 'prices') mem[k] = JSON.parse(v); else store[k] = JSON.parse(v); } } };

if (!env.BOT_TOKEN) { console.log('BOT_TOKEN tanımlı değil'); process.exit(1); }
const meta = store.meta || {};
if (!meta.setup) {
  await tg(env, 'deleteWebhook', {});
  await tg(env, 'setMyCommands', { commands: [
    { command: 'alarm', description: 'Fiyat alarmı kur: /alarm ETH 70000 altı' },
    { command: 'liste', description: 'Alarmları göster' }, { command: 'sil', description: 'Alarm sil: /sil 2' },
    { command: 'fiyat', description: 'Güncel fiyatlar' }, { command: 'takip', description: 'Takip edilen coinler' },
    { command: 'ekle', description: 'Coin ekle: /ekle PEPE' }, { command: 'cikar', description: 'Coin çıkar: /cikar PEPE' },
    { command: 'esik', description: '24s büyük hareket eşiği: /esik 10' }, { command: 'yardim', description: 'Komutlar' }] });
  meta.setup = 1;
}
const up = await tg(env, 'getUpdates', { offset: meta.offset || 0, timeout: 0, allowed_updates: ['message'] });
if (up && up.ok) for (const u of up.result) { meta.offset = u.update_id + 1; try { await onUpdate(u, env); } catch (e) { console.log('komut hatası', e); } }
else console.log('getUpdates:', JSON.stringify(up));
store.meta = meta;
try { await check(env); } catch (e) { console.log('kontrol hatası', e); }
store.meta.lastRun = new Date().toISOString().slice(0, 10); // günde bir değişir: depo "aktif" kalır
fs.writeFileSync(FILE, JSON.stringify(store, null, 1) + '\n');
console.log('tamam');
