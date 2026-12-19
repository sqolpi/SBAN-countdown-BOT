// すべあな界隈カウントダウン → 各サーバーの設定(KV)に従って Discord に通知する
const SITE = "https://sqolpi.github.io/SBAN-countdown/data/";
const { DISCORD_TOKEN, CF_ACCOUNT_ID, CF_API_TOKEN, KV_NAMESPACE_ID } = process.env;
const DRY = process.env.DRY_RUN === "1";
const UA = "DiscordBot (https://github.com/, 1.0) sban-watch";
const JST_OFFSET = 9 * 3600 * 1000;

for (const [k, v] of Object.entries({ DISCORD_TOKEN, CF_ACCOUNT_ID, CF_API_TOKEN, KV_NAMESPACE_ID })) {
  if (!v) { console.error(`環境変数 ${k} が未設定です`); process.exit(1); }
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// ---------- Cloudflare KV (REST API) ----------
const kvBase = `https://api.cloudflare.com/client/v4/accounts/${CF_ACCOUNT_ID}/storage/kv/namespaces/${KV_NAMESPACE_ID}`;
const cf = (path, init = {}) =>
  fetch(kvBase + path, { ...init, headers: { Authorization: `Bearer ${CF_API_TOKEN}`, ...(init.headers || {}) } });

async function kvList(prefix) {
  const keys = [];
  let cursor;
  do {
    const q = new URLSearchParams({ prefix, limit: "1000" });
    if (cursor) q.set("cursor", cursor);
    const r = await cf("/keys?" + q);
    if (!r.ok) throw new Error(`KV list failed: ${r.status} ${await r.text()}`);
    const j = await r.json();
    keys.push(...j.result.map((k) => k.name));
    cursor = j.result_info && j.result_info.cursor;
  } while (cursor);
  return keys;
}
async function kvGet(key) {
  const r = await cf("/values/" + encodeURIComponent(key));
  if (r.status === 404) return null;
  if (!r.ok) throw new Error(`KV get failed: ${r.status}`);
  return r.text();
}
async function kvPut(key, value) {
  const r = await cf("/values/" + encodeURIComponent(key), { method: "PUT", headers: { "Content-Type": "text/plain" }, body: value });
  if (!r.ok) throw new Error(`KV put failed: ${r.status} ${await r.text()}`);
}

// ---------- Discord ----------
const isForum = (t) => t === 15 || t === 16; // フォーラム/メディアは「投稿(スレッド)」として送る

async function discordApi(method, path, body) {
  for (let i = 0; i < 3; i++) {
    const r = await fetch("https://discord.com/api/v10" + path, {
      method,
      headers: { Authorization: `Bot ${DISCORD_TOKEN}`, "Content-Type": "application/json", "User-Agent": UA },
      body: body ? JSON.stringify(body) : undefined,
    });
    if (r.status === 429) {
      const j = await r.json().catch(() => ({}));
      await sleep(((j.retry_after || 2) + 0.5) * 1000);
      continue;
    }
    if (!r.ok) throw new Error(`Discord ${r.status}: ${(await r.text()).slice(0, 200)}`);
    return r.json();
  }
  throw new Error("Discord rate limit: giving up");
}

// チャンネル情報（種別・必須タグ）。同じ実行中は使い回す
const chanCache = new Map();
async function chanInfo(cid) {
  if (!chanCache.has(cid)) chanCache.set(cid, await discordApi("GET", `/channels/${cid}`));
  return chanCache.get(cid);
}

const noMention = { parse: [] }; // 曲名に @everyone 等が入っていても発動させない

// 1つの通知（複数メッセージに分割あり）を、通知先の種類に合わせて送る
async function post(cid, route, title, header, lines) {
  if (!lines.length) return;
  const chunks = [];
  let cur = header;
  for (const ln of lines) {
    if (cur.length + ln.length + 1 > 1900) { chunks.push(cur); cur = ""; }
    cur += (cur ? "\n" : "") + ln;
  }
  chunks.push(cur);

  if (DRY) { console.log(`--- (dry run) #${cid}${isForum(route.type) ? " [forum post: " + title + "]" : ""} ---\n${chunks.join("\n=====\n")}`); return; }

  let dest = cid;
  let type = route.type;
  let info = null;
  if (type == null || isForum(type)) { info = await chanInfo(cid); type = info.type; }

  let rest = chunks;
  if (isForum(type)) {
    // フォーラム: 1通目で新しい投稿を作り、残りはその投稿に続ける
    const body = { name: title.slice(0, 100), message: { content: chunks[0], allowed_mentions: noMention } };
    if (info.flags && (info.flags & (1 << 4))) { // 投稿にタグが必須のフォーラム
      const tag = (info.available_tags || []).find((t) => !t.moderated);
      if (!tag) throw new Error("このフォーラムは投稿にタグが必須ですが、BOTが使えるタグがありません");
      body.applied_tags = [tag.id];
    }
    const thread = await discordApi("POST", `/channels/${cid}/threads`, body);
    dest = thread.id;
    rest = chunks.slice(1);
    await sleep(400);
  }
  for (const c of rest) {
    await discordApi("POST", `/channels/${dest}/messages`, { content: c, allowed_mentions: noMention });
    await sleep(400);
  }
}

// ---------- サイトのデータ ----------
async function getJson(name, optional = false) {
  try {
    const r = await fetch(SITE + name, { headers: { "User-Agent": "sban-watch-bot/2.0", "Cache-Control": "no-cache" } });
    if (!r.ok) throw new Error(String(r.status));
    return await r.json();
  } catch (e) {
    if (optional) return null;
    throw new Error(`${name} の取得に失敗: ${e.message}`);
  }
}

// サイト本体と同じ表示条件（節目の95%以上、または残り1000再生以内）
const isShown = (x, w) => {
  const r = x.n - x.views;
  return r > 0 && r <= Math.min((x.n * (100 - (w.show_pct || 95))) / 100, w.show_cap || 1000);
};

function matches(x, channels, cfg) {
  const names = [x.author, (channels[x.ch] || {}).name].filter(Boolean).map((s) => s.toLowerCase());
  return cfg.creators.some((c) => {
    c = c.toLowerCase();
    return cfg.match === "exact" ? names.includes(c) : names.some((n) => n.includes(c));
  });
}

const who = (x, channels) => (channels[x.ch] || {}).name || x.author || "?";
const url = (x) => `<https://www.youtube.com/watch?v=${x.vid}>`;
const lineWatch = (x, ch) => `・**${x.title}** / ${who(x, ch)}\n　${x.n.toLocaleString("ja-JP")}再生まであと **${(x.n - x.views).toLocaleString("ja-JP")}**（現在 ${x.views.toLocaleString("ja-JP")}）${url(x)}`;
const lineDone = (x, ch) => `・**${x.title}** / ${who(x, ch)}\n　**${x.n.toLocaleString("ja-JP")}再生を達成！**（現在 ${x.views.toLocaleString("ja-JP")}）${url(x)}`;

// ---------- チャンネルごとの処理 ----------
const stamp = (now) => { const j = new Date(now.getTime() + JST_OFFSET); return `${j.getUTCMonth() + 1}/${j.getUTCDate()} ${j.getUTCHours()}時`; };

// 旧形式（サーバー1設定）も読めるようにそろえる
function routesOf(raw) {
  const saved = JSON.parse(raw);
  if (saved.routes) return saved.routes;
  if (saved.channel_id) { const { channel_id, ...rest } = saved; return { [channel_id]: rest }; }
  return {};
}

async function processRoute(gid, cid, route, site, now) {
  const { watch, achieved, channels } = site;
  const cfg = { match: "contains", on_new_entry: true, on_achieved: true, digest_hours_jst: [], ...route };
  if (!(cfg.creators || []).length) return "skip(製作者が未設定)";

  const stateKey = `state:${gid}:${cid}`;
  const stateRaw = await kvGet(stateKey);
  const state = stateRaw ? JSON.parse(stateRaw) : { last_updated: null, cfg_sig: null, notified: [], digest_sent: null };
  const before = JSON.stringify(state);

  let shown = watch.items.filter((x) => isShown(x, watch) && matches(x, channels, cfg));
  if (cfg.max_remaining) shown = shown.filter((x) => x.n - x.views <= cfg.max_remaining);
  if (cfg.min_milestone) shown = shown.filter((x) => x.n >= cfg.min_milestone);
  shown.sort((a, b) => a.n - a.views - (b.n - b.views));

  // サイトが更新された、または設定が変わった時にだけ新規/達成をチェック
  const sig = JSON.stringify([cfg.creators, cfg.match, cfg.max_remaining, cfg.min_milestone]);
  const dirty = state.last_updated !== watch.updated || state.cfg_sig !== sig;
  const errors = [];

  if (dirty) {
    try {
      if (cfg.on_new_entry) {
        const fresh = shown.filter((x) => !state.notified.includes(`new:${x.vid}:${x.n}`));
        await post(cid, cfg, `📣 節目間近 ${stamp(now)}`, "📣 **節目間近リストに登場しました**", fresh.map((x) => lineWatch(x, channels)));
        state.notified.push(...fresh.map((x) => `new:${x.vid}:${x.n}`));
      }
      if (cfg.on_achieved) {
        const done = ((achieved && achieved.items) || []).filter((x) => {
          if (!matches(x, channels, cfg)) return false;
          if (cfg.min_milestone && x.n < cfg.min_milestone) return false;
          return !state.notified.includes(`done:${x.vid}:${x.n}`);
        });
        await post(cid, cfg, `🎉 節目達成 ${stamp(now)}`, "🎉 **節目達成！**", done.map((x) => lineDone(x, channels)));
        state.notified.push(...done.map((x) => `done:${x.vid}:${x.n}`));
      }
      state.last_updated = watch.updated;
      state.cfg_sig = sig;
    } catch (e) { errors.push(e.message); }
  }

  // 定時まとめ報告
  const jst = new Date(now.getTime() + JST_OFFSET);
  const slot = jst.toISOString().slice(0, 13); // 例: 2026-12-20T09
  if ((cfg.digest_hours_jst || []).includes(jst.getUTCHours()) && state.digest_sent !== slot) {
    try {
      const head = `🕒 **${stamp(now)}の定時報告**`;
      const title = `🕒 定時報告 ${stamp(now)}`;
      if (shown.length) await post(cid, cfg, title, `${head}（該当 ${shown.length} 曲）`, shown.map((x) => lineWatch(x, channels)));
      else await post(cid, cfg, title, head, ["該当する曲はありません"]);
      state.digest_sent = slot;
    } catch (e) { errors.push(e.message); }
  }

  // 直近のエラーを記録（/status で表示）。内容が変わった時だけ書き込む
  if (errors.length) {
    const m = errors[0].slice(0, 160);
    if (!state.last_error || state.last_error.msg !== m) state.last_error = { msg: m, at: new Date().toISOString() };
  } else {
    delete state.last_error;
  }

  state.notified = state.notified.slice(-2000);
  if (JSON.stringify(state) !== before && !DRY) await kvPut(stateKey, JSON.stringify(state));
  return errors.length ? `エラー: ${errors.join(" / ")}` : `ok(該当${shown.length}曲)`;
}

// ---------- メイン ----------
const [watch, achieved, channelsRaw] = await Promise.all([getJson("watch.json"), getJson("achieved.json", true), getJson("channels.json", true)]);
const site = { watch, achieved, channels: channelsRaw || {} };
const guildKeys = (await kvList("guild:")).map((k) => k.slice("guild:".length));
console.log(`サイト更新: ${watch.updated} / 登録サーバー数: ${guildKeys.length}`);

let failed = 0;
let routeCount = 0;
for (const gid of guildKeys) {
  let routes = {};
  try {
    const raw = await kvGet(`guild:${gid}`);
    routes = raw ? routesOf(raw) : {};
  } catch (e) {
    failed++;
    console.log(`guild ${gid}: 設定の読み込みに失敗 ${e.message}`);
    continue;
  }
  for (const [cid, route] of Object.entries(routes)) {
    routeCount++;
    try {
      const res = await processRoute(gid, cid, route, site, new Date());
      if (res.startsWith("エラー")) failed++;
      console.log(`guild ${gid} / channel ${cid}: ${res}`);
    } catch (e) {
      failed++;
      console.log(`guild ${gid} / channel ${cid}: 例外 ${e.message}`);
    }
    await sleep(300);
  }
}
if (!DRY) await kvPut("meta:last_run", JSON.stringify({ at: new Date().toISOString(), site_updated: watch.updated, routes: routeCount, failed }));
console.log(`通知先 ${routeCount} か所を確認` + (failed ? ` / ${failed} か所で失敗` : " / 完了"));
