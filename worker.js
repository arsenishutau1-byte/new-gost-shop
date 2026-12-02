// Ghost Shop — заказы, каталог, наличие и реферальная программа (Cloudflare Worker)
// Настройки Worker (Settings):
//   Variables and Secrets: BOT_TOKEN (Secret), ADMIN_ID
//   Bindings: KV namespace, имя переменной STORE
//   (необязательно) APP_LINK — база приглашающей ссылки, если у мини-аппа есть своё имя,
//   например https://t.me/ghostshop_bot/shop. По умолчанию: https://t.me/<имя бота>

const CORS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
  "Access-Control-Allow-Headers": "Content-Type",
};
const KEY = "catalog";
const GOAL = 5;          // сколько друзей нужно пригласить
const LIQUID = "Жидкость"; // категория, покупка которой засчитывается
// Настройки по умолчанию. Владелец меняет их в админке (Управление магазином → Уровни и колесо)
const DEFAULT_CFG = {
  countBy: "items", // что считаем для уровня: "items" — штуки товара в подтверждённых заказах, "orders" — число заказов
  wheel: { base: 32, big: { pct: 20, chance: 3 }, small: { pct: 10, chance: 8 } }, // base — обычная пауза колеса в часах, шансы в процентах
  levels: [   // min — сколько покупок нужно, cut — на сколько часов короче пауза колеса, disc — постоянная скидка, %
    { name: "Призрак", icon: "👻", min: 1, cut: 4, disc: 0 },
    { name: "Bronze", icon: "🥉", min: 10, cut: 6, disc: 2 },
    { name: "Silver", icon: "🥈", min: 50, cut: 8, disc: 4 },
    { name: "Gold", icon: "🥇", min: 150, cut: 12, disc: 6 },
  ],
};
const LAPSED_DAYS = 30; // «давно не заказывали»
const CITIES = ["Минск", "Молодечно"]; // у каждого города свои остатки
const cityOf = (c) => (CITIES.includes(c) ? c : CITIES[0]);
// остатки по городам; старый общий остаток (stock) переносится в первый город
function stocksOf(p) {
  const src = p && p.stocks && typeof p.stocks === "object" ? p.stocks : null;
  const old = Math.max(0, Math.floor(Number(p && p.stock) || 0));
  const out = {};
  CITIES.forEach((c, i) => {
    const v = src ? Number(src[c]) : i === 0 ? old : 0;
    out[c] = Number.isFinite(v) && v > 0 ? Math.floor(v) : 0;
  });
  return out;
}

const reply = (obj, status = 200) =>
  new Response(JSON.stringify(obj), { status, headers: { "Content-Type": "application/json", ...CORS } });
const esc = (s) => String(s ?? "").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
const clip = (s, n) => String(s ?? "").slice(0, n);
const plain = (s, n) => clip(s, n).replace(/[<>"&]/g, "").trim();
const hex = (bytes) => [...bytes].map((b) => b.toString(16).padStart(2, "0")).join("");
const qtyOf = (v) => Math.max(1, Math.min(99, parseInt(v, 10) || 1));

async function hmac(keyBytes, message) {
  const key = await crypto.subtle.importKey("raw", keyBytes, { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const msg = typeof message === "string" ? new TextEncoder().encode(message) : message;
  return new Uint8Array(await crypto.subtle.sign("HMAC", key, msg));
}

// Проверяем, что данные пришли из настоящего Telegram (подпись initData)
async function verifyInitData(initData, botToken) {
  const params = new URLSearchParams(initData);
  const hash = params.get("hash");
  if (!hash) return null;
  params.delete("hash");
  const check = [...params.entries()].map(([k, v]) => `${k}=${v}`).sort().join("\n");
  const secret = await hmac(new TextEncoder().encode("WebAppData"), botToken);
  if (hex(await hmac(secret, check)) !== hash) return null;
  if (Date.now() / 1000 - Number(params.get("auth_date") || 0) > 86400) return null;
  try {
    return { user: JSON.parse(params.get("user")), start: params.get("start_param") || "" };
  } catch {
    return null;
  }
}

// ---- хранилище ----
const jget = async (env, k) => {
  if (!env.STORE) return null;
  try { return await env.STORE.get(k, "json"); } catch { return null; }
};
const jput = (env, k, v) => env.STORE.put(k, JSON.stringify(v));
const loadStore = async (env) => {
  const list = await jget(env, KEY);
  if (!Array.isArray(list)) return list;
  for (const p of list) { p.stocks = stocksOf(p); delete p.stock; }
  return list;
};

// ---- скидки по акциям ----
const round2s = (n) => Math.round(n * 100) / 100;
const activeOnly = (list, now) => (list || []).filter((p) => !p.endsAt || p.endsAt > now);
// скидка на одну штуку товара: берём самую выгодную из активных акций, которые на него действуют
function unitPromo(promos, product) {
  let best = 0;
  for (const pr of promos) {
    if (!(pr.discVal > 0)) continue;
    if (Array.isArray(pr.products) && pr.products.length && !pr.products.includes(product.id)) continue;
    const d = pr.discType === "byn" ? Math.min(product.price, pr.discVal) : round2s((product.price * Math.min(100, pr.discVal)) / 100);
    if (d > best) best = d;
  }
  return best;
}

function cleanProducts(list) {
  const seen = new Set();
  let next = 1000;
  const num = (v) => (Number.isFinite(Number(v)) && Number(v) >= 0 ? Number(v) : 0);
  return list.slice(0, 200).map((p) => {
    let id = parseInt(p.id, 10);
    while (!id || seen.has(id)) id = ++next;
    seen.add(id);
    const img = typeof p.img === "string" && p.img.startsWith("data:image/") && p.img.length < 600000 ? p.img : "";
    return {
      id, cat: plain(p.cat, 30), name: plain(p.name, 100), desc: plain(p.desc, 200),
      price: num(p.price), stocks: stocksOf(p),
      tint: /^#[0-9a-f]{6}$/i.test(p.tint) ? p.tint : "#ffffff", img,
    };
  }).filter((p) => p.name);
}

// ---- рефералы ----
const stateOf = (r) => {
  const done = r.friends.length - r.claimed * GOAL;
  return { goal: GOAL, progress: Math.max(0, Math.min(GOAL, done)), available: done >= GOAL, total: r.friends.length };
};
const getRef = async (env, uid) => (await jget(env, "r:" + uid)) || { friends: [], claimed: 0 };

// ---- настройки, уровни лояльности, сегменты ----
function cleanCfg(c) {
  const d = DEFAULT_CFG, w = (c && c.wheel) || {};
  const n = (v, lo, hi, def) => { v = Number(v); return Number.isFinite(v) ? Math.min(hi, Math.max(lo, v)) : def; };
  const big = { pct: Math.round(n(w.big && w.big.pct, 1, 100, d.wheel.big.pct)), chance: n(w.big && w.big.chance, 0, 100, d.wheel.big.chance) };
  const small = { pct: Math.round(n(w.small && w.small.pct, 1, 100, d.wheel.small.pct)), chance: n(w.small && w.small.chance, 0, 100, d.wheel.small.chance) };
  small.chance = Math.min(small.chance, 100 - big.chance);
  const src = Array.isArray(c && c.levels) ? c.levels : [];
  const levels = d.levels.map((df, i) => {
    const l = src[i] || {};
    return {
      name: plain(l.name, 20) || df.name, icon: clip(l.icon, 4).trim() || df.icon,
      min: Math.round(n(l.min, 1, 1000000, df.min)), cut: n(l.cut, 0, 720, df.cut), disc: round2(n(l.disc, 0, 100, df.disc)),
    };
  });
  for (let i = 1; i < levels.length; i++) if (levels[i].min <= levels[i - 1].min) levels[i].min = levels[i - 1].min + 1;
  return { countBy: c && c.countBy === "orders" ? "orders" : "items", wheel: { base: n(w.base, 1, 720, d.wheel.base), big, small }, levels };
}
const getCfg = async (env) => cleanCfg(await jget(env, "cfg"));
// сколько «покупок» у клиента: товары или заказы + ручная правка владельца (a)
const lvBase = (cfg, v) => Math.floor((cfg.countBy === "orders" ? v && v.n : v && v.q) || 0);
const lvCount = (cfg, v) => Math.max(0, lvBase(cfg, v) + Math.round((v && v.a) || 0));
const levelOf = (cfg, count) => { let k = -1; cfg.levels.forEach((l, i) => { if (count >= l.min) k = i; }); return k; }; // -1 = уровня ещё нет
function levelInfo(cfg, count) {
  const idx = levelOf(cfg, count), base = cfg.wheel.base, l = cfg.levels[idx], nx = cfg.levels[idx + 1] || null;
  return {
    idx, name: l ? l.name : "Без уровня", icon: l ? l.icon : "🔒", disc: l ? l.disc : 0, cut: l ? l.cut : 0,
    cd: Math.max(1, base - (l ? l.cut : 0)), count: Math.floor(count), from: l ? l.min : 0,
    next: nx && { name: nx.name, icon: nx.icon, min: nx.min, disc: nx.disc, cut: nx.cut, cd: Math.max(1, base - nx.cut) },
  };
}
const newCoupon = (pct, extra = {}) => ({ id: Date.now().toString(36) + Math.random().toString(36).slice(2, 6), pct, ts: Date.now(), used: false, ...extra });

// сообщение о новом уровне
async function levelUp(env, uid, cfg, to) {
  const l = cfg.levels[to], i = levelInfo(cfg, l.min);
  await sendTo(env, uid,
    `🏆 <b>Новый уровень: ${esc(l.icon)} ${esc(l.name)}!</b>\n` +
    (l.disc > 0 ? `Постоянная скидка на все покупки: ${l.disc}%. Она складывается с купонами и акциями.\n` : "") +
    `Колесо удачи теперь доступно раз в ${i.cd} ч.`
  ).catch(() => {});
}

// кому слать рассылку (сегменты)
async function segmentIds(env, aud, cfg) {
  const uidx = ((await jget(env, "uidx")) || []).map((u) => u.id);
  const bs = (await jget(env, "bstat")) || {};
  const buyers = new Set([...Object.entries(bs).filter(([, v]) => v.n > 0).map(([id]) => Number(id)), ...((await jget(env, "bidx")) || [])]);
  if (aud === "all") return uidx;
  if (aud === "buyers") return [...buyers];
  if (aud === "never") return uidx.filter((id) => !buyers.has(id));
  if (aud === "lapsed") {
    const t = Date.now() - LAPSED_DAYS * 86400000;
    return Object.entries(bs).filter(([, v]) => v.n > 0 && v.l && v.l < t).map(([id]) => Number(id));
  }
  const m = /^lvl:(\d)$/.exec(aud);
  if (m) return Object.entries(bs).filter(([, v]) => levelOf(cfg, lvCount(cfg, v)) === Number(m[1])).map(([id]) => Number(id));
  return [];
}
const validAudience = (a) => ["me", "all", "buyers", "never", "lapsed"].includes(a) || /^lvl:[0-9]$/.test(a);

async function personalLink(env, uid) {
  let base = env.APP_LINK;
  if (!base && env.STORE) {
    let name = await env.STORE.get("meta:bot");
    if (!name) {
      try {
        const d = await (await fetch(`https://api.telegram.org/bot${env.BOT_TOKEN}/getMe`)).json();
        name = d.result && d.result.username;
        if (name) await env.STORE.put("meta:bot", name);
      } catch {}
    }
    if (name) base = `https://t.me/${name}`;
  }
  return base ? `${base}?startapp=ref_${uid}` : "";
}

// Привязка к пригласившему — только при самом первом открытии магазина
async function bindReferral(env, user, start) {
  if (await jget(env, "u:" + user.id)) return;
  const m = /^ref_(\d{1,15})$/.exec(start || "");
  const ref = m && m[1] !== String(user.id) ? Number(m[1]) : null;
  await jput(env, "u:" + user.id, { ref });
}

// Запоминаем имя и @username, чтобы владелец мог найти человека по имени и выдать ему купон
async function registerUser(env, user) {
  const rec = (await jget(env, "u:" + user.id)) || { ref: null };
  const name = clip([user.first_name, user.last_name].filter(Boolean).join(" "), 60);
  const username = user.username || "";
  if (rec.name === name && (rec.username || "") === username) return;
  rec.name = name; rec.username = username;
  await jput(env, "u:" + user.id, rec);
  const idx = (await jget(env, "uidx")) || [];
  const entry = { id: user.id, name, username };
  const i = idx.findIndex((x) => x.id === user.id);
  if (i >= 0) idx[i] = entry; else idx.push(entry);
  await jput(env, "uidx", idx.slice(-1000));
}

// ---- Telegram и общие помощники ----
const tgApi = (env, method, payload) =>
  fetch(`https://api.telegram.org/bot${env.BOT_TOKEN}/${method}`, {
    method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(payload || {}),
  });
const sendTo = (env, chat_id, text, extra = {}) => tgApi(env, "sendMessage", { chat_id, text, parse_mode: "HTML", ...extra });
const round2 = (n) => Math.round(n * 100) / 100;
const dayKey = (ts, env) => new Intl.DateTimeFormat("en-CA", { timeZone: env.TZ || "Europe/Minsk" }).format(new Date(ts));
async function webhookSecret(env) {
  return hex(await hmac(new TextEncoder().encode("ghost-shop-webhook"), env.BOT_TOKEN)).slice(0, 32);
}
async function appBase(env) {
  if (env.APP_LINK) return env.APP_LINK;
  let name = env.STORE ? await env.STORE.get("meta:bot") : null;
  if (!name) {
    try {
      const d = await (await fetch(`https://api.telegram.org/bot${env.BOT_TOKEN}/getMe`)).json();
      name = d.result && d.result.username;
      if (name && env.STORE) await env.STORE.put("meta:bot", name);
    } catch {}
  }
  return name ? `https://t.me/${name}` : "";
}

// ---- статистика продаж: считаются только подтверждённые заказы ----
function addSale(st, o, ts, env) {
  const d = dayKey(ts, env);
  const day = (st.days[d] = st.days[d] || { orders: 0, revenue: 0, items: {} });
  day.orders += 1;
  day.revenue = round2(day.revenue + o.total);
  for (const i of o.items) {
    const it = (day.items[i.id] = day.items[i.id] || { name: i.name, qty: 0, sum: 0 });
    it.name = i.name; it.qty += i.qty; it.sum = round2(it.sum + i.qty * i.price);
  }
  const keys = Object.keys(st.days).sort();
  while (keys.length > 400) delete st.days[keys.shift()];
}
async function recordSale(env, o, ts) {
  try {
    const st = (await jget(env, "stats")) || { days: {} };
    addSale(st, o, ts, env);
    await jput(env, "stats", st);
    const b = (await jget(env, "bidx")) || [];   // список покупателей для рассылки
    if (!b.includes(o.userId)) { b.push(o.userId); await jput(env, "bidx", b.slice(-5000)); }
    // количество покупок клиента и его уровень
    const cfg = await getCfg(env);
    const bs = (await jget(env, "bstat")) || {};
    const prev = bs[o.userId] || { l: 0, s: 0, n: 0, q: 0, a: 0 };
    const cur = { l: ts, s: round2(prev.s + o.total), n: prev.n + 1, q: (prev.q || 0) + (o.items || []).reduce((t, i) => t + (Number(i.qty) || 0), 0), a: prev.a || 0 };
    bs[o.userId] = cur;
    await jput(env, "bstat", bs);
    const before = levelOf(cfg, lvCount(cfg, prev)), after = levelOf(cfg, lvCount(cfg, cur));
    if (after > before) await levelUp(env, o.userId, cfg, after);
  } catch {}
}

// ---- подтверждение / отмена заказа (из панели и из кнопок в Telegram) ----
async function applyOrderStatus(env, id, status) {
  const key = "o:" + clip(id, 60);
  const o = await jget(env, key);
  if (!o) return { code: 404, body: { ok: false, error: "not_found" } };
  if (o.status !== "new") return { code: 409, body: { ok: false, error: "already_processed" } };

  if (status === "cancelled") {
    const store = await loadStore(env);
    if (store) {
      for (const i of o.items) {
        const p = store.find((x) => x.id === i.id);
        if (p) p.stocks[cityOf(o.city)] += i.qty;
      }
      await jput(env, KEY, store);
    }
    o.status = "cancelled";
    if (o.couponId) {
      const cl = (await jget(env, "c:" + o.userId)) || [];
      const k = cl.find((x) => x.id === o.couponId);
      if (k) { k.used = false; delete k.orderId; await jput(env, "c:" + o.userId, cl); }
    }
  } else if (status === "done") {
    o.status = "done";
    o.doneAt = Date.now();
    const pend = (await jget(env, "p:" + o.userId)) || [];
    pend.push({ orderId: o.id, ts: Date.now(), items: o.items.map((i) => i.name).join(", ").slice(0, 120) });
    await jput(env, "p:" + o.userId, pend.slice(-10));
    await sendTo(env, o.userId, "✅ Ваш заказ подтверждён! Оцените его в магазине: вкладка «Отзывы» ⭐").catch(() => {});
    if (o.liquid) {
      const res = await creditReferral(env, o.userId);
      if (res) {
        const s = res.state;
        const text = s.available
          ? `🎉 Вы собрали ${GOAL} из ${GOAL}! Откройте магазин → Профиль и выберите жидкость в подарок 🎁`
          : `🎉 Ваш друг купил жидкость! Прогресс: ${s.progress} из ${GOAL}`;
        await sendTo(env, res.ref, text).catch(() => {});
      }
    }
    await recordSale(env, o, o.doneAt);
  } else {
    return { code: 400, body: { ok: false, error: "bad_status" } };
  }
  await jput(env, key, o);
  return { code: 200, body: { ok: true } };
}

// ---- нажатия кнопок «Подтвердить / Отменить» в сообщении Telegram ----
async function handleUpdate(request, env, upd) {
  const okResp = () => new Response("ok");
  if (request.headers.get("X-Telegram-Bot-Api-Secret-Token") !== (await webhookSecret(env))) return new Response("forbidden", { status: 403 });
  const cq = upd.callback_query;
  if (!cq) return okResp();
  const answer = (text, show_alert = false) => tgApi(env, "answerCallbackQuery", { callback_query_id: cq.id, text, show_alert }).catch(() => {});
  const m = /^(ok|no):(.+)$/.exec(cq.data || "");
  if (!m) { await answer(); return okResp(); }
  if (String(cq.from && cq.from.id) !== String(env.ADMIN_ID)) { await answer("Только владелец магазина", true); return okResp(); }
  const res = await applyOrderStatus(env, m[2], m[1] === "ok" ? "done" : "cancelled");
  const processed = res.code === 200 || res.body.error === "already_processed";
  const label = res.code !== 200 ? "Заказ уже обработан" : m[1] === "ok" ? "✅ Заказ подтверждён" : "✖ Заказ отменён";
  await answer(processed ? label : "Не удалось: " + res.body.error, !processed);
  if (processed && cq.message) {
    await tgApi(env, "editMessageReplyMarkup", {
      chat_id: cq.message.chat.id, message_id: cq.message.message_id,
      reply_markup: { inline_keyboard: [[{ text: res.code === 200 ? label : "Обработан", callback_data: "noop" }]] },
    }).catch(() => {});
  }
  return okResp();
}

// ---- загрузка фото для рассылки (один раз, дальше по file_id) ----
async function uploadPhoto(env, chatId, dataUrl, caption, markup) {
  const m = /^data:(image\/(?:jpeg|png|webp));base64,([A-Za-z0-9+/=]+)$/.exec(String(dataUrl || ""));
  if (!m || m[2].length > 4000000) return null;
  const bin = Uint8Array.from(atob(m[2]), (ch) => ch.charCodeAt(0));
  const fd = new FormData();
  fd.append("chat_id", String(chatId)); fd.append("caption", caption); fd.append("parse_mode", "HTML");
  if (markup) fd.append("reply_markup", JSON.stringify(markup));
  fd.append("photo", new Blob([bin], { type: m[1] }), "promo.jpg");
  const r = await fetch(`https://api.telegram.org/bot${env.BOT_TOKEN}/sendPhoto`, { method: "POST", body: fd });
  const j = await r.json().catch(() => null);
  return j && j.ok ? j.result.photo[j.result.photo.length - 1].file_id : null;
}

async function creditReferral(env, buyerId) {
  const u = await jget(env, "u:" + buyerId);
  if (!u || !u.ref) return null;
  const r = await getRef(env, u.ref);
  if (r.friends.includes(buyerId)) return null;
  r.friends.push(buyerId);
  await jput(env, "r:" + u.ref, r);
  return { ref: u.ref, state: stateOf(r) };
}

// купоны, время до следующей попытки и отзывы, ожидающие оценки
async function userExtras(env, uid, lv) {
  const [cs, wh, pd] = await Promise.all([jget(env, "c:" + uid), jget(env, "w:" + uid), jget(env, "p:" + uid)]);
  const last = (wh && wh.last) || 0;
  return {
    coupons: (cs || []).filter((k) => !k.used).map((k) => ({ id: k.id, pct: k.pct })),
    wheel: { msLeft: Math.max(0, last + lv.cd * 3600000 - Date.now()) },
    pending: pd || [],
  };
}

export default {
  async fetch(request, env) {
    if (request.method === "OPTIONS") return new Response(null, { headers: CORS });
    if (request.method !== "POST") return reply({ ok: true, service: "ghost-shop-orders" });

    let body;
    try { body = await request.json(); } catch { return reply({ ok: false, error: "bad_json" }, 400); }

    if (body && body.update_id !== undefined) return handleUpdate(request, env, body);
    const action = body.action || "order";
    const auth = await verifyInitData(body.initData || "", env.BOT_TOKEN);
    const user = auth && auth.user;
    const isAdmin = !!user && String(user.id) === String(env.ADMIN_ID);

    const send = (chat_id, text, extra = {}) => sendTo(env, chat_id, text, extra);
    const contactOf = (u) => (u.username ? `@${esc(u.username)}` : `<a href="tg://user?id=${u.id}">профиль</a>`);
    const goodCustomer = (c) => c && c.first_name && c.last_name && c.phone && c.address;

    // --- каталог, наличие и прогресс приглашений ---
    if (action === "catalog") {
      let ref, extra = {}, level = null;
      const cfg = await getCfg(env);
      if (user && env.STORE) {
        await bindReferral(env, user, auth.start);
        await registerUser(env, user).catch(() => {});
        ref = { ...stateOf(await getRef(env, user.id)), link: await personalLink(env, user.id) };
        const mine = ((await jget(env, "bstat")) || {})[user.id];
        level = levelInfo(cfg, lvCount(cfg, mine));
        extra = await userExtras(env, user.id, level);
      }
      return reply({ ok: true, products: await loadStore(env), admin: isAdmin, ref, ...extra, cfg, level, schedule: await jget(env, "schedule"), tz: env.TZ || "Europe/Minsk" });
    }

    // --- сохранение каталога владельцем ---
    if (action === "admin_save") {
      if (!isAdmin) return reply({ ok: false, error: "forbidden" }, 403);
      if (!env.STORE) return reply({ ok: false, error: "no_kv" }, 500);
      if (!Array.isArray(body.products)) return reply({ ok: false, error: "bad_products" }, 400);
      const products = cleanProducts(body.products);
      await jput(env, KEY, products);
      return reply({ ok: true, count: products.length });
    }

    // --- отзывы ---
    if (action === "reviews") {
      const list = (await jget(env, "reviews")) || [];
      const pending = user ? (await jget(env, "p:" + user.id)) || [] : [];
      const count = list.length;
      const avg = count ? Math.round((list.reduce((a, r) => a + r.rating, 0) / count) * 10) / 10 : 0;
      return reply({ ok: true, reviews: list.slice(0, 60), avg, count, pending });
    }
    if (action === "admin_delete_review") {
      if (!isAdmin) return reply({ ok: false, error: "forbidden" }, 403);
      const id = clip(body.id, 60);
      const list = ((await jget(env, "reviews")) || []).filter((r) => r.id !== id);
      await jput(env, "reviews", list);
      return reply({ ok: true });
    }

    // --- акции (читают все, правит владелец) ---
    if (action === "promos") {
      const now = Date.now();
      let list = (await jget(env, "promos")) || [];
      if (!isAdmin) list = list.filter((p) => !p.endsAt || p.endsAt > now); // закончившиеся акции видит только владелец
      return reply({ ok: true, promos: list, now });
    }
    if (action === "admin_save_promos") {
      if (!isAdmin) return reply({ ok: false, error: "forbidden" }, 403);
      if (!env.STORE) return reply({ ok: false, error: "no_kv" }, 500);
      if (!Array.isArray(body.promos)) return reply({ ok: false, error: "bad_promos" }, 400);
      const old = new Map((((await jget(env, "promos")) || [])).map((p) => [String(p.id), p]));
      const now = Date.now();
      const promos = body.promos.slice(0, 20).map((p, i) => {
        const id = parseInt(p.id, 10) || i + 1;
        const prev = old.get(String(id));
        const dur = Math.max(0, Math.min(24 * 365, Number(p.dur) || 0)); // длительность в часах, 0 = без срока
        const keep = prev && !p.restart;                                  // таймер перезапускается только если владелец поменял срок
        return {
          id,
          title: clip(p.title, 100).trim(),
          text: clip(p.text, 2000).trim(),
          img: typeof p.img === "string" && p.img.startsWith("data:image/") && p.img.length < 900000 ? p.img : "",
          discType: p.discType === "byn" ? "byn" : "pct",
          discVal: Math.max(0, Math.min(p.discType === "byn" ? 100000 : 100, round2(Number(p.discVal) || 0))),
          products: Array.isArray(p.products) ? [...new Set(p.products.map((x) => parseInt(x, 10)).filter((x) => x > 0))].slice(0, 200) : [],
          dur: keep ? prev.dur || 0 : dur,
          startsAt: keep ? prev.startsAt || now : now,
          endsAt: keep ? prev.endsAt || 0 : dur > 0 ? now + dur * 3600000 : 0,
        };
      }).filter((p) => p.title || p.text || p.img || p.discVal);
      await jput(env, "promos", promos);
      return reply({ ok: true, promos, now });
    }

    // --- владелец выдаёт купон любому человеку на любую скидку ---
    if (action === "admin_users") {
      if (!isAdmin) return reply({ ok: false, error: "forbidden" }, 403);
      return reply({ ok: true, users: (await jget(env, "uidx")) || [] });
    }
    if (action === "admin_give_coupon") {
      if (!isAdmin) return reply({ ok: false, error: "forbidden" }, 403);
      if (!env.STORE) return reply({ ok: false, error: "no_kv" }, 500);
      const uid = parseInt(body.userId, 10);
      const pct = Math.round(Number(body.pct));
      if (!uid || uid < 1) return reply({ ok: false, error: "bad_user" }, 400);
      if (!(pct >= 1 && pct <= 100)) return reply({ ok: false, error: "bad_pct" }, 400);
      const list = (await jget(env, "c:" + uid)) || [];
      list.push({ id: Date.now().toString(36) + Math.random().toString(36).slice(2, 6), pct, ts: Date.now(), used: false, gift: true });
      await jput(env, "c:" + uid, list.slice(-50));
      await send(uid, `🎁 Вам выдан купон на скидку ${pct}%! Откройте магазин → вкладка «Акции» → «Мои купоны». Применить его можно в корзине на любой товар. Купон и скидка по акции не суммируются: в корзине выберите одно.`).catch(() => {});
      return reply({ ok: true });
    }

    // --- список заказов для владельца ---
    if (action === "admin_orders") {
      if (!isAdmin) return reply({ ok: false, error: "forbidden" }, 403);
      if (!env.STORE) return reply({ ok: false, error: "no_kv" }, 500);
      const { keys } = await env.STORE.list({ prefix: "o:" });
      const last = keys.slice(-30).reverse();
      const orders = (await Promise.all(last.map((k) => jget(env, k.name)))).filter(Boolean);
      return reply({ ok: true, orders });
    }

    // --- подтверждение / отмена заказа владельцем ---
    if (action === "admin_order_status") {
      if (!isAdmin) return reply({ ok: false, error: "forbidden" }, 403);
      if (!env.STORE) return reply({ ok: false, error: "no_kv" }, 500);
      const res = await applyOrderStatus(env, body.id, body.status);
      return reply(res.body, res.code);
    }

    // --- статистика, график работы, рассылка, кнопки в Telegram (только владелец) ---
    if (action === "admin_stats") {
      if (!isAdmin) return reply({ ok: false, error: "forbidden" }, 403);
      const st = (await jget(env, "stats")) || { days: {} };
      const n = [1, 7, 30, 0].includes(Number(body.days)) ? Number(body.days) : 7;
      const all = Object.keys(st.days).sort();
      let use = all;
      const dailyKeys = [];
      if (n > 0) {
        const set = new Set();
        for (let i = 0; i < n; i++) { const k = dayKey(Date.now() - i * 86400000, env); set.add(k); dailyKeys.unshift(k); }
        use = all.filter((k) => set.has(k));
      } else dailyKeys.push(...all.slice(-60));
      let orders = 0, revenue = 0;
      const items = new Map();
      for (const k of use) {
        const d = st.days[k];
        orders += d.orders; revenue += d.revenue;
        for (const [id, it] of Object.entries(d.items)) {
          const x = items.get(id) || { id: Number(id), name: it.name, qty: 0, sum: 0 };
          x.name = it.name; x.qty += it.qty; x.sum = round2(x.sum + it.sum);
          items.set(id, x);
        }
      }
      return reply({
        ok: true, days: n, hasData: all.length > 0, orders, revenue: round2(revenue), avg: orders ? round2(revenue / orders) : 0,
        items: [...items.values()].sort((a, b) => b.qty - a.qty),
        daily: n === 1 ? [] : dailyKeys.map((k) => ({ d: k, revenue: st.days[k] ? st.days[k].revenue : 0, orders: st.days[k] ? st.days[k].orders : 0 })),
      });
    }
    if (action === "admin_stats_rebuild") {
      if (!isAdmin) return reply({ ok: false, error: "forbidden" }, 403);
      if (!env.STORE) return reply({ ok: false, error: "no_kv" }, 500);
      const offset = Math.max(0, parseInt(body.offset, 10) || 0);
      const { keys } = await env.STORE.list({ prefix: "o:" });
      const batch = keys.slice(offset, offset + 35);
      const st = offset === 0 ? { days: {} } : (await jget(env, "stats")) || { days: {} };
      const bidx = offset === 0 ? [] : (await jget(env, "bidx")) || [];
      let bs = (await jget(env, "bstat")) || {};
      if (offset === 0) { const keep = {}; for (const [id, v] of Object.entries(bs)) if (v.a) keep[id] = { l: 0, s: 0, n: 0, q: 0, a: v.a }; bs = keep; }
      const list = await Promise.all(batch.map((k) => jget(env, k.name)));
      for (const o of list) {
        if (o && o.status === "done") {
          addSale(st, o, o.doneAt || o.ts, env);
          if (!bidx.includes(o.userId)) bidx.push(o.userId);
          const p = bs[o.userId] || { l: 0, s: 0, n: 0, q: 0 };
          bs[o.userId] = { l: Math.max(p.l, o.doneAt || o.ts), s: round2(p.s + o.total), n: p.n + 1, q: (p.q || 0) + (o.items || []).reduce((t, i) => t + (Number(i.qty) || 0), 0), a: p.a || 0 };
        }
      }
      await jput(env, "stats", st);
      await jput(env, "bidx", bidx);
      await jput(env, "bstat", bs);
      const next = offset + batch.length;
      return reply({ ok: true, next, total: keys.length, done: next >= keys.length });
    }
    if (action === "admin_save_schedule") {
      if (!isAdmin) return reply({ ok: false, error: "forbidden" }, 403);
      if (!env.STORE) return reply({ ok: false, error: "no_kv" }, 500);
      const s = body.schedule;
      if (!Array.isArray(s) || s.length !== 7) return reply({ ok: false, error: "bad_schedule" }, 400);
      const t = /^([01]\d|2[0-3]):[0-5]\d$/;
      const clean = s.map((d) => ({ off: !!d.off, from: t.test(d.from) ? d.from : "10:00", to: t.test(d.to) ? d.to : "22:00" }));
      await jput(env, "schedule", clean);
      return reply({ ok: true, schedule: clean });
    }
    if (action === "admin_segments") {
      if (!isAdmin) return reply({ ok: false, error: "forbidden" }, 403);
      const cfg = await getCfg(env);
      const cnt = async (a) => new Set((await segmentIds(env, a, cfg)).filter((id) => String(id) !== String(env.ADMIN_ID))).size;
      const levels = [];
      for (let i = 0; i < cfg.levels.length; i++) levels.push(await cnt("lvl:" + i));
      return reply({ ok: true, all: await cnt("all"), buyers: await cnt("buyers"), never: await cnt("never"), lapsed: await cnt("lapsed"), levels, lapsedDays: LAPSED_DAYS });
    }
    if (action === "admin_get_level") {
      if (!isAdmin) return reply({ ok: false, error: "forbidden" }, 403);
      const uid = parseInt(body.userId, 10);
      if (!uid || uid < 1) return reply({ ok: false, error: "bad_user" }, 400);
      const cfg = await getCfg(env), v = ((await jget(env, "bstat")) || {})[uid];
      return reply({ ok: true, count: lvCount(cfg, v), orders: v ? v.n : 0, level: levelInfo(cfg, lvCount(cfg, v)) });
    }
    if (action === "admin_set_level") {
      if (!isAdmin) return reply({ ok: false, error: "forbidden" }, 403);
      if (!env.STORE) return reply({ ok: false, error: "no_kv" }, 500);
      const uid = parseInt(body.userId, 10);
      if (!uid || uid < 1) return reply({ ok: false, error: "bad_user" }, 400);
      const cfg = await getCfg(env), bs = (await jget(env, "bstat")) || {};
      const cur = bs[uid] || { l: 0, s: 0, n: 0, q: 0, a: 0 };
      const before = levelOf(cfg, lvCount(cfg, cur)), val = Number(body.value);
      if (!Number.isFinite(val)) return reply({ ok: false, error: "bad_value" }, 400);
      let target;
      if (body.mode === "level") { const k = Math.max(-1, Math.min(cfg.levels.length - 1, Math.round(val))); target = k < 0 ? 0 : cfg.levels[k].min; } // ровно на порог выбранного уровня
      else if (body.mode === "points") target = Math.max(0, Math.round(val));
      else if (body.mode === "add") target = Math.max(0, lvCount(cfg, cur) + Math.round(val));
      else return reply({ ok: false, error: "bad_mode" }, 400);
      cur.a = target - lvBase(cfg, cur);
      bs[uid] = cur;
      await jput(env, "bstat", bs);
      const after = levelOf(cfg, lvCount(cfg, cur));
      if (body.notify && after > before) await levelUp(env, uid, cfg, after);
      else if (body.notify && after !== before) await sendTo(env, uid, `ℹ️ Ваш уровень в магазине изменён: ${esc(after < 0 ? "уровня пока нет" : cfg.levels[after].icon + " " + cfg.levels[after].name)}.`).catch(() => {});
      return reply({ ok: true, count: lvCount(cfg, cur), level: levelInfo(cfg, lvCount(cfg, cur)) });
    }
    if (action === "admin_save_cfg") {
      if (!isAdmin) return reply({ ok: false, error: "forbidden" }, 403);
      if (!env.STORE) return reply({ ok: false, error: "no_kv" }, 500);
      const cfg = cleanCfg(body.cfg);
      await jput(env, "cfg", cfg);
      return reply({ ok: true, cfg });
    }
    if (action === "admin_broadcast") {
      if (!isAdmin) return reply({ ok: false, error: "forbidden" }, 403);
      if (!env.STORE) return reply({ ok: false, error: "no_kv" }, 500);
      const aud = validAudience(body.audience) ? body.audience : "me";
      const text = esc(clip(body.text, 3500).trim());
      const hasPhoto = !!(body.fileId || body.photo);
      if (!text && !hasPhoto) return reply({ ok: false, error: "empty" }, 400);
      if (hasPhoto && text.length > 1000) return reply({ ok: false, error: "caption_too_long" }, 400);
      const base = await appBase(env);
      const markup = base ? { inline_keyboard: [[{ text: "🛍 Открыть магазин", url: base + "?startapp=shop" }]] } : undefined;
      let fileId = clip(body.fileId, 300) || null;
      const offset = Math.max(0, parseInt(body.offset, 10) || 0);
      if (body.photo && !fileId) {
        fileId = await uploadPhoto(env, env.ADMIN_ID, body.photo, text, markup);
        if (!fileId) return reply({ ok: false, error: "photo_failed" }, 502);
        if (aud === "me") return reply({ ok: true, total: 1, sent: 1, failed: 0, next: 1, done: true, fileId });
      }
      let ids = aud === "me" ? [Number(env.ADMIN_ID)] : await segmentIds(env, aud, await getCfg(env));
      ids = [...new Set(ids)].filter((id) => aud === "me" || String(id) !== String(env.ADMIN_ID));
      const batch = ids.slice(offset, offset + 25);
      const results = await Promise.all(batch.map((id) =>
        (fileId
          ? tgApi(env, "sendPhoto", { chat_id: id, photo: fileId, caption: text, parse_mode: "HTML", reply_markup: markup })
          : tgApi(env, "sendMessage", { chat_id: id, text, parse_mode: "HTML", reply_markup: markup, disable_web_page_preview: true })
        ).then((r) => r.ok).catch(() => false)));
      const sent = results.filter(Boolean).length;
      const next = offset + batch.length;
      return reply({ ok: true, total: ids.length, sent, failed: batch.length - sent, next, done: next >= ids.length, fileId });
    }
    if (action === "admin_setup_webhook") {
      if (!isAdmin) return reply({ ok: false, error: "forbidden" }, 403);
      if (!env.STORE) return reply({ ok: false, error: "no_kv" }, 500);
      const r = await (await tgApi(env, "setWebhook", {
        url: new URL(request.url).origin + "/", secret_token: await webhookSecret(env), allowed_updates: ["callback_query"],
      })).json().catch(() => ({}));
      if (!r.ok) return reply({ ok: false, error: r.description || "setWebhook_failed" }, 502);
      await env.STORE.put("wh", "1");
      return reply({ ok: true });
    }
    if (action === "admin_webhook_info") {
      if (!isAdmin) return reply({ ok: false, error: "forbidden" }, 403);
      const r = await (await tgApi(env, "getWebhookInfo", {})).json().catch(() => ({}));
      const i = r.result || {};
      const active = !!i.url && i.url.startsWith(new URL(request.url).origin);
      if (!active && env.STORE) await env.STORE.delete("wh");
      return reply({ ok: true, active, pending: i.pending_update_count || 0, error: i.last_error_message || "" });
    }

    if (!user) return reply({ ok: false, error: "unauthorized" }, 401);

    // --- колесо удачи ---
    if (action === "spin") {
      if (!env.STORE) return reply({ ok: false, error: "no_kv" }, 500);
      const cfg = await getCfg(env);
      const mine = ((await jget(env, "bstat")) || {})[user.id];
      const waitMs = levelInfo(cfg, lvCount(cfg, mine)).cd * 3600000; // чем выше уровень, тем короче пауза
      const wh = (await jget(env, "w:" + user.id)) || { last: 0 };
      const msLeft = wh.last + waitMs - Date.now();
      if (!isAdmin && msLeft > 0) return reply({ ok: false, error: "cooldown", msLeft }, 429);
      const { big, small } = cfg.wheel;
      const roll = (crypto.getRandomValues(new Uint32Array(1))[0] / 4294967296) * 100;
      const pct = roll < big.chance ? big.pct : roll < big.chance + small.chance ? small.pct : 0;
      if (!isAdmin) await jput(env, "w:" + user.id, { last: Date.now() }); // у владельца попытки без ожидания (для проверки)
      let coupon = null;
      if (pct) {
        const list = (await jget(env, "c:" + user.id)) || [];
        coupon = { id: Date.now().toString(36) + Math.random().toString(36).slice(2, 6), pct, ts: Date.now(), used: false };
        list.push(coupon);
        await jput(env, "c:" + user.id, list);
      }
      return reply({ ok: true, pct, coupon: coupon && { id: coupon.id, pct }, msLeft: isAdmin ? 0 : waitMs });
    }

    // --- отзыв о подтверждённом заказе ---
    if (action === "submit_review") {
      if (!env.STORE) return reply({ ok: false, error: "no_kv" }, 500);
      const oid = clip(body.orderId, 60);
      const pend = (await jget(env, "p:" + user.id)) || [];
      if (!pend.some((x) => x.orderId === oid)) return reply({ ok: false, error: "not_pending" }, 400);
      const rating = Math.max(0, Math.min(5, parseInt(body.rating, 10) || 0));
      const text = clip(body.text, 600).trim();
      const o = await jget(env, "o:" + oid);
      const name = o ? `${plain(o.customer.first_name, 30)} ${plain(o.customer.last_name, 1)}.` : "Покупатель";
      const list = (await jget(env, "reviews")) || [];
      list.unshift({ id: oid, name, rating, text, ts: Date.now() });
      await jput(env, "reviews", list.slice(0, 200));
      await jput(env, "p:" + user.id, pend.filter((x) => x.orderId !== oid));
      await send(env.ADMIN_ID, `⭐ <b>Новый отзыв: ${rating} из 5</b>\n${esc(name)}${text ? "\n" + esc(text) : ""}`).catch(() => {});
      return reply({ ok: true });
    }

    // --- подарок за 5 друзей ---
    if (action === "claim_reward") {
      if (!env.STORE) return reply({ ok: false, error: "no_kv" }, 500);
      const c = body.customer;
      if (!goodCustomer(c)) return reply({ ok: false, error: "bad_customer" }, 400);
      const r = await getRef(env, user.id);
      if (!stateOf(r).available) return reply({ ok: false, error: "not_ready" }, 400);
      const store = (await loadStore(env)) || [];
      const p = store.find((x) => x.id === parseInt(body.productId, 10));
      if (!p || p.cat !== LIQUID) return reply({ ok: false, error: "bad_product" }, 400);
      const gcity = cityOf(c.city);
      if (p.stocks[gcity] < 1) return reply({ ok: false, error: "out_of_stock" }, 409);

      r.claimed += 1;
      await jput(env, "r:" + user.id, r);
      p.stocks[gcity] -= 1;
      await jput(env, KEY, store);

      await send(env.ADMIN_ID,
        `🎁 <b>Подарок за ${GOAL} приглашённых друзей</b>\n\n` +
        `👤 ${esc(clip(c.first_name, 60))} ${esc(clip(c.last_name, 60))}\n` +
        `📞 ${esc(clip(c.phone, 30))}\n🏙 ${esc(gcity)}\n📍 ${esc(clip(c.address, 200))}\n\n` +
        `Товар: <b>${esc(p.name)}</b> (бесплатно)\n\nTelegram: ${contactOf(user)}`);
      await send(user.id, "Подарок оформлен 🎁 Мы скоро свяжемся с вами!").catch(() => {});
      return reply({ ok: true });
    }

    // --- заказ ---
    const order = body.order || {};
    const c = order.customer || {};
    const items = Array.isArray(order.items) ? order.items.slice(0, 50) : [];
    if (!items.length || !goodCustomer(c)) return reply({ ok: false, error: "bad_order" }, 400);

    const city = cityOf(c.city);
    const store = await loadStore(env);
    const byId = new Map((store || []).map((p) => [p.id, p]));

    for (const i of items) {
      const p = byId.get(parseInt(i.id, 10));
      if (p && qtyOf(i.qty) > p.stocks[city]) {
        return reply({ ok: false, error: "out_of_stock", name: p.name, left: p.stocks[city] }, 409);
      }
    }

    const currency = clip(order.currency, 10);
    let total = 0;
    const rec = items.map((i) => {
      const p = byId.get(parseInt(i.id, 10));
      const qty = qtyOf(i.qty), price = p ? p.price : Number(i.price) || 0;
      total += qty * price;
      return { id: parseInt(i.id, 10), name: plain(p ? p.name : i.name, 100), qty, price, cat: p ? p.cat : plain(i.cat, 30) };
    });
    const lines = rec.map((i) => `• ${esc(i.name)} × ${i.qty} — ${i.qty * i.price} ${esc(currency)}`);

    // Купон и акция не суммируются: покупатель выбирает одно.
    // Выбран купон → скидка по акции не считается. Купон не выбран → действует акция.
    let couponList = null, couponRec = null;
    if (order.coupon) {
      couponList = (await jget(env, "c:" + user.id)) || [];
      couponRec = couponList.find((k) => k.id === order.coupon && !k.used);
      if (!couponRec) return reply({ ok: false, error: "bad_coupon" }, 400);
    }
    let promoDiscount = 0, promoTitles = [];
    if (!couponRec) {
      const live = activeOnly(await jget(env, "promos"), Date.now());
      for (const i of rec) {
        const p = byId.get(i.id);
        const u = p ? unitPromo(live, p) : 0;
        promoDiscount += u * i.qty;
      }
      promoDiscount = round2(promoDiscount);
      if (promoDiscount > 0) promoTitles = live.filter((p) => p.discVal > 0).map((p) => p.title).filter(Boolean);
    }
    const afterPromo = total - promoDiscount;

    // постоянная скидка уровня: действует всегда, считается после акции
    const cfg = await getCfg(env);
    const mine = ((await jget(env, "bstat")) || {})[user.id];
    const lv = levelInfo(cfg, lvCount(cfg, mine));
    const levelDiscount = lv.disc > 0 ? Math.round(afterPromo * lv.disc) / 100 : 0;
    const afterLevel = afterPromo - levelDiscount;
    const couponDiscount = couponRec ? Math.round(afterLevel * couponRec.pct) / 100 : 0;
    const discount = Math.round((promoDiscount + levelDiscount + couponDiscount) * 100) / 100;
    const payable = Math.round((total - promoDiscount - levelDiscount - couponDiscount) * 100) / 100;

    const orderId = String(Date.now()).padStart(15, "0") + "-" + Math.random().toString(36).slice(2, 6);
    const withButtons = !!env.STORE && !!(await env.STORE.get("wh"));
    const text =
      "🛍 <b>Новый заказ</b>\n\n" +
      `👤 ${esc(clip(c.first_name, 60))} ${esc(clip(c.last_name, 60))}\n` +
      `📞 ${esc(clip(c.phone, 30))}\n` +
      `🏙 ${esc(city)}\n` +
      `📍 ${esc(clip(c.address, 200))}\n` +
      "💵 Оплата: наличными\n\n" +
      "<b>Состав:</b>\n" + lines.join("\n") + "\n\n" +
      (promoDiscount ? `🔥 Акция${promoTitles.length ? " «" + esc(promoTitles.join("», «")) + "»" : ""}: −${promoDiscount} ${esc(currency)}\n` : "") +
      (levelDiscount ? `🏅 Скидка уровня ${esc(lv.icon)} ${esc(lv.name)} −${lv.disc}%: −${levelDiscount} ${esc(currency)}\n` : "") +
      (couponRec ? `🎟 Купон −${couponRec.pct}%: −${couponDiscount} ${esc(currency)}\n` : "") +
      `<b>Итого к оплате: ${payable} ${esc(currency)}</b>\n\n` +
      `Telegram: ${contactOf(user)} · ID ${user.id}\n\n` +
      (withButtons ? "После получения денег нажмите кнопку ниже." : "После получения денег подтвердите заказ: Профиль → Управление магазином.");

    const res = await send(env.ADMIN_ID, text, withButtons
      ? { reply_markup: { inline_keyboard: [[{ text: "✅ Подтвердить", callback_data: "ok:" + orderId }, { text: "✖ Отменить", callback_data: "no:" + orderId }]] } }
      : {});
    if (!res.ok) return reply({ ok: false, error: "telegram_failed" }, 502);

    if (env.STORE) {
      try {
        // списываем остаток
        if (store) {
          for (const i of rec) {
            const p = byId.get(i.id);
            if (p) p.stocks[city] = Math.max(0, p.stocks[city] - i.qty);
          }
          await jput(env, KEY, store);
        }
        // сохраняем заказ (для подтверждения владельцем)
        const id = orderId;
        await jput(env, "o:" + id, {
          id, ts: Date.now(), userId: user.id, username: user.username || "",
          customer: { first_name: clip(c.first_name, 60), last_name: clip(c.last_name, 60), phone: clip(c.phone, 30), address: clip(c.address, 200) },
          city, items: rec, total: payable, subtotal: total, discount, promoDiscount, levelDiscount, levelPct: lv.disc, couponDiscount, couponId: couponRec ? couponRec.id : null, couponPct: couponRec ? couponRec.pct : 0, currency, status: "new", liquid: rec.some((i) => i.cat === LIQUID),
        });
        if (couponRec) { couponRec.used = true; couponRec.orderId = id; await jput(env, "c:" + user.id, couponList); }
        if (!(await jget(env, "u:" + user.id))) await jput(env, "u:" + user.id, { ref: null });
      } catch {}
    }

    await send(user.id, "Спасибо! Заказ принят, мы скоро свяжемся с вами 👻").catch(() => {});
    return reply({ ok: true });
  },
};