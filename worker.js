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
const contactLink = (u) => (u.username ? `@${esc(u.username)}` : `<a href="tg://user?id=${u.id}">профиль</a>`);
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
    await recordLedger(env, o);
  } else {
    return { code: 400, body: { ok: false, error: "bad_status" } };
  }
  await jput(env, key, o);
  return { code: 200, body: { ok: true } };
}

// ---- нажатия кнопок «Подтвердить / Отменить» в сообщении Telegram ----
async function handleUpdate(request, env, upd, ctx) {
  const okResp = () => new Response("ok");
  if (request.headers.get("X-Telegram-Bot-Api-Secret-Token") !== (await webhookSecret(env))) return new Response("forbidden", { status: 403 });
  // сообщение покупателя → отвечает ИИ-агент (в фоне, чтобы Telegram сразу получил ответ)
  if (upd.message) {
    const handler = upd.message.chat && upd.message.chat.type !== "private" ? staffHandle : agentHandle;
    const job = handler(env, upd.message).catch((e) => console.log("agent error", e && e.message));
    if (ctx && ctx.waitUntil) ctx.waitUntil(job); else await job;
    return okResp();
  }
  const cq = upd.callback_query;
  if (!cq) return okResp();
  const answer = (text, show_alert = false) => tgApi(env, "answerCallbackQuery", { callback_query_id: cq.id, text, show_alert }).catch(() => {});
  if (/^(rk|ag:on|ag:off)$/.test(cq.data || "")) {
    if (String(cq.from && cq.from.id) !== String(env.ADMIN_ID)) { await answer("Только владелец магазина", true); return okResp(); }
    if (env.STORE) await ownerButton(env, cq, cq.data);
    return okResp();
  }
  const mb = /^(hold|go|del):(\d{1,15})(?::(\d{1,12}))?$/.exec(cq.data || "");
  if (mb) {
    const staff = env.STORE ? await jget(env, "staff") : null;
    const inStaff = staff && cq.message && cq.message.chat && cq.message.chat.id === staff.id;
    if (String(cq.from && cq.from.id) !== String(env.ADMIN_ID) && !inStaff) { await answer("Только владелец магазина", true); return okResp(); }
    if (env.STORE) await mirrorButton(env, cq, mb[1], Number(mb[2]), Number(mb[3] || 0));
    return okResp();
  }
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

// =====================================================================
// ИИ-агент: отвечает покупателям в чате бота, сам оформляет заказы
// Чем думает агент (выбирается само):
//   1) бесплатно — Workers AI: Settings → Bindings → Add → Workers AI, имя переменной AI
//      (необязательно) CF_AI_MODEL — модель, по умолчанию @cf/zai-org/glm-4.7-flash
//   2) если задан секрет ANTHROPIC_API_KEY — Claude (умнее, платно)
//      (необязательно) AI_MODEL — модель Claude, по умолчанию claude-haiku-5-5
// После обновления кода нажмите в админке «Кнопки в Telegram → Включить заново»,
// чтобы бот начал получать сообщения покупателей.
// =====================================================================
const AI_MODEL_DEFAULT = "claude-haiku-5-5";
const CF_AI_MODEL_DEFAULT = "@cf/zai-org/glm-4.7-flash";
const AI_CURRENCY = "BYN";
const CHAT_KEEP = 24;           // сколько последних сообщений помнит агент
const CHAT_TTL = 3 * 86400;     // переписка хранится 3 дня
const AI_DAILY_LIMIT = 60;      // сообщений агенту от одного человека в сутки
const WD_RU = ["понедельник", "вторник", "среда", "четверг", "пятница", "суббота", "воскресенье"];
const WD_SHORT = ["Пн", "Вт", "Ср", "Чт", "Пт", "Сб", "Вс"];

// текущие дата и время магазина; dow: 0 = понедельник
function shopNow(env, ts = Date.now()) {
  const parts = new Intl.DateTimeFormat("en-GB", {
    timeZone: env.TZ || "Europe/Minsk", year: "numeric", month: "2-digit", day: "2-digit",
    hour: "2-digit", minute: "2-digit", weekday: "short", hour12: false,
  }).formatToParts(new Date(ts));
  const g = (t) => (parts.find((p) => p.type === t) || {}).value;
  const hour = g("hour") === "24" ? "00" : g("hour");
  return {
    date: `${g("year")}-${g("month")}-${g("day")}`, time: `${hour}:${g("minute")}`,
    dow: ["Mon", "Tue", "Wed", "Thu", "Fri", "Sat", "Sun"].indexOf(g("weekday")),
  };
}
const toMin = (s) => { const [h, m] = String(s).split(":").map(Number); return h * 60 + m; };
const dowOf = (y, m, d) => (new Date(Date.UTC(y, m - 1, d)).getUTCDay() + 6) % 7;

// график, сгруппированный по одинаковым дням: ["Пн–Пт: 17:00–22:00", "Сб–Вс: 08:00–23:00"]
function scheduleLines(schedule) {
  if (!Array.isArray(schedule) || schedule.length !== 7) return [];
  const val = (d) => (d.off ? "выходной" : `${d.from}–${d.to}`);
  const out = [];
  for (let i = 0; i < 7; ) {
    let j = i;
    while (j + 1 < 7 && val(schedule[j + 1]) === val(schedule[i])) j++;
    out.push(`${i === j ? WD_SHORT[i] : WD_SHORT[i] + "–" + WD_SHORT[j]}: ${val(schedule[i])}`);
    i = j + 1;
  }
  return out;
}
function scheduleText(schedule) {
  const l = scheduleLines(schedule);
  return l.length ? l.join("; ") : "не задан (встречи в любое разумное время, 10:00–22:00)";
}
const MONTHS_GEN = ["января", "февраля", "марта", "апреля", "мая", "июня", "июля", "августа", "сентября", "октября", "ноября", "декабря"];
// "2026-12-06 19:00" → "завтра (вс, 6 декабря) в 19:00"
function prettyMeet(env, str) {
  const m = /^(\d{4})-(\d{2})-(\d{2}) (\d{2}:\d{2})$/.exec(String(str || "").trim());
  if (!m) return String(str || "");
  const [y, mo, d] = [Number(m[1]), Number(m[2]), Number(m[3])];
  const [ny, nm, nd] = shopNow(env).date.split("-").map(Number);
  const diff = Math.round((Date.UTC(y, mo - 1, d) - Date.UTC(ny, nm - 1, nd)) / 86400000);
  const day = `${WD_SHORT[dowOf(y, mo, d)].toLowerCase()}, ${d} ${MONTHS_GEN[mo - 1]}`;
  const rel = diff === 0 ? "сегодня" : diff === 1 ? "завтра" : diff === 2 ? "послезавтра" : "";
  return rel ? `${rel} (${day}) в ${m[4]}` : `${WD_RU[dowOf(y, mo, d)]}, ${d} ${MONTHS_GEN[mo - 1]}, в ${m[4]}`;
}
// ответ агента → аккуратный HTML для Telegram: **жирный**, пункты с новой строки, без лишних пустых строк
function fmtReply(text) {
  return esc(String(text || ""))
    .replace(/\*\*(.+?)\*\*/g, "<b>$1</b>")
    .replace(/^#+\s*/gm, "")
    .replace(/^\s*[-*]\s+/gm, "• ")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}
const stripTags = (h) => String(h || "").replace(/<[^>]+>/g, "").replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&amp;/g, "&");

// проверка времени встречи: формат, не в прошлом, не дальше 14 дней, в рабочие часы
function checkMeetTime(env, schedule, str) {
  const m = /^(\d{4})-(\d{2})-(\d{2}) (\d{2}):(\d{2})$/.exec(String(str || "").trim());
  if (!m) return { ok: false, error: "Время нужно в формате ГГГГ-ММ-ДД ЧЧ:ММ" };
  const [y, mo, d, h, mi] = m.slice(1).map(Number);
  if (mo < 1 || mo > 12 || d < 1 || d > 31 || h > 23 || mi > 59) return { ok: false, error: "Неверная дата или время" };
  const now = shopNow(env);
  if (`${m[1]}-${m[2]}-${m[3]} ${m[4]}:${m[5]}` < `${now.date} ${now.time}`) return { ok: false, error: "Это время уже прошло" };
  const [ny, nm, nd] = now.date.split("-").map(Number);
  if ((Date.UTC(y, mo - 1, d) - Date.UTC(ny, nm - 1, nd)) / 86400000 > 14) return { ok: false, error: "Можно договориться не дальше чем на 14 дней вперёд" };
  if (!Array.isArray(schedule) || schedule.length !== 7) return { ok: true };
  const t = h * 60 + mi, dow = dowOf(y, mo, d), day = schedule[dow], prev = schedule[(dow + 6) % 7];
  const inDay = !day.off && (toMin(day.from) <= toMin(day.to) ? t >= toMin(day.from) && t <= toMin(day.to) : t >= toMin(day.from));
  const tail = !prev.off && toMin(prev.from) > toMin(prev.to) && t <= toMin(prev.to); // хвост ночной смены прошлого дня
  if (inDay || tail) return { ok: true };
  return { ok: false, error: `В это время магазин не работает (${WD_SHORT[dow]}: ${day.off ? "выходной" : day.from + "–" + day.to})` };
}

const AGENT_TOOLS = [
  {
    name: "create_order",
    description: "Оформить заказ покупателя, как только он подтвердил товары, количество и город. Место и время передай, если уже известны; если нет — оформи без них, а после согласования вызови set_meeting.",
    input_schema: {
      type: "object",
      properties: {
        items: {
          type: "array", minItems: 1,
          items: { type: "object", properties: { product_id: { type: "integer" }, qty: { type: "integer", minimum: 1 } }, required: ["product_id", "qty"] },
        },
        city: { type: "string", enum: CITIES },
        place: { type: "string", description: "Место встречи, если уже известно: адрес, станция метро или ориентир" },
        meet_time: { type: "string", description: "Дата и время встречи, если уже согласованы: ГГГГ-ММ-ДД ЧЧ:ММ по времени магазина" },
      },
      required: ["items", "city"],
    },
  },
  {
    name: "set_meeting",
    description: "Записать согласованные время (и, если покупатель хочет другое, место) встречи для его уже оформленного заказа. Вызывай, когда покупатель назвал или подтвердил время.",
    input_schema: {
      type: "object",
      properties: {
        meet_time: { type: "string", description: "Дата и время встречи по времени магазина, формат ГГГГ-ММ-ДД ЧЧ:ММ" },
        place: { type: "string", description: "Новое место встречи, только если покупатель хочет изменить место" },
      },
      required: ["meet_time"],
    },
  },
  {
    name: "note_demand",
    description: "Записать спрос: покупатель хотел товар, которого нет в наличии в его городе или нет в каталоге. Продавец увидит это в отчёте и докупит.",
    input_schema: {
      type: "object",
      properties: {
        product: { type: "string", description: "Что хотел покупатель (название/вкус, как в каталоге или как сказал покупатель)" },
        city: { type: "string", enum: CITIES },
        qty: { type: "integer", minimum: 1 },
      },
      required: ["product"],
    },
  },
  {
    name: "notify_owner",
    description: "Передать владельцу магазина жалобу или проблему покупателя, либо вопрос, на который нет ответа в данных магазина. Владелец ответит покупателю лично.",
    input_schema: {
      type: "object",
      properties: {
        kind: { type: "string", enum: ["complaint", "question"] },
        summary: { type: "string", description: "Коротко, в чём суть: что случилось или что спрашивают" },
      },
      required: ["kind", "summary"],
    },
  },
];

function agentSystem(env, ctxData) {
  const { now, products, schedule, promos, level, from, order } = ctxData;
  const lines = (products || []).map((p) => {
    const disc = unitPromo(promos, p);
    const st = CITIES.map((c) => `${c}: ${p.stocks[c]} шт`).join(", ");
    return `[id ${p.id}] ${p.cat} · ${p.name}${p.desc ? ` (${p.desc})` : ""} — ${p.price} ${AI_CURRENCY}${disc ? ` (по акции −${disc} ${AI_CURRENCY} за шт)` : ""} · ${st}`;
  });
  const promoLines = promos.map((p) => `• ${p.title || "Акция"}${p.text ? ": " + clip(p.text, 200).replace(/\s+/g, " ") : ""}${p.endsAt ? ` (до ${shopNow(env, p.endsAt).date} ${shopNow(env, p.endsAt).time})` : ""}`);
  return `Ты — продавец-консультант магазина Ghost Shop в Telegram. Магазин продаёт жидкости для электронных сигарет и расходники в городах ${CITIES.join(" и ")}. Продажа только совершеннолетним (18+). Оплата наличными при встрече.

Сейчас ${now.date} (${WD_RU[now.dow]}), ${now.time} по времени магазина. Для расчёта: завтра — ${shopNow(env, Date.now() + 86400000).date} (${WD_RU[(now.dow + 1) % 7]}), послезавтра — ${shopNow(env, Date.now() + 2 * 86400000).date} (${WD_RU[(now.dow + 2) % 7]}).

КАК ОБЩАТЬСЯ
- Пиши по-русски, грамотно, коротко и по-дружески, как живой продавец в мессенджере. Обращайся к покупателю на «вы».
- Оформляй красиво и читаемо для Telegram:
  • разбивай ответ на короткие абзацы, между абзацами — пустая строка;
  • перечисления (товары, варианты времени, график) — каждый пункт с новой строки, начиная с «• »;
  • главное (сумму, время, место) выделяй **жирным**, но не больше 2–3 выделений в сообщении;
  • эмодзи — 1–2 на сообщение, уместно (👻 🕒 📍 💵);
  • никаких решёток, таблиц и длинных строк через точку с запятой.
- Отвечай на КАЖДЫЙ вопрос из сообщения покупателя (спросил график — покажи график списком, спросил цену — назови цену).
- Не повторяй одно и то же дважды в одном сообщении: заказ перечисляй один раз, только в блоке «Ваш заказ».
- Время и даты пиши покупателю по-человечески: «сегодня в 19:00», «завтра (вс, 6 декабря) в 18:30». Никогда не пиши покупателю формат 2026-12-06 19:00 — он только для инструментов.
- Когда повторяешь заказ перед оформлением, пиши так:
  **Ваш заказ:**
  • Товар × кол-во — сумма
  📍 Город, место
  🕒 Когда
  💵 **К оплате: сумма BYN**
  Оформляем?
- Говори только о магазине и заказах. Товары, вкусы, цены, наличие, акции и график бери ТОЛЬКО из данных ниже. Ничего не выдумывай.
- Если нужного товара нет в городе покупателя, скажи об этом и предложи похожий из наличия.

КАК ОФОРМИТЬ ЗАКАЗ
1. Сначала выясни, какие товары и сколько, и город (${CITIES.join(" или ")}). Спрашивай только то, чего не хватает. Не спрашивай телефон, фамилию и другие данные.
2. Про возраст не спрашивай. Но если покупатель сам даёт понять, что ему нет 18 (называет возраст, пишет, что школьник), — вежливо откажи и заказ не оформляй.
3. Как только товары и город понятны — коротко повтори заказ с суммой и спроси «Оформляем?». После явного согласия СРАЗУ вызывай create_order (место и время передай, если они уже известны; если нет — без них). Продавец сразу увидит заказ.
4. Потом согласуй место (адрес, метро или ориентир) и время встречи и вызови set_meeting. Время должно попадать в график и быть не в прошлом; «через час», «вечером», «завтра в 6» переводи в точные дату и время, если неясно — уточни.
5. Итоговую сумму к оплате бери из ответа create_order: туда уже входят акции и скидка уровня. После set_meeting подтверди покупателю время и место и скажи, что продавец подтвердит встречу. Не обещай написать «в личку» — вся переписка идёт здесь.
6. Если инструмент вернул ошибку — объясни покупателю простыми словами и предложи вариант.
7. Если покупатель хочет товар, которого нет в наличии в его городе или нет в каталоге, — вызови note_demand (так продавец узнает, что докупить) и предложи похожее из наличия.
- Купоны применяются только в мини-приложении магазина (кнопка «Открыть магазин»). Сам скидки не придумывай и не обещай.

ПЕРЕДАЙ ВЛАДЕЛЬЦУ (notify_owner) и скажи покупателю, что продавец скоро ответит лично:
- жалобы и проблемы: брак, не пришли на встречу, недоволен, возврат;
- вопросы, на которые нет ответа в данных ниже.

ДАННЫЕ МАГАЗИНА
Товары (наличие по городам):
${lines.join("\n") || "каталог пуст"}

График работы:
${scheduleLines(schedule).map((l) => "• " + l).join("\n") || "не задан (встречи в любое разумное время, 10:00–22:00)"}

Акции сейчас: ${promoLines.length ? "\n" + promoLines.join("\n") : "нет"}

Покупатель: ${clip([from.first_name, from.last_name].filter(Boolean).join(" "), 60) || "без имени"}; уровень ${level.icon} ${level.name}${level.disc ? `, постоянная скидка ${level.disc}%` : ""}.${order ? `

АКТИВНЫЙ ЗАКАЗ ПОКУПАТЕЛЯ (уже оформлен, заново через create_order НЕ оформляй):
${order.lines}
Итого к оплате: ${order.total} ${order.currency}. Город: ${order.city}. Место: ${order.address || "ещё не согласовано"}. Время встречи: ${order.meetTime || "ещё не согласовано"}.
Твоя задача по этому заказу: убедиться, что состав верный, и согласовать время встречи (и место, если покупатель хочет другое). Как только время понятно и попадает в график — вызови set_meeting и подтверди покупателю. Если покупатель хочет изменить состав или отменить заказ — вызови notify_owner, продавец поправит сам.` : ""}`;
}

async function callClaude(env, system, messages) {
  const r = await fetch("https://api.anthropic.com/v1/messages", {
    method: "POST",
    headers: { "x-api-key": env.ANTHROPIC_API_KEY, "anthropic-version": "2023-06-01", "content-type": "application/json" },
    body: JSON.stringify({ model: env.AI_MODEL || AI_MODEL_DEFAULT, max_tokens: 700, system, tools: AGENT_TOOLS, messages }),
  });
  const j = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error((j.error && j.error.message) || "claude_http_" + r.status);
  return j;
}

// Workers AI (бесплатный дневной лимит Cloudflare): формат сообщений как у OpenAI
const CF_TOOLS = AGENT_TOOLS.map((t) => ({ type: "function", function: { name: t.name, description: t.description, parameters: t.input_schema } }));
function parseCfReply(res, step) {
  let content = "", calls = [];
  if (res && Array.isArray(res.choices)) {
    const m = (res.choices[0] && res.choices[0].message) || {};
    content = m.content || "";
    calls = (m.tool_calls || []).map((c, i) => ({ id: c.id || `call_${step}_${i}`, name: c.function && c.function.name, args: c.function && c.function.arguments }));
  } else if (res) {
    content = typeof res.response === "string" ? res.response : "";
    calls = (res.tool_calls || []).map((c, i) => ({ id: c.id || `call_${step}_${i}`, name: c.name || (c.function && c.function.name), args: c.arguments !== undefined ? c.arguments : c.function && c.function.arguments }));
  }
  calls = calls.filter((c) => c.name).map((c) => {
    let a = c.args;
    if (typeof a === "string") { try { a = JSON.parse(a); } catch { a = {}; } }
    return { ...c, args: a && typeof a === "object" ? a : {} };
  });
  content = String(content || "").replace(/<think>[\s\S]*?<\/think>/g, "").trim();
  return { content, calls };
}
async function agentLoopCf(env, system, history, text, runTool) {
  const msgs = [{ role: "system", content: system }, ...history, { role: "user", content: text }];
  for (let step = 0; step < 5; step++) {
    // без «размышлений»: модель отвечает сразу, быстрее и в ~10 раз экономнее по бесплатному лимиту
    const ask = (max) => env.AI.run(env.CF_AI_MODEL || CF_AI_MODEL_DEFAULT, { messages: msgs, tools: CF_TOOLS, max_tokens: max, temperature: 0.3, chat_template_kwargs: { enable_thinking: false } });
    let { content, calls } = parseCfReply(await ask(900), step);
    if (!content && !calls.length) ({ content, calls } = parseCfReply(await ask(1800), step)); // пустой ответ — одна повторная попытка
    if (!calls.length) return content;
    msgs.push({ role: "assistant", content: content || "", tool_calls: calls.map((c) => ({ id: c.id, type: "function", function: { name: c.name, arguments: JSON.stringify(c.args) } })) });
    for (const c of calls) msgs.push({ role: "tool", tool_call_id: c.id, name: c.name, content: JSON.stringify(await runTool(c.name, c.args)) });
  }
  return "";
}
async function agentLoopClaude(env, system, history, text, runTool) {
  const msgs = [...history, { role: "user", content: text }];
  for (let step = 0; step < 5; step++) {
    const res = await callClaude(env, system, msgs);
    const content = res.content || [];
    msgs.push({ role: "assistant", content });
    const uses = content.filter((b) => b.type === "tool_use");
    const said = content.filter((b) => b.type === "text").map((b) => b.text).join("\n").trim();
    if (res.stop_reason !== "tool_use" || !uses.length) return said;
    const results = [];
    for (const u of uses) results.push({ type: "tool_result", tool_use_id: u.id, content: JSON.stringify(await runTool(u.name, u.input || {})) });
    msgs.push({ role: "user", content: results });
  }
  return "";
}

async function runAgentTool(env, name, input, from, products, lastText, mem) {
  if (name === "set_meeting") {
    if (!mem || !mem.order) return { ok: false, error: "У покупателя нет оформленного заказа" };
    const tcheck = checkMeetTime(env, await jget(env, "schedule"), input.meet_time);
    if (!tcheck.ok) return { ok: false, error: tcheck.error };
    const o = await jget(env, "o:" + mem.order.id);
    if (!o) return { ok: false, error: "Заказ не найден" };
    if (o.status === "cancelled") return { ok: false, error: "Этот заказ уже отменён" };
    o.meetTime = String(input.meet_time).trim();
    const place = clip(String(input.place || "").trim(), 200);
    if (place) o.customer.address = place;
    await jput(env, "o:" + o.id, o);
    Object.assign(mem.order, { meetTime: o.meetTime, address: o.customer.address });
    await sendTo(env, env.ADMIN_ID,
      `🕒 <b>Встреча согласована</b>\n\n` +
      `👤 ${esc(clip([from.first_name, from.last_name].filter(Boolean).join(" "), 60))} (${contactLink(from)})\n` +
      `📍 ${esc(o.city)}, ${esc(o.customer.address)}\n` +
      `🕒 <b>${esc(prettyMeet(env, o.meetTime))}</b>\n\n` +
      `${esc(orderLines(o))}\n` +
      `💵 <b>К оплате: ${o.total} ${esc(o.currency)}</b>`,
      o.adminMsg ? { reply_parameters: { message_id: o.adminMsg, allow_sending_without_reply: true } } : {}).catch(() => {});
    return { ok: true, meet_time: o.meetTime, meet_time_for_buyer: prettyMeet(env, o.meetTime), place: o.customer.address };
  }
  if (name === "note_demand") {
    await noteMissed(env, { n: clip(String(input.product || ""), 100), city: CITIES.includes(input.city) ? input.city : "", q: qtyOf(input.qty || 1), src: "agent" });
    return { ok: true };
  }
  if (name === "notify_owner") {
    const head = input.kind === "complaint" ? "⚠️ <b>Жалоба покупателя</b>" : "❓ <b>Вопрос, на который агент не ответил</b>";
    await sendTo(env, env.ADMIN_ID,
      `${head}\n\n👤 ${esc(clip([from.first_name, from.last_name].filter(Boolean).join(" "), 60))} (${contactLink(from)})\n\n` +
      `${esc(clip(input.summary, 800))}\n\nПоследнее сообщение: «${esc(clip(lastText, 500))}»\n\nОтветьте покупателю лично.`);
    return { ok: true, note: "Владелец получил сообщение и ответит лично" };
  }
  if (name === "create_order") {
    if (!CITIES.includes(input.city)) return { ok: false, error: "Город должен быть одним из: " + CITIES.join(", ") };
    const place = clip(String(input.place || "").trim(), 200);
    const meetIn = String(input.meet_time || "").trim();
    if (meetIn) {
      const tcheck = checkMeetTime(env, await jget(env, "schedule"), meetIn);
      if (!tcheck.ok) return { ok: false, error: tcheck.error };
    }
    const byId = new Map((products || []).map((p) => [p.id, p]));
    const items = [];
    for (const i of Array.isArray(input.items) ? input.items.slice(0, 20) : []) {
      const id = parseInt(i.product_id, 10);
      if (!byId.has(id)) return { ok: false, error: `Товара с id ${i.product_id} нет в каталоге` };
      items.push({ id, qty: qtyOf(i.qty) });
    }
    if (!items.length) return { ok: false, error: "Не выбраны товары" };
    const user = { id: from.id, first_name: from.first_name || "", last_name: from.last_name || "", username: from.username || "" };
    const res = await placeOrder(env, user, {
      customer: { first_name: user.first_name || "Покупатель", last_name: user.last_name, phone: "", address: place, city: input.city },
      items, currency: AI_CURRENCY, meetTime: meetIn,
    }, { via: "agent" });
    if (res.body.ok) {
      if (mem) {
        const o = await jget(env, "o:" + res.body.id);
        if (o) mem.order = orderMemo(o);
      }
      return {
        ok: true, total_to_pay: res.body.total, without_discounts: res.body.subtotal, discount: res.body.discount, currency: AI_CURRENCY,
        place: place || null, meet_time_for_buyer: meetIn ? prettyMeet(env, meetIn) : null,
        next_step: place && meetIn ? "Заказ оформлен со временем и местом — просто подтверди покупателю." : "Заказ оформлен. Теперь согласуй с покупателем " + (place ? "время" : "место и время") + " встречи и вызови set_meeting.",
      };
    }
    if (res.body.error === "out_of_stock") return { ok: false, error: `Не хватает товара «${res.body.name}»: в этом городе осталось ${res.body.left} шт` };
    return { ok: false, error: "Не удалось оформить заказ (" + res.body.error + ")" };
  }
  return { ok: false, error: "unknown_tool" };
}

// ---- память диалога, копии владельцу, первое сообщение после заказа ----
const orderLines = (o) => (o.items || []).map((i) => `• ${i.name} × ${i.qty} — ${round2(i.qty * i.price)} ${o.currency || AI_CURRENCY}`).join("\n");
const orderMemo = (o) => ({ id: o.id, lines: orderLines(o), total: o.total, currency: o.currency || AI_CURRENCY, city: o.city, address: o.customer.address || "", meetTime: o.meetTime || "" });
const loadMem = async (env, uid) => (await jget(env, "chat:" + uid)) || { d: "", n: 0, m: [] };
const saveMem = (env, uid, mem) => env.STORE.put("chat:" + uid, JSON.stringify(mem), { expirationTtl: CHAT_TTL });
function pushMsg(mem, role, content) {
  const last = mem.m[mem.m.length - 1];
  if (last && last.role === role) last.content += "\n" + content; // подряд одной стороны — склеиваем
  else mem.m.push({ role, content });
  while (mem.m.length > CHAT_KEEP || (mem.m.length && mem.m[0].role !== "user")) mem.m.shift();
}
const fullName = (u) => clip([u.first_name, u.last_name].filter(Boolean).join(" "), 60) || "Покупатель";
function mirrorKb(uid, hold, botMsgId) {
  if (hold === "off") return botMsgId ? { inline_keyboard: [[{ text: "🗑 Удалить ответ", callback_data: `del:${uid}:${botMsgId}` }]] } : undefined;
  const row = [{ text: hold ? "▶️ Вернуть агенту" : "✋ Перехватить", callback_data: (hold ? "go:" : "hold:") + uid }];
  if (botMsgId) row.push({ text: "🗑 Удалить ответ", callback_data: `del:${uid}:${botMsgId}` });
  return { inline_keyboard: [row] };
}
// ---- группа «диалоги»: у каждого покупателя своя тема ----
// Владелец создаёт группу, включает «Темы», добавляет бота админом и пишет в группе /connect
const tgJson = async (env, method, payload) => (await tgApi(env, method, payload)).json().catch(() => ({}));
async function buyerTopic(env, staff, from, fresh) {
  const topics = (await jget(env, "topics")) || {};
  if (topics[from.id] && !fresh) return topics[from.id];
  const name = clip(fullName(from) + (from.username ? " @" + from.username : ""), 120);
  const r = await tgJson(env, "createForumTopic", { chat_id: staff.id, name });
  if (!r.ok) return null;
  const t = r.result.message_thread_id;
  topics[from.id] = t;
  await jput(env, "topics", topics);
  await tgApi(env, "sendMessage", { chat_id: staff.id, message_thread_id: t, parse_mode: "HTML",
    text: `🧾 Диалог с покупателем ${contactLink(from)} · ID ${from.id}\nПишите в эту тему — сообщение уйдёт покупателю от магазина.` }).catch(() => {});
  return t;
}
async function staffSend(env, from, text, extra = {}) {
  const staff = await jget(env, "staff");
  if (staff && staff.id) {
    let thread = staff.forum ? await buyerTopic(env, staff, from, false) : null;
    const body = { chat_id: staff.id, text, parse_mode: "HTML", disable_web_page_preview: true, ...extra };
    let r = await tgJson(env, "sendMessage", thread ? { ...body, message_thread_id: thread } : body);
    if (!r.ok && thread && /thread|topic/i.test(r.description || "")) { // тему удалили — создаём заново
      thread = await buyerTopic(env, staff, from, true);
      if (thread) r = await tgJson(env, "sendMessage", { ...body, message_thread_id: thread });
    }
    if (r.ok) return;
  }
  await sendTo(env, env.ADMIN_ID, text, { ...extra, disable_notification: true, disable_web_page_preview: true }).catch(() => {});
}
// копия переписки: что написал покупатель и что ответил агент
async function mirrorToOwner(env, from, userText, botText, botMsgId, hold) {
  if (String(from.id) === String(env.ADMIN_ID)) return;
  await staffSend(env, from,
    `💬 ${esc(fullName(from))} · ID ${from.id}\n` +
    (userText ? `👤 ${esc(clip(userText, 1500))}\n` : "") +
    (botText ? `🤖 ${esc(clip(botText, 2000))}\n` : "") +
    (hold === "off" ? "⏸ Агент выключен (кнопка «🤖 Агент») — отвечаете вы." : hold ? "✋ Агент на паузе — отвечаете вы." : ""),
    { reply_markup: mirrorKb(from.id, hold, botMsgId) });
}
async function sendPlain(env, chatId, text, extra = {}) {
  const r = await tgApi(env, "sendMessage", { chat_id: chatId, text: clip(text, 4000), ...extra });
  const j = await r.json().catch(() => ({}));
  return j && j.result ? j.result.message_id : null;
}
// красивое сообщение (HTML); если Telegram не принял разметку — шлём простым текстом
async function sendRich(env, chatId, html, extra = {}) {
  const r = await tgApi(env, "sendMessage", { chat_id: chatId, text: clip(html, 4000), parse_mode: "HTML", disable_web_page_preview: true, ...extra });
  const j = await r.json().catch(() => ({}));
  if (j && j.result) return j.result.message_id;
  return sendPlain(env, chatId, stripTags(html), extra);
}
function hoursBlock(env, schedule) {
  const lines = scheduleLines(schedule);
  if (!lines.length) return "";
  const now = shopNow(env), d = schedule[now.dow];
  const openToday = !d.off && (toMin(d.from) > toMin(d.to) || toMin(now.time) < toMin(d.to));
  return (openToday ? `Сегодня мы на связи до <b>${d.to}</b>.\n` : "") + "График встреч:\n" + lines.map((l) => "• " + esc(l)).join("\n");
}
// бот сам пишет покупателю после заказа из мини-приложения
async function agentOutreach(env, user, o) {
  const hours = hoursBlock(env, await jget(env, "schedule"));
  const html =
    `Привет${user.first_name ? ", " + esc(user.first_name) : ""}! 👻 Это Ghost Shop\n\n` +
    `<b>Ваш заказ:</b>\n${esc(orderLines(o))}\n` +
    `💵 <b>К оплате: ${o.total} ${esc(o.currency)}</b> (наличными при встрече)\n\n` +
    `📍 <b>Где:</b> ${esc(o.city)}, ${esc(o.customer.address)}\n\n` +
    `🕒 <b>Во сколько вам удобно встретиться?</b>\n` +
    (hours ? hours + "\n\n" : "") +
    `Напишите время, например: «сегодня в 19:00» или «завтра после 18». Если что-то в заказе не так — тоже напишите.`;
  const text = stripTags(html);
  const msgId = await sendRich(env, user.id, html);
  if (!msgId) return false;
  const mem = await loadMem(env, user.id);
  mem.order = orderMemo(o);
  mem.lastBot = msgId;
  pushMsg(mem, "user", "(покупатель оформил заказ в мини-приложении)");
  pushMsg(mem, "assistant", text);
  await saveMem(env, user.id, mem);
  await mirrorToOwner(env, user, "", "Написал покупателю после заказа:\n" + text, msgId, !!mem.hold);
  return true;
}
// сообщение от продавца покупателю; подтверждаем реакцией 👍, чтобы не засорять чат
async function relayToBuyer(env, uid, text, msg) {
  const msgId = await sendPlain(env, uid, text);
  if (!msgId) {
    await tgApi(env, "sendMessage", { chat_id: msg.chat.id, message_thread_id: msg.message_thread_id, text: "Не удалось отправить: покупатель мог заблокировать бота." }).catch(() => {});
    return;
  }
  const mem = await loadMem(env, uid);
  pushMsg(mem, "assistant", text);
  mem.lastBot = msgId;
  await saveMem(env, uid, mem);
  const r = await tgJson(env, "setMessageReaction", { chat_id: msg.chat.id, message_id: msg.message_id, reaction: [{ type: "emoji", emoji: "👍" }] });
  if (!r.ok) await tgApi(env, "sendMessage", { chat_id: msg.chat.id, message_thread_id: msg.message_thread_id, text: "✅ Отправлено покупателю" }).catch(() => {});
}
const idFromReply = (msg) => {
  const src = msg.reply_to_message && (msg.reply_to_message.text || msg.reply_to_message.caption || "");
  const m = /\bID (\d{3,15})\b/.exec(src || "");
  return m ? Number(m[1]) : null;
};
// владелец ответил (Reply) в личке на копию диалога или на заказ — пересылаем покупателю
async function ownerReply(env, msg, text) {
  const uid = idFromReply(msg);
  if (!uid) return false;
  await relayToBuyer(env, uid, text, msg);
  return true;
}
// сообщения в группе «диалоги»
async function staffHandle(env, msg) {
  const chat = msg.chat || {}, from = msg.from || {};
  const text = typeof msg.text === "string" ? msg.text.trim() : "";
  const isOwner = String(from.id) === String(env.ADMIN_ID);
  const note = (t) => tgApi(env, "sendMessage", { chat_id: chat.id, message_thread_id: msg.message_thread_id, text: t }).catch(() => {});
  if (/^\/connect\b/.test(text)) {
    if (!isOwner) return;
    await jput(env, "staff", { id: chat.id, forum: !!chat.is_forum });
    await note(chat.is_forum
      ? "✅ Группа подключена. У каждого покупателя будет своя тема: там видно, что он пишет и что отвечает агент. Пишите в тему — сообщение уйдёт покупателю от магазина."
      : "✅ Группа подключена. Совет: включите «Темы» в настройках группы и снова отправьте /connect — тогда у каждого покупателя будет своя тема. Пока копии будут приходить сюда; чтобы ответить покупателю, сделайте Reply на копию.");
    return;
  }
  if (/^\/disconnect\b/.test(text)) {
    if (!isOwner) return;
    await env.STORE.delete("staff");
    await note("Группа отключена: копии диалогов снова будут приходить в личный чат с ботом (без звука).");
    return;
  }
  const staff = await jget(env, "staff");
  if (!staff || staff.id !== chat.id || !text || from.is_bot || text.startsWith("/")) return;
  let uid = idFromReply(msg);
  if (!uid && msg.is_topic_message && msg.message_thread_id) {
    const topics = (await jget(env, "topics")) || {};
    const k = Object.keys(topics).find((x) => topics[x] === msg.message_thread_id);
    if (k) uid = Number(k);
  }
  if (uid) await relayToBuyer(env, uid, clip(text, 3500), msg);
}
// кнопки под копией диалога: перехватить / вернуть агенту / удалить ответ
async function mirrorButton(env, cq, act, uid, botMsgId) {
  const answer = (text) => tgApi(env, "answerCallbackQuery", { callback_query_id: cq.id, text }).catch(() => {});
  const mem = await loadMem(env, uid);
  if (act === "del") {
    const r = await (await tgApi(env, "deleteMessage", { chat_id: uid, message_id: botMsgId })).json().catch(() => ({}));
    if (r.ok && mem.lastBot === botMsgId) {
      const last = mem.m[mem.m.length - 1];
      if (last && last.role === "assistant") mem.m.pop();
      mem.lastBot = null;
      await saveMem(env, uid, mem);
    }
    await answer(r.ok ? "Сообщение удалено у покупателя" : "Не удалось удалить (прошло больше 48 часов?)");
    return;
  }
  mem.hold = act === "hold";
  await saveMem(env, uid, mem);
  await answer(mem.hold ? "Агент молчит в этом диалоге — отвечаете вы" : "Агент снова отвечает покупателю");
  if (cq.message) {
    const row = ((cq.message.reply_markup && cq.message.reply_markup.inline_keyboard) || [[]])[0] || [];
    const del = row.find((b) => /^del:/.test(b.callback_data || ""));
    await tgApi(env, "editMessageReplyMarkup", {
      chat_id: cq.message.chat.id, message_id: cq.message.message_id,
      reply_markup: mirrorKb(uid, mem.hold, del ? Number(del.callback_data.split(":")[2]) : null),
    }).catch(() => {});
  }
}

async function agentHandle(env, msg) {
  const chat = msg.chat || {}, from = msg.from || {};
  if (chat.type !== "private" || !from.id || from.is_bot) return;
  const say = (text, extra = {}) => tgApi(env, "sendMessage", { chat_id: chat.id, text: clip(text, 4000), ...extra });

  let text = typeof msg.text === "string" ? msg.text.trim() : "";
  if (!text && msg.location) text = `(покупатель отправил геолокацию: ${msg.location.latitude}, ${msg.location.longitude})`;
  if (!text && msg.caption) text = msg.caption.trim();

  const isOwner = String(from.id) === String(env.ADMIN_ID);
  if (isOwner && text && msg.reply_to_message && env.STORE && (await ownerReply(env, msg, clip(text, 3500)))) return;
  if (isOwner && text && env.STORE && (await adminMenu(env, msg, text))) return;

  if (/^\/start\b/.test(text)) {
    const base = await appBase(env);
    await say("Привет! Это Ghost Shop 👻 Напишите, что хотите заказать, в каком городе и когда удобно встретиться, — я всё оформлю. Или выберите товары в магазине:",
      base ? { reply_markup: { inline_keyboard: [[{ text: "🛍 Открыть магазин", url: base + "?startapp=shop" }]] } } : {});
    return;
  }
  if (!text) { await say("Пока я понимаю только текст 🙂 Напишите, пожалуйста, словами."); return; }
  text = clip(text, 1500);

  if ((!env.ANTHROPIC_API_KEY && !env.AI) || !env.STORE) {
    await say("Спасибо за сообщение! Продавец скоро ответит вам 👻");
    await sendTo(env, env.ADMIN_ID, `💬 Сообщение от ${contactLink(from)} (агент выключен: нет привязки Workers AI «AI» и ключа ANTHROPIC_API_KEY):\n${esc(text)}`).catch(() => {});
    return;
  }

  const now = shopNow(env);
  const mem = await loadMem(env, from.id);
  if (!isOwner && !mem.hold && (await jget(env, "agentOff"))) {
    // агент выключен владельцем: короткий автоответ (не чаще раза в 3 часа), сообщение — владельцу
    if (!mem.offNote || Date.now() - mem.offNote > 3 * 3600 * 1000) { await say("Спасибо за сообщение! Продавец скоро ответит вам 👻"); mem.offNote = Date.now(); }
    pushMsg(mem, "user", text);
    await saveMem(env, from.id, mem);
    await mirrorToOwner(env, from, text, "", null, "off");
    return;
  }
  if (mem.hold && !isOwner) {
    // владелец перехватил диалог: агент молчит, сообщение уходит владельцу
    pushMsg(mem, "user", text);
    await saveMem(env, from.id, mem);
    await mirrorToOwner(env, from, text, "", null, true);
    return;
  }
  if (mem.d !== now.date) { mem.d = now.date; mem.n = 0; }
  if (mem.n >= AI_DAILY_LIMIT && String(from.id) !== String(env.ADMIN_ID)) {
    await say("На сегодня я ответил на много сообщений 🙂 Продавец скоро напишет вам лично.");
    return;
  }
  mem.n += 1;

  tgApi(env, "sendChatAction", { chat_id: chat.id, action: "typing" }).catch(() => {});

  const [products, schedule, promosAll, cfg, bs] = await Promise.all([
    loadStore(env), jget(env, "schedule"), jget(env, "promos"), getCfg(env), jget(env, "bstat"),
  ]);
  const promos = activeOnly(promosAll, Date.now());
  const level = levelInfo(cfg, lvCount(cfg, (bs || {})[from.id]));
  const system = agentSystem(env, { now, products: products || [], schedule, promos, level, from, order: mem.order });

  const runTool = async (name, input) => {
    try { return await runAgentTool(env, name, input, from, products, text, mem); }
    catch (e) { return { ok: false, error: "Ошибка: " + (e && e.message) }; }
  };
  let answer = "";
  try {
    answer = env.ANTHROPIC_API_KEY
      ? await agentLoopClaude(env, system, mem.m, text, runTool)
      : await agentLoopCf(env, system, mem.m, text, runTool);
  } catch (e) {
    console.log("ai error", e && e.message);
    await say("Секунду, у меня заминка 🙏 Продавец скоро ответит вам лично.");
    await sendTo(env, env.ADMIN_ID, `⚠️ ИИ-агент не смог ответить (${esc(clip(e && e.message, 200))}).\nСообщение от ${contactLink(from)} · ID ${from.id}:\n${esc(text)}\n\n↩️ Ответьте на это сообщение — текст уйдёт покупателю.`).catch(() => {});
    pushMsg(mem, "user", text);
    await saveMem(env, from.id, mem);
    return;
  }
  answer = String(answer || "").trim();
  if (!answer) {
    await say("Секунду, уточню у продавца 🙏 Он скоро ответит вам.");
    await sendTo(env, env.ADMIN_ID, `⚠️ ИИ-агент не смог сформулировать ответ.\nСообщение от ${contactLink(from)} · ID ${from.id}:\n${esc(text)}\n\n↩️ Ответьте на это сообщение — текст уйдёт покупателю.`).catch(() => {});
    pushMsg(mem, "user", text);
    await saveMem(env, from.id, mem);
    return;
  }
  const botMsgId = await sendRich(env, chat.id, fmtReply(answer));
  answer = answer.replace(/\*\*/g, "");

  // в памяти храним только текст переписки
  pushMsg(mem, "user", text);
  pushMsg(mem, "assistant", answer);
  mem.lastBot = botMsgId;
  await saveMem(env, from.id, mem);
  await mirrorToOwner(env, from, text, answer, botMsgId, false);
}

// =====================================================================
// Учёт продаж для сайта отчёта: продажа = заказ, подтверждённый «✅ Подтвердить»
// =====================================================================
const WEBAPP_URL_DEFAULT = "https://arsenishutau1-byte.github.io/new-gost-shop/";
const monthKey = (env, ts) => shopNow(env, ts).date.slice(0, 7);
async function ledgerStart(env) {
  let st = await jget(env, "salesStart");
  if (!st) { st = Date.now(); await jput(env, "salesStart", st); }
  return st;
}
async function recordLedger(env, o) {
  try {
    await ledgerStart(env);
    const ts = o.doneAt || Date.now();
    const k = "sales:" + monthKey(env, ts);
    const list = (await jget(env, k)) || [];
    if (list.some((x) => x.id === o.id)) return;
    const c = o.customer || {};
    list.push({
      id: o.id, ts, created: o.ts || null, uid: o.userId, user: o.username || "",
      name: clip([c.first_name, c.last_name].filter(Boolean).join(" "), 80), city: o.city, via: o.via || "app",
      place: c.address || "", meet: o.meetTime || "",
      items: (o.items || []).map((i) => ({ n: i.name, c: i.cat, q: i.qty, p: i.price })),
      sub: o.subtotal, promo: o.promoDiscount || 0, level: o.levelDiscount || 0, levelPct: o.levelPct || 0,
      coupon: o.couponDiscount || 0, couponPct: o.couponPct || 0, total: o.total, cur: o.currency || AI_CURRENCY,
    });
    await jput(env, k, list);
  } catch (e) { console.log("ledger", e && e.message); }
}
// упущенный спрос: хотели, но не было в наличии
async function noteMissed(env, rec) {
  try {
    if (!env.STORE) return;
    const k = "missed:" + monthKey(env, Date.now());
    const l = (await jget(env, k)) || [];
    l.push({ ts: Date.now(), ...rec });
    await jput(env, k, l.slice(-2000));
  } catch {}
}
async function loadByPrefix(env, prefix) {
  const { keys } = await env.STORE.list({ prefix });
  const parts = await Promise.all(keys.map((k) => jget(env, k.name)));
  return parts.flatMap((x) => (Array.isArray(x) ? x : []));
}
function randomKey() {
  const a = new Uint8Array(18); crypto.getRandomValues(a);
  return [...a].map((b) => b.toString(16).padStart(2, "0")).join("");
}
async function reportLink(env, reset) {
  let k = await jget(env, "statsKey");
  if (!k || reset) { k = randomKey(); await jput(env, "statsKey", k); }
  return (env.WEBAPP_URL || WEBAPP_URL_DEFAULT) + "stats.html#k=" + k;
}
const money = (n) => (Math.round(n * 100) / 100).toLocaleString("ru-RU", { maximumFractionDigits: 2 });
function sumUp(list) {
  const r = { n: list.length, rev: 0, units: 0, disc: 0 };
  for (const x of list) { r.rev += x.total; r.disc += (x.promo || 0) + (x.level || 0) + (x.coupon || 0); r.units += x.items.reduce((t, i) => t + i.q, 0); }
  return r;
}

// ---- кнопки владельца в боте ----
const ADMIN_BTN = { report: "📊 Отчёт", orders: "📦 Заказы", shop: "🛍 Магазин", agent: "🤖 Агент" };
const adminKb = () => ({
  keyboard: [[{ text: ADMIN_BTN.report }, { text: ADMIN_BTN.orders }], [{ text: ADMIN_BTN.shop }, { text: ADMIN_BTN.agent }]],
  resize_keyboard: true, is_persistent: true,
});
async function sendReport(env, chatId) {
  const [sales, missed, start] = await Promise.all([loadByPrefix(env, "sales:"), loadByPrefix(env, "missed:"), ledgerStart(env)]);
  const now = shopNow(env), today = sales.filter((x) => shopNow(env, x.ts).date === now.date);
  const week = sales.filter((x) => x.ts >= Date.now() - 7 * 86400000);
  const [t, w, a] = [sumUp(today), sumUp(week), sumUp(sales)];
  const top = {};
  for (const x of sales) for (const i of x.items) top[i.n] = (top[i.n] || 0) + i.q;
  const topLines = Object.entries(top).sort((p, q) => q[1] - p[1]).slice(0, 5).map(([n, q]) => `• ${esc(n)} — ${q} шт`);
  const sd = shopNow(env, start).date.split("-").map(Number);
  const cur = (sales[0] && sales[0].cur) || AI_CURRENCY;
  const html =
    `📊 <b>Отчёт Ghost Shop</b>\n<i>учёт с ${sd[2]} ${MONTHS_GEN[sd[1] - 1]} ${sd[0]}</i>\n\n` +
    `<b>Сегодня:</b> ${money(t.rev)} ${cur} · ${t.n} прод.\n` +
    `<b>7 дней:</b> ${money(w.rev)} ${cur} · ${w.n} прод.\n` +
    `<b>Всё время:</b> ${money(a.rev)} ${cur} · ${a.n} прод. · ${a.units} шт\n` +
    (a.n ? `<b>Средний чек:</b> ${money(a.rev / a.n)} ${cur}\n` : "") +
    (a.disc ? `🎁 Скидки покупателям: ${money(a.disc)} ${cur}\n` : "") +
    (topLines.length ? `\n🔥 <b>Спрос:</b>\n${topLines.join("\n")}\n` : "\nПродаж пока нет — они появятся после «✅ Подтвердить».\n") +
    (missed.length ? `\n😕 Не хватило товара: ${missed.length} раз(а) — подробно на сайте\n` : "");
  await tgApi(env, "sendMessage", {
    chat_id: chatId, text: html, parse_mode: "HTML",
    reply_markup: { inline_keyboard: [[{ text: "🌐 Открыть полный отчёт", url: await reportLink(env, false) }], [{ text: "🔄 Сменить ссылку", callback_data: "rk" }]] },
  });
}
async function sendActiveOrders(env, chatId) {
  const { keys } = await env.STORE.list({ prefix: "o:" });
  const all = (await Promise.all(keys.slice(-80).map((k) => jget(env, k.name)))).filter((o) => o && o.status === "new");
  if (!all.length) { await tgApi(env, "sendMessage", { chat_id: chatId, text: "📦 Активных заказов нет 👻" }); return; }
  all.sort((p, q) => (p.meetTime || "9999").localeCompare(q.meetTime || "9999") || p.ts - q.ts);
  const blocks = all.slice(0, 15).map((o, n) => {
    const c = o.customer || {};
    return `<b>${n + 1}. ${esc(clip([c.first_name, c.last_name].filter(Boolean).join(" "), 60))}</b>${o.username ? " (@" + esc(o.username) + ")" : ""}\n` +
      `📍 ${esc(o.city)}, ${c.address ? esc(c.address) : "<i>место согласовывается</i>"}\n` +
      `🕒 ${o.meetTime ? "<b>" + esc(prettyMeet(env, o.meetTime)) + "</b>" : "<i>время согласовывается</i>"}\n` +
      `${esc(orderLines(o))}\n💵 <b>${o.total} ${esc(o.currency)}</b>`;
  });
  await tgApi(env, "sendMessage", {
    chat_id: chatId, parse_mode: "HTML",
    text: `📦 <b>Активные заказы: ${all.length}</b>\n\n${blocks.join("\n\n")}\n\nПодтверждайте кнопкой в сообщении о заказе после получения денег.`,
  });
}
async function sendAgentToggle(env, chatId) {
  const off = !!(await jget(env, "agentOff"));
  await tgApi(env, "sendMessage", {
    chat_id: chatId, parse_mode: "HTML",
    text: off
      ? "🤖 Агент <b>выключен</b>: покупатели получают «продавец скоро ответит», а их сообщения приходят вам."
      : "🤖 Агент <b>включён</b>: сам отвечает покупателям и договаривается о встречах.",
    reply_markup: { inline_keyboard: [[off ? { text: "▶️ Включить агента", callback_data: "ag:on" } : { text: "⏸ Выключить агента", callback_data: "ag:off" }]] },
  });
}
// нажатие кнопки владельца; true — сообщение обработано
async function adminMenu(env, msg, text) {
  const chatId = msg.chat.id;
  if (/^\/(start|menu)\b/.test(text)) {
    await jput(env, "adminKb", 1);
    await tgApi(env, "sendMessage", { chat_id: chatId, text: "Меню владельца 👇 Кнопки всегда внизу чата.", reply_markup: adminKb() });
    return true;
  }
  if (!(await jget(env, "adminKb"))) {
    await jput(env, "adminKb", 1);
    await tgApi(env, "sendMessage", { chat_id: chatId, text: "Добавил кнопки владельца внизу чата 👇", reply_markup: adminKb() });
  }
  if (text === ADMIN_BTN.report) { await sendReport(env, chatId); return true; }
  if (text === ADMIN_BTN.orders) { await sendActiveOrders(env, chatId); return true; }
  if (text === ADMIN_BTN.agent) { await sendAgentToggle(env, chatId); return true; }
  if (text === ADMIN_BTN.shop) {
    await tgApi(env, "sendMessage", { chat_id: chatId, text: "🛍 Магазин и админка:", reply_markup: { inline_keyboard: [[{ text: "Открыть магазин", web_app: { url: env.WEBAPP_URL || WEBAPP_URL_DEFAULT } }]] } });
    return true;
  }
  return false;
}
async function ownerButton(env, cq, data) {
  const answer = (t) => tgApi(env, "answerCallbackQuery", { callback_query_id: cq.id, text: t }).catch(() => {});
  if (data === "rk") {
    const url = await reportLink(env, true);
    await answer("Новая ссылка готова, старая больше не работает");
    if (cq.message) await tgApi(env, "editMessageReplyMarkup", { chat_id: cq.message.chat.id, message_id: cq.message.message_id,
      reply_markup: { inline_keyboard: [[{ text: "🌐 Открыть полный отчёт", url }], [{ text: "🔄 Сменить ссылку", callback_data: "rk" }]] } }).catch(() => {});
    return;
  }
  const off = data === "ag:off";
  if (off) await jput(env, "agentOff", 1); else await env.STORE.delete("agentOff");
  await answer(off ? "Агент выключен" : "Агент включён");
  if (cq.message) await tgApi(env, "deleteMessage", { chat_id: cq.message.chat.id, message_id: cq.message.message_id }).catch(() => {});
  await sendAgentToggle(env, cq.from.id);
}

// ---- оформление заказа: общее для мини-приложения и ИИ-агента ----
// order: { customer: {first_name, last_name, phone, address, city}, items: [{id, qty}], coupon?, currency, meetTime? }
async function placeOrder(env, user, order, opts = {}) {
    const c = order.customer || {};
    const items = Array.isArray(order.items) ? order.items.slice(0, 50) : [];
    if (!items.length) return { code: 400, body: { ok: false, error: "bad_order" } };
    const viaAgent = opts.via === "agent";
    const meetTime = clip(order.meetTime, 40);

    const city = cityOf(c.city);
    const store = await loadStore(env);
    const byId = new Map((store || []).map((p) => [p.id, p]));

    for (const i of items) {
      const p = byId.get(parseInt(i.id, 10));
      if (p && qtyOf(i.qty) > p.stocks[city]) {
        await noteMissed(env, { n: p.name, city, q: qtyOf(i.qty), left: p.stocks[city], src: viaAgent ? "agent" : "app" });
        return { code: 409, body: { ok: false, error: "out_of_stock", name: p.name, left: p.stocks[city] } };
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
      if (!couponRec) return { code: 400, body: { ok: false, error: "bad_coupon" } };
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
      (viaAgent ? "🛍 <b>Новый заказ</b> · 🤖 через ИИ-агента в чате\n\n" : "🛍 <b>Новый заказ</b>\n\n") +
      `👤 ${esc(clip(c.first_name, 60))} ${esc(clip(c.last_name || "", 60))}\n` +
      (c.phone ? `📞 ${esc(clip(c.phone, 30))}\n` : "") +
      `🏙 ${esc(city)}\n` +
      `📍 ${c.address ? esc(clip(c.address, 200)) : "<i>место согласовывается</i>"}\n` +
      (meetTime ? `🕒 Встреча: <b>${esc(prettyMeet(env, meetTime))}</b>\n` : "🕒 <i>время согласовывается — агент напишет ответом на это сообщение</i>\n") +
      "💵 Оплата: наличными\n\n" +
      "<b>Состав:</b>\n" + lines.join("\n") + "\n\n" +
      (promoDiscount ? `🔥 Акция${promoTitles.length ? " «" + esc(promoTitles.join("», «")) + "»" : ""}: −${promoDiscount} ${esc(currency)}\n` : "") +
      (levelDiscount ? `🏅 Скидка уровня ${esc(lv.icon)} ${esc(lv.name)} −${lv.disc}%: −${levelDiscount} ${esc(currency)}\n` : "") +
      (couponRec ? `🎟 Купон −${couponRec.pct}%: −${couponDiscount} ${esc(currency)}\n` : "") +
      `<b>Итого к оплате: ${payable} ${esc(currency)}</b>\n\n` +
      `Telegram: ${contactLink(user)} · ID ${user.id}\n\n` +
      (withButtons ? "После получения денег нажмите кнопку ниже." : "После получения денег подтвердите заказ: Профиль → Управление магазином.");

    const res = await sendTo(env, env.ADMIN_ID, text, withButtons
      ? { reply_markup: { inline_keyboard: [[{ text: "✅ Подтвердить", callback_data: "ok:" + orderId }, { text: "✖ Отменить", callback_data: "no:" + orderId }]] } }
      : {});
    if (!res.ok) return { code: 502, body: { ok: false, error: "telegram_failed" } };
    let adminMsg = null;
    try { const rj = await res.clone().json(); adminMsg = rj && rj.result ? rj.result.message_id : null; } catch {}

    let savedOrder = null;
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
        savedOrder = {
          id, ts: Date.now(), userId: user.id, username: user.username || "",
          customer: { first_name: clip(c.first_name, 60), last_name: clip(c.last_name || "", 60), phone: clip(c.phone || "", 30), address: clip(c.address, 200) },
          city, meetTime, adminMsg, via: viaAgent ? "agent" : "app", items: rec, total: payable, subtotal: total, discount, promoDiscount, levelDiscount, levelPct: lv.disc, couponDiscount, couponId: couponRec ? couponRec.id : null, couponPct: couponRec ? couponRec.pct : 0, currency, status: "new", liquid: rec.some((i) => i.cat === LIQUID),
        };
        await jput(env, "o:" + id, savedOrder);
        if (couponRec) { couponRec.used = true; couponRec.orderId = id; await jput(env, "c:" + user.id, couponList); }
        if (!(await jget(env, "u:" + user.id))) await jput(env, "u:" + user.id, { ref: null });
      } catch {}
    }

    if (!viaAgent) {
      // бот сам пишет покупателю: сверяет заказ и спрашивает время встречи
      const sent = savedOrder ? await agentOutreach(env, user, savedOrder).catch((e) => { console.log("outreach", e && e.message); return false; }) : false;
      if (!sent) await sendTo(env, user.id, "Спасибо! Заказ принят, мы скоро свяжемся с вами 👻").catch(() => {});
    }
    return { code: 200, body: { ok: true, id: orderId, total: payable, subtotal: total, discount, currency } };
}

export default {
  async fetch(request, env, ctx) {
    if (request.method === "OPTIONS") return new Response(null, { headers: CORS });
    if (request.method !== "POST") return reply({ ok: true, service: "ghost-shop-orders" });

    let body;
    try { body = await request.json(); } catch { return reply({ ok: false, error: "bad_json" }, 400); }

    if (body && body.update_id !== undefined) return handleUpdate(request, env, body, ctx);
    const action = body.action || "order";
    const auth = await verifyInitData(body.initData || "", env.BOT_TOKEN);
    const user = auth && auth.user;
    const isAdmin = !!user && String(user.id) === String(env.ADMIN_ID);

    const send = (chat_id, text, extra = {}) => sendTo(env, chat_id, text, extra);
    const contactOf = contactLink;
    const goodCustomer = (c) => c && c.first_name && c.last_name && c.phone && c.address;

    // --- данные для сайта отчёта (доступ по секретному ключу из кнопки «📊 Отчёт») ---
    if (action === "sales_report") {
      if (!env.STORE) return reply({ ok: false, error: "no_kv" }, 500);
      const sk = await jget(env, "statsKey");
      if (!sk || typeof body.key !== "string" || body.key !== sk) return reply({ ok: false, error: "forbidden" }, 403);
      const [sales, missed, start] = await Promise.all([loadByPrefix(env, "sales:"), loadByPrefix(env, "missed:"), ledgerStart(env)]);
      return reply({ ok: true, start, now: Date.now(), tz: env.TZ || "Europe/Minsk", sales, missed, cities: CITIES });
    }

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
        url: new URL(request.url).origin + "/", secret_token: await webhookSecret(env), allowed_updates: ["callback_query", "message"],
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

    // --- заказ из мини-приложения ---
    const order = body.order || {};
    if (!goodCustomer(order.customer)) return reply({ ok: false, error: "bad_order" }, 400);
    const placed = await placeOrder(env, user, order);
    return reply(placed.body, placed.code);
  },
};