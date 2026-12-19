"""すべあな界隈カウントダウン 製作者ウォッチ → Discord Webhook 通知"""
import json, os, sys, urllib.request
from datetime import datetime, timezone, timedelta

BASE = "https://sqolpi.github.io/SBAN-countdown/data/"
JST = timezone(timedelta(hours=9))
STATE_FILE = "state.json"
DRY_RUN = os.environ.get("DRY_RUN") == "1"


def get_json(name):
    req = urllib.request.Request(BASE + name, headers={"User-Agent": "sban-watch-bot/1.0", "Cache-Control": "no-cache"})
    with urllib.request.urlopen(req, timeout=30) as r:
        return json.load(r)


def load_state():
    try:
        with open(STATE_FILE, encoding="utf-8") as f:
            return json.load(f)
    except FileNotFoundError:
        return {"last_updated": None, "notified": [], "digest_sent": None}


def save_state(s):
    s["notified"] = s["notified"][-3000:]  # 肥大化防止
    with open(STATE_FILE, "w", encoding="utf-8") as f:
        json.dump(s, f, ensure_ascii=False, indent=1)


def is_shown(x, w):
    """サイト本体と同じ表示条件（節目の95%以上、または残り1000再生以内）"""
    r = x["n"] - x["views"]
    return 0 < r <= min(x["n"] * (100 - (w.get("show_pct") or 95)) / 100, w.get("show_cap") or 1000)


def matches(x, channels, cfg):
    names = [x.get("author", ""), channels.get(x.get("ch"), {}).get("name", "")]
    names = [n.lower() for n in names if n]
    for c in cfg["creators"]:
        c = c.lower()
        if cfg.get("match") == "exact":
            if c in names:
                return True
        elif any(c in n for n in names):
            return True
    return False


def label(x, channels):
    who = channels.get(x.get("ch"), {}).get("name") or x.get("author", "?")
    return who, x["title"]


def line_watch(x, channels):
    who, title = label(x, channels)
    rem = x["n"] - x["views"]
    return f"・**{title}** / {who}\n　{x['n']:,}再生まであと **{rem:,}**（現在 {x['views']:,}）<https://www.youtube.com/watch?v={x['vid']}>"


def line_done(x, channels):
    who, title = label(x, channels)
    return f"・**{title}** / {who}\n　**{x['n']:,}再生を達成！**（現在 {x['views']:,}）<https://www.youtube.com/watch?v={x['vid']}>"


def post(header, lines):
    if not lines:
        return
    chunks, cur = [], header
    for ln in lines:
        if len(cur) + len(ln) + 1 > 1900:
            chunks.append(cur)
            cur = ""
        cur += ("\n" if cur else "") + ln
    chunks.append(cur)
    for text in chunks:
        if DRY_RUN:
            print("--- (dry run) ---\n" + text)
            continue
        body = json.dumps({"content": text}).encode()
        req = urllib.request.Request(
            os.environ["DISCORD_WEBHOOK_URL"], data=body,
            headers={"Content-Type": "application/json", "User-Agent": "sban-watch-bot/1.0"},
        )
        urllib.request.urlopen(req, timeout=30).read()


def main():
    with open("config.json", encoding="utf-8") as f:
        cfg = json.load(f)
    if not DRY_RUN and not os.environ.get("DISCORD_WEBHOOK_URL"):
        sys.exit("DISCORD_WEBHOOK_URL が設定されていません")

    state = load_state()
    watch = get_json("watch.json")
    channels, achieved = {}, {"items": []}
    try:
        channels = get_json("channels.json")
    except Exception:
        pass
    try:
        achieved = get_json("achieved.json")
    except Exception:
        pass

    shown = [x for x in watch["items"] if is_shown(x, watch) and matches(x, channels, cfg)]
    if cfg.get("max_remaining"):
        shown = [x for x in shown if x["n"] - x["views"] <= cfg["max_remaining"]]
    shown.sort(key=lambda x: x["n"] - x["views"])

    updated_changed = state.get("last_updated") != watch.get("updated")

    if updated_changed:
        # 新しく掲載された曲
        if cfg.get("on_new_entry"):
            new = [x for x in shown if f"new:{x['vid']}:{x['n']}" not in state["notified"]]
            post("📣 **節目間近リストに登場しました**", [line_watch(x, channels) for x in new])
            state["notified"] += [f"new:{x['vid']}:{x['n']}" for x in new]
        # 達成した曲
        if cfg.get("on_achieved"):
            done = [x for x in achieved.get("items", [])
                    if matches(x, channels, cfg) and f"done:{x['vid']}:{x['n']}" not in state["notified"]]
            post("🎉 **節目達成！**", [line_done(x, channels) for x in done])
            state["notified"] += [f"done:{x['vid']}:{x['n']}" for x in done]
        state["last_updated"] = watch.get("updated")

    # 定時まとめ報告（指定した時刻に現在の該当曲を全部報告）
    hours = cfg.get("digest_hours_jst") or []
    now = datetime.now(JST)
    slot = now.strftime("%Y-%m-%dT%H")
    if now.hour in hours and state.get("digest_sent") != slot:
        if shown:
            post(f"🕒 **{now.strftime('%m/%d %H時')}の定時報告**（該当 {len(shown)} 曲）", [line_watch(x, channels) for x in shown])
        else:
            post(f"🕒 **{now.strftime('%m/%d %H時')}の定時報告**", ["該当する曲はありません"])
        state["digest_sent"] = slot

    save_state(state)
    print(f"updated={watch.get('updated')} matched={len(shown)}")


if __name__ == "__main__":
    main()
