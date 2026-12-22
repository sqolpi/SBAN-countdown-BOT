// Discord スラッシュコマンドを受けて、サーバー/チャンネルごとの設定を KV に保存する Worker
import { STYLES, normStyle, isForum, buildIndex, refreshRoute, makeDiscordApi, recordErrors, commas } from "./board.mjs";
const SITE_DATA = "https://sqolpi.github.io/SBAN-countdown/data/";
const MAX_CREATORS = 30; // 1チャンネルあたり
const MAX_ROUTES = 10;   // 1サーバーあたりの通知先数

// 通知の形式: A=標準（初期設定） / B=全て編集 / C=会話があれば再送
const STYLE_LABEL = {
  standard: "A: 標準（追加・達成は新規投稿で通知／それ以外は編集）",
  edit: "B: 全て編集（通知は鳴りません）",
  chat: "C: 会話があれば再送（Aに加え、前回の投稿のあとに発言があれば再生数だけの更新でも再投稿）",
};
const STYLE_SHORT = { standard: "A（標準）", edit: "B（全て編集）", chat: "C（会話があれば再送）" };
const CHAT_NOTE = "\n※C（会話があれば再送）では、BOTにこのチャンネルの「メッセージ履歴を読む」権限が必要です（前回の投稿のあとに発言があったか確認するため）。";
const DEFAULT_HOURS = [20]; // 定時更新の初期値（毎日20時・日本時間）
const SCHED_VERSION = 2;    // 定時更新の初期値(20時)を適用した設定の版
const REFRESH_COOLDOWN_MS = 60 * 1000; // 手動更新の連打防止
const EXPECTED_NOTIFIER_VERSION = 5;   // 通知役（GitHubの notifier/notify.mjs）の最新バージョン

// 通知先（チャンネル）1つぶんの初期設定。配列が使い回されないよう、毎回新しく作る
const newRoute = (extra = {}) => ({
  no: null,   // 管理番号（サーバー内で重複しない。削除などに使う）
  type: null, // チャンネル種別（15/16=フォーラム/メディア。投稿として届ける）
  style: "standard", // 通知の形式（初期は標準）
  creators: [],
  match: "contains",
  on_new_entry: true,
  on_achieved: true,
  achieved_days: 7, // 達成した曲を表示する日数（最長7日。サイト側が7日分を保持）
  digest_hours_jst: [...DEFAULT_HOURS], // 定時更新（初期は毎日20時）
  max_remaining: null,
  min_milestone: null,
  ...extra,
});
const tag = (n) => `【${n}】`; // 管理番号の表記（4桁）
const showAll = (resp, on) => { if (on && resp && resp.data) delete resp.data.flags; return resp; }; // 「全員に見える形で表示」

// ---------- 権限の判定 ----------
// 設定できる人 = ①サーバー管理権限（管理者）を持つ人 ②各サーバーで作成・指定した「管理ロール」を持つ人
const MANAGER_ROLE_NAME = "SBAN通知管理";
const PERM_ADMINISTRATOR = 8n;
const PERM_MANAGE_GUILD = 32n;
const permsOf = (itx) => { try { return BigInt((itx.member && itx.member.permissions) || "0"); } catch { return 0n; } };
const isAdminUser = (itx) => (permsOf(itx) & (PERM_ADMINISTRATOR | PERM_MANAGE_GUILD)) !== 0n;
// 管理ロールの表示は、メンション（@ロール名の青い表示）にせず、名前だけのテキストにする
const roleLabel = (cfg) => (cfg.manager_role_name ? `「${cfg.manager_role_name}」` : `（ロールID: ${cfg.manager_role}）`);
// 管理ロールの名前が未保存なら、Discordから取得して保存する（取得できなければ、そのまま）
async function fillRoleName(env, gid, cfg) {
  if (!cfg.manager_role || cfg.manager_role_name || !env.DISCORD_TOKEN) return;
  try {
    const roles = await makeDiscordApi(env.DISCORD_TOKEN, { maxWaitMs: 1500 })("GET", `/guilds/${gid}/roles`);
    const found = roles.find((r) => r.id === cfg.manager_role);
    if (found) { cfg.manager_role_name = found.name; await saveCfg(env, gid, cfg); }
  } catch { /* 取得できなくても続ける */ }
}
const hasManagerRole = (itx, cfg) => !!cfg.manager_role && !!itx.member && Array.isArray(itx.member.roles) && itx.member.roles.includes(cfg.manager_role);
const denyText = (cfg) =>
  `このコマンドは、サーバー管理権限をお持ちの方${cfg.manager_role ? `、または管理ロール${roleLabel(cfg)}を持つ方` : ""}だけが使えます。` +
  (cfg.manager_role ? "" : "\n（管理者が `/manager create` で管理ロールを作ると、そのロールを持つ人も設定できるようになります）");

// ---------- 署名検証（Discordからのリクエストか確認） ----------
const hexToBytes = (h) => Uint8Array.from((h.match(/../g) || []).map((b) => parseInt(b, 16)));

async function verifyRequest(request, publicKey) {
  const sig = request.headers.get("x-signature-ed25519");
  const ts = request.headers.get("x-signature-timestamp");
  const body = await request.text();
  if (!sig || !ts || !publicKey) return { ok: false, body };
  const data = new TextEncoder().encode(ts + body);
  try {
    try {
      const key = await crypto.subtle.importKey("raw", hexToBytes(publicKey), { name: "Ed25519" }, false, ["verify"]);
      return { ok: await crypto.subtle.verify("Ed25519", key, hexToBytes(sig), data), body };
    } catch {
      const key = await crypto.subtle.importKey("raw", hexToBytes(publicKey), { name: "NODE-ED25519", namedCurve: "NODE-ED25519" }, false, ["verify"]);
      return { ok: await crypto.subtle.verify("NODE-ED25519", key, hexToBytes(sig), data), body };
    }
  } catch {
    return { ok: false, body };
  }
}

// ---------- 応答ヘルパー ----------
const json = (obj) => new Response(JSON.stringify(obj), { headers: { "Content-Type": "application/json" } });
const reply = (content) => ({ type: 4, data: { content, flags: 64, allowed_mentions: { parse: [] } } }); // flags 64 = 本人にだけ表示
const replyEmbeds = (content, embeds) => ({ type: 4, data: { content, embeds, flags: 64, allowed_mentions: { parse: [] } } });
// 変更系の応答は、荒らし対策としてチャンネルの全員に見える形で返す（メンションは飛ばさない）
const publicReply = (content) => ({ type: 4, data: { content, allowed_mentions: { parse: [] } } });
const num = commas; // 桁区切り（軽い自前の処理）

// ---------- 変更履歴（誰がいつ何を変更したか。サーバーごとにKVへ保存） ----------
const LOG_TTL_DAYS = 180; // この日数を過ぎた履歴は自動で消える

async function writeLog(env, gid, { uid, name, act }) {
  try {
    const t = Date.now();
    const key = `log:${gid}:${String(t).padStart(13, "0")}-${Math.random().toString(36).slice(2, 6)}`;
    await env.SBAN_CONFIG.put(key, JSON.stringify({ t, uid: uid || null, name: name || "不明", act: String(act).slice(0, 300) }), {
      expirationTtl: LOG_TTL_DAYS * 86400,
    });
  } catch (e) {
    console.error("log write failed", e); // 履歴の保存に失敗しても、設定変更そのものは成功させる
  }
}

async function logReply(gid, env, count) {
  const prefix = `log:${gid}:`;
  const names = [];
  let cursor;
  for (let page = 0; page < 5; page++) { // 最大5000件まで走査
    const r = await env.SBAN_CONFIG.list({ prefix, cursor });
    names.push(...r.keys.map((k) => k.name));
    if (r.list_complete) break;
    cursor = r.cursor;
  }
  if (!names.length) return reply("変更履歴はまだありません（履歴は、この機能の追加以降の変更から記録されます）。");
  const latest = names.sort().slice(-count).reverse(); // 新しい順
  const entries = (await Promise.all(latest.map(async (k) => {
    try { return JSON.parse(await env.SBAN_CONFIG.get(k)); } catch { return null; }
  }))).filter(Boolean);
  const lines = entries.map((e) => `\`${fmtJst(new Date(e.t).toISOString())}\` <@${e.uid}>（${e.name}）\n　${e.act}`);
  return replyEmbeds(
    `**🗂 設定の変更履歴**（新しい順・${entries.length}件 / 保存期間${LOG_TTL_DAYS}日）`,
    [{ description: lines.join("\n").slice(0, 4000), color: 0x95a5a6 }]
  );
}

// 通知先の使用状況の表記
const slotText = (n) => `${n}/${MAX_ROUTES}か所を使用中（残り${MAX_ROUTES - n}枠）`;
const slotNote = (n) =>
  `📊 通知先の使用状況: ${slotText(n)}` +
  (n >= MAX_ROUTES ? "\n⚠️ 枠を使い切りました。追加するには、不要な通知先を `/notify remove id:番号` で削除してください（番号は `/status` で確認）。" : "");

const pad2 = (n) => String(n).padStart(2, "0");
function fmtJst(iso) {
  const t = Date.parse(iso);
  if (Number.isNaN(t)) return "不明";
  const d = new Date(t + 9 * 3600 * 1000);
  return `${d.getUTCMonth() + 1}/${d.getUTCDate()} ${pad2(d.getUTCHours())}:${pad2(d.getUTCMinutes())}`;
}

const HELP_TEXT = [
  "**📖 使い方**",
  "指定した製作者の曲が「すべあな界隈カウントダウン」の節目間近リストに載った時・節目を達成した時に、チャンネルへお知らせします。",
  "",
  "**かんたん設定**",
  "1. 通知を受けたいチャンネルで `/watch add name:製作者名`",
  "2. 反映は、毎日20時の定時更新、または `/refresh` で今すぐ",
  "3. `/status` で状況を確認",
  "※フォーラムには「投稿」として届きます。フォーラムには `channel:#フォーラム名` で指定してください。",
  "",
  "**更新のタイミング**",
  "更新されるのは「定時更新（初期値: 毎日20時。`/notify hours` で変更）」と「`/refresh`（今すぐ更新）」の時だけです。",
  "・追加・達成があった時 → 一覧を新規投稿して通知",
  "・再生数だけの変化 → 最後のメッセージの再生数を書き換え",
  "",
  "**通知の形式（`/notify style`、チャンネルごと）**",
  "A 標準（初期設定）… 上記のとおり",
  "B 全て編集 … いつも同じメッセージを書き換えます（通知は鳴りません）",
  "C 会話があれば再送 … Aに加え、前回の投稿のあとに発言があれば、再生数だけの更新でも再投稿（「メッセージ履歴を読む」権限が必要）",
  "`/notify style` `/notify hours` は `all:true` でサーバー内の全通知先に一括設定できます。",
  "",
  "**コマンド**",
  "`/watch add` `remove` `list` … 監視する製作者",
  "`/refresh` … 今すぐ最新情報に更新（`all:true` でサーバー全体）",
  "`/notify style` `hours` `new` `achieved` `days` `remove` … 形式・更新時刻・達成の表示日数（最長7日）・削除",
  "`/filter remaining` `milestone` `match` … 絞り込み",
  "`/settings` `/status` `/log` … 設定・状況・変更履歴（`public:true` で全員に表示。`/help` も同様）",
  "※設定を変更すると、変更内容と変更者が全員に見える形で表示され、履歴にも残ります（荒らし対策）。`channel:` を省略するとコマンドを使った場所が対象です。設定系はサーバー管理権限が必要です。",
  "",
  "**設定できる人**",
  "・サーバー管理権限（管理者）を持つ人",
  "・管理ロールを持つ人（管理者が `/manager create` で作成、または `/manager set` で既存のロールを指定。ロールの付与は通常のロール設定で行います）",
  "それ以外の人が使えるのは `/help` だけです。",
  "",
  "**登録数の上限と削除**",
  `・通知先は1サーバー最大${MAX_ROUTES}か所、1通知先の製作者は最大${MAX_CREATORS}人（同じチャンネルへの製作者の追加は枠を消費しません）`,
  "・通知先には4桁の管理番号が付きます（チャンネルIDの下4桁。被る場合は別の4桁）。`/status` で確認し、`/notify remove id:1234` のように削除します（半角数字）",
].join("\n");

// ---------- 設定の読み書き（旧形式=サーバー1設定 も自動で変換） ----------
const saveCfg = (env, gid, cfg) => env.SBAN_CONFIG.put(`guild:${gid}`, JSON.stringify(cfg));
const NUM_VERSION = 2; // 管理番号の付け方の版（変わったら全通知先の番号を振り直す）

function normalize(saved) {
  const cfg = { routes: {}, defaults: {}, manager_role: null, manager_role_name: null, num_v: NUM_VERSION, sched_v: SCHED_VERSION };
  if (saved && saved.routes) {
    for (const [id, r] of Object.entries(saved.routes)) cfg.routes[id] = newRoute(r);
    if (saved.defaults && typeof saved.defaults === "object") cfg.defaults = { ...saved.defaults };
    if (typeof saved.manager_role === "string") cfg.manager_role = saved.manager_role;
    if (typeof saved.manager_role_name === "string") cfg.manager_role_name = saved.manager_role_name;
    if (saved.num_v === NUM_VERSION) { for (const r of Object.values(cfg.routes)) if (!r.no) r.no = null; }
    else for (const r of Object.values(cfg.routes)) r.no = null; // 旧方式の番号（1001など）は破棄して振り直す
    if (saved.sched_v !== SCHED_VERSION) { // 定時更新が空の通知先は、初期値（毎日20時）にそろえる
      for (const r of Object.values(cfg.routes)) if (!r.digest_hours_jst.length) r.digest_hours_jst = [...DEFAULT_HOURS];
      cfg.migrated = true;
    }
  } else if (saved && saved.channel_id) {
    const { channel_id, ...rest } = saved;
    cfg.routes[channel_id] = newRoute({ ...rest, no: null });
  }
  for (const r of Object.values(cfg.routes)) r.style = normStyle(r.style);
  if (cfg.defaults.style) cfg.defaults.style = normStyle(cfg.defaults.style);
  // 番号がない通知先に、番号を割り当てる（変更があれば呼び出し側が保存する）
  for (const [cid, r] of Object.entries(cfg.routes)) {
    if (!r.no) { r.no = assignNo(cfg, cid); cfg.migrated = true; }
  }
  return cfg;
}
async function loadCfg(env, gid) {
  const raw = await env.SBAN_CONFIG.get(`guild:${gid}`);
  let saved = null;
  try { saved = raw ? JSON.parse(raw) : null; } catch { /* 壊れていたら初期値 */ }
  const cfg = normalize(saved);
  if (cfg.migrated) { delete cfg.migrated; await saveCfg(env, gid, cfg); } // 振った番号を保存（以後は変わらない）
  return cfg;
}


// 管理番号: チャンネルIDの下4桁（1000〜9999）。他の通知先と被る・使えない場合は、未使用の4桁をランダムに生成。
// 一度決めた番号は保存され、あとから変わらない（押し間違いで別の通知先を消さないため）
function assignNo(cfg, cid) {
  const used = new Set(Object.values(cfg.routes).map((r) => r.no).filter(Boolean));
  const tail = String(cid).slice(-4);
  if (/^\d{4}$/.test(tail) && Number(tail) >= 1000 && !used.has(Number(tail))) return Number(tail);
  for (let i = 0; i < 300; i++) {
    const n = 1000 + Math.floor(Math.random() * 9000);
    if (!used.has(n)) return n;
  }
  for (let n = 1000; n <= 9999; n++) if (!used.has(n)) return n; // 念のため順番にも探す
  return 9999;
}

// 対象チャンネルを決める（channel指定があればそれ、無ければコマンドを使った場所）
function resolveTarget(itx, args) {
  if (args.channel) {
    const id = String(args.channel);
    const c = itx.data.resolved && itx.data.resolved.channels && itx.data.resolved.channels[id];
    return { id, type: c ? c.type : null };
  }
  return { id: String(itx.channel_id), type: itx.channel ? itx.channel.type : null };
}

function describeRoute(id, r) {
  return [
    `**管理番号**: ${tag(r.no)}　**対象**: <#${id}>${isForum(r.type) ? "（フォーラム: 投稿として届きます）" : ""}`,
    `**通知形式**: ${STYLE_SHORT[r.style] || STYLE_SHORT.standard}`,
    `**監視する製作者**: ${r.creators.length ? r.creators.join("、") : "なし（/watch add で追加）"}`,
    `**一致方法**: ${r.match === "exact" ? "完全一致" : "部分一致"}`,
    `**新規掲載の通知**: ${r.on_new_entry ? "オン" : "オフ"}`,
    `**達成の通知**: ${r.on_achieved ? `オン（${r.achieved_days}日間表示）` : "オフ"}`,
    `**定時更新（日本時間）**: ${r.digest_hours_jst.length ? r.digest_hours_jst.map((h) => h + "時").join("、") : "なし（/refresh で手動更新）"}`,
    `**残り再生数の上限**: ${r.max_remaining ? num(r.max_remaining) : "制限なし"}`,
    `**節目の下限**: ${r.min_milestone ? num(r.min_milestone) : "制限なし"}`,
  ].join("\n");
}

function overview(cfg) {
  const ids = Object.keys(cfg.routes);
  if (!ids.length) return `通知先はまだ登録されていません（${slotText(0)}）。通知したいチャンネルで \`/watch add\` を使うか、\`/watch add channel:#チャンネル\` のように指定してください。`;
  const lines = ids.map((id) => {
    const r = cfg.routes[id];
    const names = r.creators.length ? r.creators.join("、") : "製作者未設定";
    const hours = r.digest_hours_jst.length ? ` / 定時更新 ${r.digest_hours_jst.join(",")}時` : "";
    return `・${tag(r.no)} <#${id}>${isForum(r.type) ? "（フォーラム）" : ""}［${STYLE_SHORT[r.style] || "標準"}］: ${names.length > 50 ? names.slice(0, 50) + "…" : names}${hours}`;
  });
  return `**通知先の一覧**\n通知先: ${slotText(ids.length)}\n` + lines.join("\n") + "\n\n詳しくは `/status`（全体）または `/settings channel:#チャンネル` で確認できます。";
}

// 入力した名前がサイトの製作者名に存在するか（タイプミス防止の補助。失敗しても無視）
async function siteHint(name, match) {
  try {
    const r = await fetch(SITE_DATA + "channels.json", {
      cf: { cacheTtl: 600, cacheEverything: true },
      signal: AbortSignal.timeout(1500),
    });
    if (!r.ok) return "";
    const names = Object.values(await r.json()).map((c) => c && c.name).filter(Boolean);
    const q = name.toLowerCase();
    const hit = names.filter((n) => (match === "exact" ? n.toLowerCase() === q : n.toLowerCase().includes(q)));
    if (!hit.length) return "\n⚠️ サイト上のチャンネル名に一致するものが今のところ見つかりません。綴りを確認してください（まだ載っていないだけなら問題ありません）。";
    return `\n✅ サイト上の一致: ${hit.slice(0, 5).join("、")}${hit.length > 5 ? ` ほか${hit.length - 5}件` : ""}`;
  } catch {
    return "";
  }
}

// ---------- /status（サーバー全体の状況） ----------
const shorten = (list, max) => {
  let out = "";
  for (let i = 0; i < list.length; i++) {
    const next = out ? out + "、" + list[i] : list[i];
    if (next.length > max) return out + `、ほか${list.length - i}人`;
    out = next;
  }
  return out;
};

function explainError(msg, no) {
  if (/メッセージ履歴/.test(msg)) return msg;
  if (/Discord 403/.test(msg)) return "BOTにこのチャンネルを見る・送信する・埋め込みを表示する権限がありません。権限を確認してください";
  if (/Discord 404/.test(msg)) return `チャンネルが見つかりません（削除された可能性）。\`/notify remove id:${no}\` で削除できます`;
  return msg.slice(0, 100);
}

function routeEmbed(id, r, st) {
  let status, color;
  if (!r.creators.length) { status = "⚠️ 製作者が未設定のため、通知されません"; color = 0x95a5a6; }
  else if (st && st.last_error) { status = `❌ ${explainError(st.last_error.msg, r.no)}（${fmtJst(st.last_error.at)}）`; color = 0xe74c3c; }
  else if (!(st && st.board)) { status = "🕒 まだ投稿していません（次の定時更新か `/refresh` で最初の通知を投稿します）"; color = 0xf1c40f; }
  else { status = "✅ 正常"; color = 0x2ecc71; }
  const lines = [
    `**削除番号 ${tag(r.no)}** <#${id}>${isForum(r.type) ? "（フォーラム）" : ""}　チャンネルID（参考）: \`${id}\``,
    `**状態**: ${status}`,
    `**製作者**（${r.creators.length}人）: ${r.creators.length ? shorten(r.creators, 100) : "なし"}`,
    `**通知形式**: ${STYLE_SHORT[r.style] || STYLE_SHORT.standard}　**一致**: ${r.match === "exact" ? "完全" : "部分"}　**新規**: ${r.on_new_entry ? "オン" : "オフ"}　**達成**: ${r.on_achieved ? `オン(${r.achieved_days}日)` : "オフ"}`,
    `**定時更新**: ${r.digest_hours_jst.length ? r.digest_hours_jst.map((h) => h + "時").join("、") : "なし"}　**残り上限**: ${r.max_remaining ? num(r.max_remaining) : "なし"}　**節目下限**: ${r.min_milestone ? num(r.min_milestone) : "なし"}`,
  ];
  if (st && st.board && st.board.at) lines.push(`**最終更新**: ${fmtJst(st.board.at)}`);
  return { description: lines.join("\n").slice(0, 590), color };
}

async function statusReply(gid, env, cfg) {
  const ids = Object.keys(cfg.routes);
  const readJson = async (key) => {
    try { const raw = await env.SBAN_CONFIG.get(key); return raw ? JSON.parse(raw) : null; } catch { return null; }
  };
  const [meta, states] = await Promise.all([readJson("meta:last_run"), Promise.all(ids.map((id) => readJson(`state:${gid}:${id}`)))]);

  let run;
  if (!meta) run = "⚠️ 通知役がまだ一度も実行されていません（GitHub側の設定が未完了の可能性があります）";
  else {
    const base = `通知役の最終実行: ${fmtJst(meta.at)}（サイトの ${fmtJst(meta.site_updated)} 更新分まで確認）`;
    run = Date.now() - Date.parse(meta.at) > 90 * 60 * 1000 ? `⚠️ ${base}\n通知役が長時間動いていない可能性があります。` : `✅ ${base}`;
    if (meta.ver !== EXPECTED_NOTIFIER_VERSION) {
      run += "\n⚠️ **通知役のファイルが古いままです。** 古い形式のメッセージが投稿され続けます。GitHubの `notifier/notify.mjs` と `worker/src/board.mjs` を、新しいものに差し替えてください。";
    }
  }
  const head = `**📊 サーバー全体の通知状況**\n通知先: ${slotText(ids.length)}\n管理ロール: ${cfg.manager_role ? roleLabel(cfg) : "未設定（`/manager create` で作成）"}\n${run}`;
  if (!ids.length) return reply(head + "\n\nまだ通知先がありません。通知したいチャンネルで `/watch add name:製作者名` を実行してください。");
  return replyEmbeds(head + "\n通知先を削除するには、各通知先の「削除番号」（4桁）を半角数字で入力します（例: `/notify remove id:1234`）。削除番号は、チャンネルIDの下4桁です（他と被る場合だけ別の4桁になります）。", ids.map((id, i) => routeEmbed(id, cfg.routes[id], states[i])));
}

function parseHours(text) {
  const t = text.trim().toLowerCase();
  if (["off", "なし", "無し"].includes(t)) return [];
  const parts = t.split(/[,\s、，]+/).filter(Boolean);
  const hours = parts.map((p) => Number(p.replace(/時$/, "")));
  if (!parts.length || hours.some((h) => !Number.isInteger(h) || h < 0 || h > 23)) return null;
  return [...new Set(hours)].sort((a, b) => a - b);
}

const HOURS_BAD = "時刻の形式が正しくありません。例: `9,21`（0〜23の数字をカンマ区切り）、定時更新をやめるなら `off`。";
const hoursText = (hours) => (hours.length ? `日本時間の毎日 ${hours.map((h) => h + "時").join("、")}` : "なし（オフ。更新は `/refresh` のみ）");

// ---------- /refresh（手動更新） ----------
const readJson = async (env, key) => {
  try { const raw = await env.SBAN_CONFIG.get(key); return raw ? JSON.parse(raw) : null; } catch { return null; }
};

async function fetchSite() {
  const get = async (name, optional) => {
    try {
      const r = await fetch(SITE_DATA + name, { cf: { cacheTtl: 60, cacheEverything: true } });
      if (!r.ok) throw new Error(String(r.status));
      return await r.json();
    } catch {
      if (optional) return null;
      throw new Error(`サイトのデータ（${name}）を取得できませんでした`);
    }
  };
  const [watch, achieved, channels] = await Promise.all([get("watch.json"), get("achieved.json", true), get("channels.json", true)]);
  return { watch, achieved, channels: channels || {} };
}

// 1回の処理で共有する「サイトの索引」と「Discord API（呼び出し回数を数える）」。必要になった時に1回だけ作る
function makeShared(env) {
  let ready = null;
  let calls = 0;
  return {
    calls: () => calls,
    ensure: async () => {
      if (!ready) {
        const index = buildIndex(await fetchSite());
        // 無料枠の「外部への通信は50回まで」を守るため、再試行も含めて通信回数を数える
        ready = { index, api: makeDiscordApi(env.DISCORD_TOKEN, { maxWaitMs: 4000, onFetch: () => { calls++; } }) };
      }
      return ready;
    },
  };
}

// 1つの通知先を更新する。戻り値: { ran: 実際に更新したか, line: 1行の結果, text: 詳しい結果 }
async function runRefresh(env, gid, cid, route, shared) {
  const key = `state:${gid}:${cid}`;
  const state = (await readJson(env, key)) || { notified: [], digest_sent: null, board: null };
  if (state.board && Date.now() - Date.parse(state.board.at) < REFRESH_COOLDOWN_MS) {
    const t = "⏳ 直前（1分以内）に更新済み";
    return { ran: false, line: t, text: `${t}です。少し待ってからもう一度実行してください。` };
  }
  const now = new Date();
  const errors = [];
  let res = null;
  try {
    const { index, api } = await shared.ensure();
    res = await refreshRoute({ index, cid, route, state, now, api });
    errors.push(...res.warnings);
  } catch (e) {
    errors.push(e.message);
  }
  recordErrors(state, errors, now);
  await env.SBAN_CONFIG.put(key, JSON.stringify(state));

  if (!res) {
    const why = explainError(errors[0], route.no);
    return { ran: true, line: `❌ ${why}`, text: `❌ 更新に失敗しました: ${why}` };
  }
  const link = state.board ? `\n[更新したメッセージを開く](https://discord.com/channels/${gid}/${state.board.dest}/${state.board.mid})` : "";
  const detail = res.event ? `追加 ${res.newCount}曲・達成 ${res.doneCount}曲がありました。` : "追加・達成はなく、再生数を更新しました。";
  return {
    ran: true,
    line: `${res.action}（追加${res.newCount}・達成${res.doneCount}）${res.warnings.length ? " ⚠️権限を確認" : ""}`,
    text: `🔄 最新情報に更新しました（${res.action}）\n対象: <#${cid}> ${tag(route.no)}\n節目間近 ${res.shown}曲 / 最近の達成 ${res.recent}曲。${detail}` +
      (res.warnings.length ? `\n⚠️ ${res.warnings.join("\n⚠️ ")}` : "") + link,
  };
}

// サーバー内のすべての通知先を更新する。無料枠の制限（通信50回・計算10ms）に収まるよう、上限に近づいたら残りは次回に回す
const REFRESH_API_BUDGET = 40;   // Discordへの呼び出し回数（外部通信の上限50のうち、サイト取得などを除いた余裕）
const REFRESH_TIME_LIMIT = 20000; // 応答後に動ける時間（約30秒）に収めるための打ち切り
async function runRefreshAll(env, gid, cfg, actor) {
  const entries = Object.entries(cfg.routes);
  const targets = entries.filter(([, r]) => r.creators.length);
  const noCreators = entries.length - targets.length;
  const states = await Promise.all(targets.map(([cid]) => readJson(env, `state:${gid}:${cid}`)));
  // まだ投稿していない・更新が古い通知先から順に処理する（残りを次回に回しても、順番に片づくように）
  const ordered = targets
    .map(([cid, route], i) => ({ cid, route, at: states[i] && states[i].board && states[i].board.at ? Date.parse(states[i].board.at) : 0 }))
    .sort((a, b) => a.at - b.at);

  const shared = makeShared(env);
  const t0 = Date.now();
  const lines = [];
  let ranCount = 0;
  let skipped = 0;
  for (const { cid, route } of ordered) {
    if (shared.calls() >= REFRESH_API_BUDGET || Date.now() - t0 > REFRESH_TIME_LIMIT) { skipped++; continue; }
    let out;
    try { out = await runRefresh(env, gid, cid, route, shared); } catch (e) { console.error(e); out = { ran: false, line: "❌ 内部エラー" }; }
    if (out.ran) ranCount++;
    lines.push(`・${tag(route.no)} <#${cid}>: ${out.line}`);
  }
  if (ranCount) await writeLog(env, gid, { uid: actor.uid, name: actor.name, act: `最新情報を手動で更新【サーバー全体・${ranCount}か所】` });
  return (
    `🔄 サーバー全体を更新しました（${ordered.length - skipped}/${ordered.length}か所を処理）\n` + lines.join("\n") +
    (skipped ? `\n⚠️ 残り${skipped}か所は、一度に処理できる量の上限のため、もう一度 \`/refresh all:true\` を実行してください。` : "") +
    (noCreators ? `\n（製作者が未設定の${noCreators}か所は対象外です）` : "")
  );
}

// ---------- コマンド処理 ----------
const fmtList = (a) => (a && a.length ? a.join(",") + "時" : "なし");
const orNone = (v) => (v ? num(v) : "なし");

async function handleCommand(itx, env, ctx) {
  if (itx.data.name === "help") {
    const pub = ((itx.data.options || []).find((o) => o.name === "public") || {}).value;
    return showAll(reply(HELP_TEXT), pub);
  }
  const gid = itx.guild_id;
  if (!gid) return reply("このコマンドはサーバー内で使ってください。");

  const { name, options } = itx.data;
  const subcmd = options && options[0] && options[0].type === 1 ? options[0] : null;
  const rawArgs = subcmd ? subcmd.options : options;
  const args = Object.fromEntries((rawArgs || []).map((o) => [o.name, o.value]));
  const cfg = await loadCfg(env, gid);

  // 変更系の応答は全員に見える形で返し、変更履歴にも残す（荒らし対策）
  const actor = (itx.member && itx.member.user) || {};
  const actorName = (itx.member && itx.member.nick) || actor.global_name || actor.username || "不明";
  const done = async (text, act) => {
    await writeLog(env, gid, { uid: actor.id, name: actorName, act });
    return publicReply(`${text}\n（変更者: <@${actor.id}>）`);
  };

  // ---- 管理ロールの管理（サーバー管理権限をお持ちの方のみ） ----
  if (name === "manager") {
    if (!isAdminUser(itx)) return reply("`/manager` は、サーバー管理権限をお持ちの方だけが使えます。");
    const sc = subcmd.name;
    const how = "このロールを付けた人は、`/watch` `/notify` `/filter` `/refresh` などの設定コマンドを使えるようになります。ロールの付与は、サーバー設定の通常のロール設定（メンバーの管理）で行ってください。";
    if (sc === "show") {
      if (!cfg.manager_role) return reply("管理ロールは未設定です（いまは、サーバー管理権限をお持ちの方だけが設定できます）。\n`/manager create` でロールを作成するか、`/manager set` で既存のロールを指定できます。");
      let note = "";
      if (env.DISCORD_TOKEN) {
        try {
          const roles = await makeDiscordApi(env.DISCORD_TOKEN, { maxWaitMs: 1500 })("GET", `/guilds/${gid}/roles`);
          const found = roles.find((r) => r.id === cfg.manager_role);
          if (!found) note = "\n⚠️ このロールはサーバーに見つかりません（削除された可能性があります）。`/manager create` か `/manager set` で設定し直してください。";
          else if (found.name !== cfg.manager_role_name) { cfg.manager_role_name = found.name; await saveCfg(env, gid, cfg); } // 名前が変わっていたら反映
        } catch { /* 確認できなくても表示は続ける */ }
      }
      return reply(`管理ロール: ${roleLabel(cfg)}\n${how}${note}`);
    }
    if (sc === "clear") {
      if (!cfg.manager_role) return reply("管理ロールは、もともと設定されていません。");
      const oldLabel = roleLabel(cfg);
      cfg.manager_role = null;
      cfg.manager_role_name = null;
      await saveCfg(env, gid, cfg);
      return done(`管理ロール${oldLabel}の設定を解除しました。これからは、サーバー管理権限をお持ちの方だけが設定できます。\n※Discord上のロール自体は削除されません。`, `管理ロールの設定を解除（${oldLabel}）`);
    }
    if (sc === "set") {
      const rid = String(args.role);
      if (rid === String(gid)) return reply("「@everyone」は管理ロールにできません（全員が設定できてしまうため）。別のロールを指定してください。");
      const info = itx.data.resolved && itx.data.resolved.roles && itx.data.resolved.roles[rid];
      if (info && info.managed) return reply("BOTや連携サービスが管理しているロールは、管理ロールにできません。別のロールを指定してください。");
      const oldLabel = cfg.manager_role ? roleLabel(cfg) : "未設定";
      cfg.manager_role = rid;
      cfg.manager_role_name = (info && info.name) || null; // Discordが渡すロール名を保存して、名前だけで表示する
      await saveCfg(env, gid, cfg);
      await fillRoleName(env, gid, cfg); // 名前が渡されなかった場合は、取得して補う
      return done(`管理ロールを ${roleLabel(cfg)} にしました。\n${how}`, `管理ロールを変更（${oldLabel} → ${roleLabel(cfg)}）`);
    }
    if (sc === "create") {
      if (!env.DISCORD_TOKEN) return reply("ロールの作成には、Cloudflareに BOTトークン（DISCORD_TOKEN）の登録が必要です。`worker` フォルダで `npx wrangler secret put DISCORD_TOKEN` を実行してください。");
      const api = makeDiscordApi(env.DISCORD_TOKEN, { maxWaitMs: 1500 });
      const noPerm = "BOTに「ロールの管理」権限がないため、ロールを作成できません。\nBOTのロールに「ロールの管理」を付けるか、先に自分でロールを作って `/manager set role:@ロール名` で指定してください。";
      let roles;
      try { roles = await api("GET", `/guilds/${gid}/roles`); } catch (e) { return reply(e.status === 403 ? noPerm : `ロールの一覧を取得できませんでした（${e.message}）。`); }
      if (cfg.manager_role && roles.some((r) => r.id === cfg.manager_role)) return reply(`管理ロール${roleLabel(cfg)}が、すでに設定されています。`);
      const same = roles.find((r) => r.name === MANAGER_ROLE_NAME);
      if (same) return reply(`「${MANAGER_ROLE_NAME}」という名前のロールが、すでにあります。新しく作らずにそれを使うなら、\`/manager set role:@${MANAGER_ROLE_NAME}\` を実行してください。`);
      let role;
      try {
        role = await api("POST", `/guilds/${gid}/roles`, { name: MANAGER_ROLE_NAME, permissions: "0", mentionable: false, hoist: false, color: 0x3498db },
          { "X-Audit-Log-Reason": encodeURIComponent(`SBAN通知BOT: /manager create（実行者: ${actorName}）`) });
      } catch (e) { return reply(e.status === 403 ? noPerm : `ロールを作成できませんでした（${e.message}）。`); }
      cfg.manager_role = role.id;
      cfg.manager_role_name = role.name || MANAGER_ROLE_NAME;
      await saveCfg(env, gid, cfg);
      return done(`管理ロール${roleLabel(cfg)}を作成しました。\n${how}`, `管理ロール${roleLabel(cfg)}を作成して設定`);
    }
    return reply("不明なコマンドです。");
  }

  // ---- ここから先は、サーバー管理権限、または管理ロールを持つ人だけ ----
  if (!isAdminUser(itx) && !hasManagerRole(itx, cfg)) { await fillRoleName(env, gid, cfg); return reply(denyText(cfg)); }

  if (name === "status") { await fillRoleName(env, gid, cfg); return showAll(await statusReply(gid, env, cfg), args.public); }
  if (name === "log") return showAll(await logReply(gid, env, Math.min(25, Math.max(1, Number(args.count) || 10))), args.public);

  // /settings: チャンネル指定なし→一覧、あり→詳細
  if (name === "settings") {
    if (!args.channel) return showAll(reply(overview(cfg)), args.public);
    const t = resolveTarget(itx, args);
    const r = cfg.routes[t.id];
    return showAll(reply(r ? "**現在の設定**\n" + describeRoute(t.id, r) : `<#${t.id}> には通知設定がありません。`), args.public);
  }

  // ---- 手動更新: 応答はいったん「考え中」にして、終わったら結果に書き換える ----
  if (name === "refresh") {
    if (!env.DISCORD_TOKEN) {
      return reply("手動更新には、Cloudflareに BOTトークン（DISCORD_TOKEN）の登録が必要です。\n管理者の方は、`worker` フォルダで `npx wrangler secret put DISCORD_TOKEN` を実行して、BOTトークンを貼り付けてください。");
    }
    let job;
    if (args.all) {
      if (!Object.keys(cfg.routes).length) return reply("このサーバーには通知先がありません。");
      if (!Object.values(cfg.routes).some((r) => r.creators.length)) return reply("製作者が登録されている通知先がありません。先に `/watch add` で追加してください。");
      job = () => runRefreshAll(env, gid, cfg, { uid: actor.id, name: actorName });
    } else {
      const t = resolveTarget(itx, args);
      const route = cfg.routes[t.id];
      if (!route) return reply(`<#${t.id}> には通知設定がありません。`);
      if (!route.creators.length) return reply(`<#${t.id}> は製作者が未設定です。先に \`/watch add\` で追加してください。`);
      job = async () => {
        const out = await runRefresh(env, gid, t.id, route, makeShared(env));
        if (out.ran) await writeLog(env, gid, { uid: actor.id, name: actorName, act: `最新情報を手動で更新（${tag(route.no)} <#${t.id}>）` });
        return out.text;
      };
    }
    const task = (async () => {
      let content;
      try {
        content = await job();
      } catch (e) {
        console.error(e);
        content = "❌ 更新中にエラーが起きました。少し待ってからもう一度お試しください。";
      }
      try {
        await fetch(`https://discord.com/api/v10/webhooks/${itx.application_id}/${itx.token}/messages/@original`, {
          method: "PATCH", headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ content, allowed_mentions: { parse: [] } }),
        });
      } catch (e) { console.error(e); }
    })();
    if (ctx && ctx.waitUntil) ctx.waitUntil(task); else await task;
    return { type: 5, data: { flags: 64 } };
  }

  // ---- サーバー全体への一括設定（形式・定時更新） ----
  if (name === "notify" && args.all && (subcmd.name === "style" || subcmd.name === "hours")) {
    const routes = Object.values(cfg.routes);
    let text, act;
    if (subcmd.name === "style") {
      const style = STYLES.includes(args.style) ? args.style : "standard";
      routes.forEach((r) => { r.style = style; });
      cfg.defaults.style = style;
      text = `サーバー内の通知先 ${routes.length}か所すべての通知形式を「${STYLE_LABEL[style]}」にしました。`;
      act = `【一括】全通知先（${routes.length}か所）の通知形式を「${STYLE_SHORT[style]}」に変更`;
      if (style === "chat") text += CHAT_NOTE;
    } else {
      const hours = parseHours(String(args.hours));
      if (hours === null) return reply(HOURS_BAD);
      routes.forEach((r) => { r.digest_hours_jst = [...hours]; });
      cfg.defaults.digest_hours_jst = [...hours];
      text = `サーバー内の通知先 ${routes.length}か所すべての定時更新を、${hoursText(hours)}にしました。` +
        (hours.length ? "\n※更新は30分ごとの確認のため、指定の時刻から最大30分ほど遅れることがあります。" : "");
      act = `【一括】全通知先（${routes.length}か所）の定時更新を ${fmtList(hours)} に変更`;
    }
    text += "\n今後新しく登録する通知先にも、この設定が初期値として使われます。";
    await saveCfg(env, gid, cfg);
    return done(text, act);
  }

  // ---- 番号を指定して削除（チャンネルが消えていても使える） ----
  if (name === "notify" && subcmd.name === "remove") {
    const entry = Object.entries(cfg.routes).find(([, r]) => r.no === Number(args.id));
    if (!entry) return reply(`番号 ${args.id} の通知先は見つかりません。\`/status\` で「削除番号」を確認してください（4桁・半角数字）。`);
    const [cid, r] = entry;
    delete cfg.routes[cid];
    await saveCfg(env, gid, cfg);
    await env.SBAN_CONFIG.delete(`state:${gid}:${cid}`);
    return done(
      `通知先 ${tag(r.no)}（<#${cid}>）の設定を削除しました。\n${slotNote(Object.keys(cfg.routes).length)}\n※チャンネルに残っているBOTの通知メッセージは、必要なら手動で削除してください。`,
      `通知先 ${tag(r.no)}（チャンネルID: ${cid}、製作者: ${r.creators.join("、") || "なし"}）を削除`
    );
  }

  const target = resolveTarget(itx, args);
  const where = `<#${target.id}>`;
  let route = cfg.routes[target.id];

  // 表示・削除は、無い時に新規作成しない
  if (name === "watch" && subcmd.name === "list") {
    if (!route) return reply(`${where} には通知設定がありません。\`/watch add\` で製作者を追加すると作成されます。`);
    return reply(route.creators.length ? `**${where} で監視中の製作者**\n` + route.creators.map((c) => `・${c}`).join("\n") : `${where} で監視中の製作者はいません。`);
  }
  if (name === "watch" && subcmd.name === "remove" && !route) return reply(`${where} には通知設定がありません。`);

  // ここから先は変更系。通知先が無ければ作る
  let created = false;
  if (!route) {
    const used = Object.keys(cfg.routes).length;
    if (used >= MAX_ROUTES) {
      return reply(
        `通知先として登録できるチャンネルは、1サーバーにつき最大${MAX_ROUTES}か所までです（現在 ${used}/${MAX_ROUTES} か所を使用中）。\n` +
        `${where} を追加するには、不要な通知先を削除してください。\`/status\` で「削除番号」（4桁）を確認し、\`/notify remove id:1001\` のように入力します。\n` +
        `※すでに登録済みのチャンネルに製作者を追加するだけなら、枠は消費しません。`
      );
    }
    route = newRoute({ type: target.type });
    // サーバー全体の既定値（all:true で設定したもの）を引き継ぐ
    if (cfg.defaults.style) route.style = cfg.defaults.style;
    if (Array.isArray(cfg.defaults.digest_hours_jst)) route.digest_hours_jst = [...cfg.defaults.digest_hours_jst];
    cfg.routes[target.id] = route;
    route.no = assignNo(cfg, target.id); // チャンネルIDの下4桁（被る場合は未使用の4桁をランダム生成）
    created = true;
  } else if (target.type != null) {
    route.type = target.type;
  }

  let text, act;
  if (name === "watch") {
    const who = String(args.name).trim();
    if (!who) return reply("製作者名が空です。");
    if (subcmd.name === "add") {
      if (route.creators.some((c) => c.toLowerCase() === who.toLowerCase())) return reply(`${where} では「${who}」はすでに登録されています。`);
      if (route.creators.length >= MAX_CREATORS) return reply(`1チャンネルに登録できるのは最大${MAX_CREATORS}人です。`);
      route.creators.push(who);
      text = `${where} に「${who}」を追加しました。` + (await siteHint(who, route.match)) +
        `\n💡 通知への反映は、${route.digest_hours_jst.length ? `次の定時更新（${route.digest_hours_jst.map((h) => h + "時").join("、")}）か、` : ""}\`/refresh\` で今すぐ行えます。`;
      act = `製作者「${who}」を追加`;
    } else {
      const before = route.creators.length;
      route.creators = route.creators.filter((c) => c.toLowerCase() !== who.toLowerCase());
      if (route.creators.length === before) return reply(`${where} に「${who}」は登録されていません。`);
      text = `${where} から「${who}」を削除しました。`;
      act = `製作者「${who}」を削除`;
    }
  } else if (name === "notify") {
    if (subcmd.name === "style") {
      const old = route.style;
      route.style = STYLES.includes(args.style) ? args.style : "standard";
      text = `${where} の通知形式を「${STYLE_LABEL[route.style]}」にしました。` + (route.style === "chat" ? CHAT_NOTE : "");
      act = `通知形式 ${STYLE_SHORT[old]} → ${STYLE_SHORT[route.style]}`;
    } else if (subcmd.name === "hours") {
      const hours = parseHours(String(args.hours));
      if (hours === null) return reply(HOURS_BAD);
      const old = route.digest_hours_jst;
      route.digest_hours_jst = hours;
      text = `${where} の定時更新を、${hoursText(hours)}にしました。` +
        (hours.length ? "\n※更新は30分ごとの確認のため、指定の時刻から最大30分ほど遅れることがあります。" : "");
      act = `定時更新 ${fmtList(old)} → ${fmtList(hours)}`;
    } else if (subcmd.name === "new") {
      route.on_new_entry = !!args.enabled;
      text = `${where} の新規掲載の通知を${route.on_new_entry ? "オン" : "オフ"}にしました。`;
      act = `新規掲載の通知を${route.on_new_entry ? "オン" : "オフ"}に変更`;
    } else if (subcmd.name === "achieved") {
      route.on_achieved = !!args.enabled;
      text = `${where} の達成の通知を${route.on_achieved ? "オン" : "オフ"}にしました。`;
      act = `達成の通知を${route.on_achieved ? "オン" : "オフ"}に変更`;
    } else if (subcmd.name === "days") {
      const old = route.achieved_days;
      route.achieved_days = Math.min(7, Math.max(1, Number(args.days) || 7));
      text = `${where} は、達成した曲を最長${route.achieved_days}日間表示します。`;
      act = `達成の表示日数 ${old}日 → ${route.achieved_days}日`;
    }
  } else if (name === "filter") {
    if (subcmd.name === "remaining") {
      const old = route.max_remaining;
      route.max_remaining = Number(args.value) > 0 ? Number(args.value) : null;
      text = route.max_remaining ? `${where} は残り${num(route.max_remaining)}再生以内の曲だけ通知します。` : `${where} の残り再生数の制限をなくしました。`;
      act = `残り再生数の上限 ${orNone(old)} → ${orNone(route.max_remaining)}`;
    } else if (subcmd.name === "milestone") {
      const old = route.min_milestone;
      route.min_milestone = Number(args.value) > 0 ? Number(args.value) : null;
      text = route.min_milestone ? `${where} は${num(route.min_milestone)}再生以上の節目だけ通知します。` : `${where} の節目の下限をなくしました。`;
      act = `節目の下限 ${orNone(old)} → ${orNone(route.min_milestone)}`;
    } else if (subcmd.name === "match") {
      const old = route.match;
      route.match = args.mode === "exact" ? "exact" : "contains";
      text = `${where} の製作者名を${route.match === "exact" ? "完全一致" : "部分一致"}で判定します。`;
      act = `一致方法 ${old === "exact" ? "完全" : "部分"} → ${route.match === "exact" ? "完全" : "部分"}`;
    }
  }

  if (!text) return reply("不明なコマンドです。");
  await saveCfg(env, gid, cfg);
  if (created) {
    text += `\n\n${where} を通知先として登録しました（管理番号 **${tag(route.no)}**）。` +
      (isForum(route.type) ? "フォーラムには「投稿」として届きます。" : "") +
      `\n${slotNote(Object.keys(cfg.routes).length)}` +
      "\n念のため、BOTにこのチャンネルの「チャンネルを見る」「メッセージを送信」「埋め込みリンク」権限が付いているかご確認ください。";
  }
  return done(text, `${act}（${tag(route.no)} <#${target.id}>${created ? "・新規登録" : ""}）`);
}

// ---------- エントリーポイント ----------
export default {
  async fetch(request, env, ctx) {
    if (request.method !== "POST") return new Response("SBAN watch bot is running.");
    const { ok, body } = await verifyRequest(request, env.DISCORD_PUBLIC_KEY);
    if (!ok) return new Response("invalid request signature", { status: 401 });

    const itx = JSON.parse(body);
    if (itx.type === 1) return json({ type: 1 }); // Discordの疎通確認(PING)
    if (itx.type === 2) {
      try {
        return json(await handleCommand(itx, env, ctx));
      } catch (e) {
        console.error(e);
        return json(reply("内部エラーが起きました。少し待ってからもう一度お試しください。"));
      }
    }
    return new Response("unsupported", { status: 400 });
  },
};
