// 通知ボード（まとめメッセージ）の作成・投稿ロジック。
// Worker の /refresh（手動更新）と、通知役（毎日の定時更新）の両方から使います。
//
// 更新が起きるのは「定時更新」か「手動更新(/refresh)」の時だけです。
//   追加/達成があった場合 → 一覧を作り直して投稿（A,C: 新規投稿して通知 / B: 編集）
//   追加/達成が無かった場合 → 再生数だけを上書き（A: 編集 / B: 編集 / C: 前回の投稿後に発言があれば再投稿）

export const MAX_ACHIEVED_DAYS = 7; // サイト側が保持する最長日数
export const STYLES = ["standard", "edit", "chat"]; // A 標準 / B 全て編集 / C 会話があれば再送
// 旧バージョンで保存された記号(A/B/C)の読み替え（旧: A=全て編集, B=会話があれば再送, C=標準）
export const normStyle = (v) => (STYLES.includes(v) ? v : { A: "edit", B: "chat", C: "standard" }[v] || "standard");
export const isForum = (t) => t === 15 || t === 16; // フォーラム/メディアは「投稿(スレッド)」として送る
const clampDays = (d) => Math.min(MAX_ACHIEVED_DAYS, Math.max(1, Number(d) || MAX_ACHIEVED_DAYS));
const JST_OFFSET = 9 * 3600 * 1000;
const pad2 = (n) => String(n).padStart(2, "0");
// 桁区切り。標準の桁区切り関数は重い(無料枠の計算時間を食う)ので、自前の軽い処理を使う
export const commas = (n) => String(Math.trunc(Number(n)) || 0).replace(/\B(?=(\d{3})+(?!\d))/g, ",");

// ---------- Discord API ----------
export function makeDiscordApi(token, { sleep = (ms) => new Promise((r) => setTimeout(r, ms)), maxWaitMs = 10000, onFetch } = {}) {
  const UA = "DiscordBot (https://github.com/, 1.0) sban-watch";
  return async function api(method, path, body, extraHeaders) {
    for (let i = 0; i < 3; i++) {
      if (onFetch) onFetch(); // 実際の通信1回ごとに数える（再試行も含む）
      const r = await fetch("https://discord.com/api/v10" + path, {
        method,
        headers: { Authorization: `Bot ${token}`, "Content-Type": "application/json", "User-Agent": UA, ...(extraHeaders || {}) },
        body: body ? JSON.stringify(body) : undefined,
      });
      if (r.status === 429) {
        const j = await r.json().catch(() => ({}));
        const wait = ((j.retry_after || 2) + 0.5) * 1000;
        if (wait > maxWaitMs) throw Object.assign(new Error("Discord 429: rate limited"), { status: 429 });
        await sleep(wait);
        continue;
      }
      if (!r.ok) {
        const full = await r.text();
        const err = new Error(`Discord ${r.status}: ${full.slice(0, 200)}`);
        err.status = r.status;
        try { err.code = JSON.parse(full).code; } catch { /* 本文がJSONでない */ }
        throw err;
      }
      if (r.status === 204) return null;
      return r.json();
    }
    throw Object.assign(new Error("Discord rate limit: giving up"), { status: 429 });
  };
}

// ---------- サイトのデータ → 照合用の索引 ----------
// サイト本体と同じ表示条件（節目の95%以上、または残り1000再生以内）
const isShown = (x, w) => {
  const r = x.n - x.views;
  return r > 0 && r <= Math.min((x.n * (100 - (w.show_pct || 95))) / 100, w.show_cap || 1000);
};

// 名前(小文字) → 曲 の索引を1回だけ作る。製作者との照合は「名前の種類」に対してだけ行うので軽い
export function buildIndex({ watch, achieved, channels }) {
  const names = (x) => [x.author, (channels[x.ch] || {}).name].filter(Boolean).map((s) => s.toLowerCase());
  const shownIdx = new Map();
  const achIdx = new Map();
  const add = (map, x) => {
    for (const nm of new Set(names(x))) {
      let a = map.get(nm);
      if (!a) map.set(nm, (a = []));
      a.push(x);
    }
  };
  for (const x of watch.items) if (isShown(x, watch)) add(shownIdx, x);
  for (const x of (achieved && achieved.items) || []) add(achIdx, x);
  return { watch, channels, shownIdx, achIdx };
}

function pick(idx, cfg) {
  const cs = (cfg.creators || []).map((c) => c.toLowerCase());
  const hit = new Set();
  for (const [nm, items] of idx) {
    const ok = cfg.match === "exact" ? cs.includes(nm) : cs.some((c) => nm.includes(c));
    if (ok) for (const x of items) hit.add(x);
  }
  return [...hit];
}

export function computeLists(index, cfg, now) {
  let shown = pick(index.shownIdx, cfg);
  if (cfg.max_remaining) shown = shown.filter((x) => x.n - x.views <= cfg.max_remaining);
  if (cfg.min_milestone) shown = shown.filter((x) => x.n >= cfg.min_milestone);
  shown.sort((a, b) => a.n - a.views - (b.n - b.views)); // 上から、節目まで残りが少ない順

  let recent = [];
  if (cfg.on_achieved) {
    const limit = now.getTime() - clampDays(cfg.achieved_days) * 24 * 3600 * 1000; // サイトの achieved_at を使用
    recent = pick(index.achIdx, cfg)
      .filter((x) => { const t = Date.parse(x.achieved_at); return Number.isFinite(t) ? t >= limit : true; })
      .filter((x) => !cfg.min_milestone || x.n >= cfg.min_milestone)
      .sort((a, b) => (Date.parse(b.achieved_at) || 0) - (Date.parse(a.achieved_at) || 0)); // 最近達成したものが上
  }
  return { shown, recent };
}

// ---------- ボード（まとめメッセージ）の組み立て ----------
const esc = (s) => String(s).replace(/([\\*_~|`\[\]>])/g, "\\$1"); // Markdownを崩す文字をエスケープ
const yt = (vid) => `https://www.youtube.com/watch?v=${vid}`;
const n0 = commas;
const nameOf = (x, ch) => (ch[x.ch] || {}).name || x.author || "?";
export const stampJst = (now) => { const j = new Date(now.getTime() + JST_OFFSET); return `${j.getUTCMonth() + 1}/${j.getUTCDate()} ${pad2(j.getUTCHours())}:${pad2(j.getUTCMinutes())}`; };
const fmtSite = (iso) => {
  const m = /(\d{4})-(\d\d)-(\d\d)T(\d\d):(\d\d)/.exec(iso || "");
  return m ? `${+m[2]}/${+m[3]} ${m[4]}:${m[5]}` : "不明";
};

const lineWatch = (x, ch, isNew) => `・${isNew ? "🆕 " : ""}**${esc(x.title)}** / ${esc(nameOf(x, ch))}\n　${n0(x.n)}再生まであと **${n0(x.n - x.views)}**（現在 ${n0(x.views)}）\n　${yt(x.vid)}`;
const lineDone = (x, ch) => `・**${esc(x.title)}** / ${esc(nameOf(x, ch))}\n　**${n0(x.n)}再生を達成！**（${fmtSite(x.achieved_at)}・現在 ${n0(x.views)}）\n　${yt(x.vid)}`;

function limitLines(items, toLine, limit) {
  let out = "";
  let used = 0;
  for (const it of items) {
    const ln = toLine(it); // 収まる分だけ描画する（計算時間の節約）
    const next = out ? out + "\n\n" + ln : ln; // 曲の切り替わりに空行を1行入れる
    if (next.length > limit) break;
    out = next;
    used++;
  }
  if (used < items.length) out += `\n\n…ほか ${items.length - used} 曲`;
  return out;
}

export function renderBoard({ shown, recent, channels, freshNew, updated, now }) {
  const newKeys = new Set(freshNew.map((x) => `${x.vid}:${x.n}`));
  const content = freshNew.length ? "📣 **節目間近リストに登場しました**" : "📣 **節目間近リストの最新情報**";
  const embeds = [
    shown.length
      ? { color: 0x3498db, description: limitLines(shown, (x) => lineWatch(x, channels, newKeys.has(`${x.vid}:${x.n}`)), 3500) }
      : { color: 0x95a5a6, description: "該当する曲はありません" },
  ];
  if (recent.length) embeds.push({ title: "🎉 最近の達成曲", color: 0xf1c40f, description: limitLines(recent, (x) => lineDone(x, channels), 2200) });
  // 定時更新かどうかは書かない。更新の記録として、最終更新の日時だけを残す
  embeds[embeds.length - 1].footer = { text: `最終更新 ${stampJst(now)}（サイト更新 ${fmtSite(updated)} 分まで反映）` };
  return { content, embeds };
}

// ---------- ボードの投稿・編集・再投稿 ----------
// state.board = { dest, mid, at } : いま出ているボード
const payload = (board) => ({ content: board.content, embeds: board.embeds, allowed_mentions: { parse: [] } }); // 曲名の @everyone 等を発動させない

async function createForumPost(api, cid, info, title, board) {
  const body = { name: title.slice(0, 100), auto_archive_duration: 10080, message: payload(board) };
  if (info.flags && (info.flags & (1 << 4))) { // 投稿にタグが必須のフォーラム
    const tag = (info.available_tags || []).find((t) => !t.moderated);
    if (!tag) throw new Error("このフォーラムは投稿にタグが必須ですが、BOTが使えるタグがありません");
    body.applied_tags = [tag.id];
  }
  const t = await api("POST", `/channels/${cid}/threads`, body);
  return { dest: t.id, mid: (t.message && t.message.id) || t.id };
}

async function bestEffortDelete(api, old, cid) {
  try {
    if (old.dest !== cid) await api("DELETE", `/channels/${old.dest}`);               // フォーラムは投稿ごと
    else await api("DELETE", `/channels/${old.dest}/messages/${old.mid}`);            // 自分のメッセージ
  } catch { /* 削除できなくても、更新自体は成功扱い */ }
}

export async function deliverBoard({ api, cid, cfg, state, board, event, now, warnings }) {
  const old = state.board;
  const style = normStyle(cfg.style);

  // チャンネルの種別（フォーラムか）。消えたチャンネルはここで 404 になる
  let type = cfg.type;
  let info = null;
  if (type == null || isForum(type)) { info = await api("GET", `/channels/${cid}`); type = info.type; }
  const forum = isForum(type);

  let repost = !old;
  if (old) {
    if (event) {
      repost = style !== "edit"; // 追加/達成があった → 新規投稿して通知（全て編集 だけは編集のまま）
    } else if (style === "chat") {
      // 再生数だけの更新: 前回の投稿のあとに発言があれば、再投稿して一番下に出す
      try {
        const last = await api("GET", `/channels/${old.dest}/messages?limit=1`);
        repost = !(last && last[0] && last[0].id === old.mid);
      } catch (e) {
        if (e.status === 403) warnings.push("C（会話があれば再送）には、BOTの「メッセージ履歴を読む」権限が必要です（今は編集のみで動作しています）");
        else if (e.status === 404) repost = true;
        else throw e;
      }
    }
  }

  if (!repost) {
    try {
      await api("PATCH", `/channels/${old.dest}/messages/${old.mid}`, payload(board));
      state.board = { ...old, at: now.toISOString() };
      return "編集";
    } catch (e) {
      if (!(e.status === 404 || e.code === 50083)) throw e; // メッセージ/投稿が消えた・アーカイブされた → 再投稿
    }
  }
  const title = `📣 節目間近リスト ${stampJst(now)}`;
  let made;
  if (forum) made = await createForumPost(api, cid, info, title, board);
  else {
    const m = await api("POST", `/channels/${cid}/messages`, payload(board));
    made = { dest: cid, mid: m.id };
  }
  if (old) await bestEffortDelete(api, old, cid);
  state.board = { dest: made.dest, mid: made.mid, at: now.toISOString() };
  return old ? "新規投稿（古いものは削除）" : "初回投稿";
}

// ---------- 1つの通知先を更新する ----------
export async function refreshRoute({ index, cid, route, state, now, api }) {
  const cfg = { match: "contains", style: "standard", on_new_entry: true, on_achieved: true, achieved_days: 7, ...route };
  if (!(cfg.creators || []).length) return { action: "skip", note: "製作者が未設定", warnings: [] };

  state.notified = state.notified || [];
  const seen = new Set(state.notified);
  const { shown, recent } = computeLists(index, cfg, now);
  const freshNew = cfg.on_new_entry ? shown.filter((x) => !seen.has(`new:${x.vid}:${x.n}`)) : [];
  const freshDone = recent.filter((x) => !seen.has(`done:${x.vid}:${x.n}`));
  const event = freshNew.length > 0 || freshDone.length > 0;

  const board = renderBoard({ shown, recent, channels: index.channels, freshNew, updated: index.watch.updated, now });
  const warnings = [];
  const action = await deliverBoard({ api, cid, cfg, state, board, event, now, warnings });

  state.notified.push(...freshNew.map((x) => `new:${x.vid}:${x.n}`), ...freshDone.map((x) => `done:${x.vid}:${x.n}`));
  state.notified = state.notified.slice(-2000);
  return { action, event, newCount: freshNew.length, doneCount: freshDone.length, shown: shown.length, recent: recent.length, warnings };
}

// 直近のエラーを記録（/status で表示）。内容が変わった時だけ変化する
export function recordErrors(state, errors, now) {
  if (errors.length) {
    const m = errors[0].slice(0, 160);
    if (!state.last_error || state.last_error.msg !== m) state.last_error = { msg: m, at: now.toISOString() };
  } else {
    delete state.last_error;
  }
}
