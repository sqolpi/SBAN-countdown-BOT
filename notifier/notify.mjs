// すべあな界隈カウントダウン → 各サーバーの設定(KV)に従って、定時更新を行う
//
// 更新が起きるのは「定時更新（各通知先の指定時刻。初期値は毎日20時・日本時間）」と
// 「手動更新（Discordの /refresh。Worker側で実行）」の時だけです。
// この通知役は30分ごとに起動し、"いま定時更新の時刻になった通知先" だけを更新します。
import { buildIndex, makeDiscordApi, refreshRoute, recordErrors } from "../worker/src/board.mjs";

const SITE = "https://sqolpi.github.io/SBAN-countdown/data/";
const { DISCORD_TOKEN, CF_ACCOUNT_ID, CF_API_TOKEN, KV_NAMESPACE_ID } = process.env;
const JST_OFFSET = 9 * 3600 * 1000;
const DEFAULT_HOURS = [20]; // 定時更新の初期値（毎日20時）
const NOTIFIER_VERSION = 5; // この通知役のバージョン（Discordの /status で、古いままでないか確認するため）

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

// ---------- サイトのデータ ----------
async function getJson(name, optional = false) {
  try {
    const r = await fetch(SITE + name, { headers: { "User-Agent": "sban-watch-bot/4.0", "Cache-Control": "no-cache" } });
    if (!r.ok) throw new Error(String(r.status));
    return await r.json();
  } catch (e) {
    if (optional) return null;
    throw new Error(`${name} の取得に失敗: ${e.message}`);
  }
}

// 設定の読み込み（旧形式（サーバー1設定）にも対応）。定時更新の初期値(毎日20時)への移行もここで読み替える
function routesOf(raw) {
  const saved = JSON.parse(raw);
  const out = saved.routes ? saved.routes : saved.channel_id ? { [saved.channel_id]: (({ channel_id, ...rest }) => rest)(saved) } : {};
  const migrated = saved.sched_v === 2; // 移行前の設定は、定時更新が空なら初期値(20時)として扱う
  return Object.entries(out).map(([cid, r]) => {
    const hours = Array.isArray(r.digest_hours_jst) ? r.digest_hours_jst : [];
    return [cid, { ...r, digest_hours_jst: !migrated && !hours.length ? DEFAULT_HOURS : hours }];
  });
}

// ---------- メイン ----------
const now = new Date();
const jst = new Date(now.getTime() + JST_OFFSET);
const hourNow = jst.getUTCHours();
const slot = jst.toISOString().slice(0, 13); // 例: 2026-12-20T20（その日のその時間帯）

const [watch, achieved, channelsRaw] = await Promise.all([getJson("watch.json"), getJson("achieved.json", true), getJson("channels.json", true)]);
const index = buildIndex({ watch, achieved, channels: channelsRaw || {} });
const api = makeDiscordApi(DISCORD_TOKEN, { sleep });
const guildKeys = (await kvList("guild:")).map((k) => k.slice("guild:".length));
console.log(`サイト更新: ${watch.updated} / 登録サーバー数: ${guildKeys.length} / 日本時間 ${hourNow}時台`);

let routeCount = 0;
let due = 0;
let failed = 0;
for (const gid of guildKeys) {
  let routes = [];
  try {
    const raw = await kvGet(`guild:${gid}`);
    routes = raw ? routesOf(raw) : [];
  } catch (e) {
    failed++;
    console.log(`guild ${gid}: 設定の読み込みに失敗 ${e.message}`);
    continue;
  }
  for (const [cid, route] of routes) {
    routeCount++;
    if (!route.digest_hours_jst.includes(hourNow)) continue; // いまは定時更新の時刻ではない

    try {
      const stateKey = `state:${gid}:${cid}`;
      const stateRaw = await kvGet(stateKey);
      const state = stateRaw ? JSON.parse(stateRaw) : { notified: [], digest_sent: null, board: null };
      if (state.digest_sent === slot) continue; // この時間帯はもう更新済み
      due++;

      const errors = [];
      let res = null;
      try {
        res = await refreshRoute({ index, cid, route, state, now, api });
        errors.push(...res.warnings);
        if (res.action !== "skip") state.digest_sent = slot; // 成功した時だけ「更新済み」にする（失敗なら次の起動で再挑戦）
      } catch (e) {
        errors.push(e.message);
      }
      recordErrors(state, errors, now);
      await kvPut(stateKey, JSON.stringify(state));
      if (errors.length) failed++;
      console.log(`guild ${gid} / channel ${cid}: ` + (errors.length ? `エラー: ${errors.join(" / ")}` : res.action === "skip" ? `skip(${res.note})` : `ok(${res.action}・節目間近${res.shown}曲・達成${res.recent}曲・新着${res.newCount}/達成${res.doneCount})`));
    } catch (e) {
      failed++;
      console.log(`guild ${gid} / channel ${cid}: 例外 ${e.message}`);
    }
    await sleep(300);
  }
}
await kvPut("meta:last_run", JSON.stringify({ at: now.toISOString(), site_updated: watch.updated, routes: routeCount, failed, ver: NOTIFIER_VERSION }));
console.log(`通知先 ${routeCount} か所を確認 / 定時更新の対象 ${due} か所` + (failed ? ` / ${failed} か所で失敗` : " / 完了"));
