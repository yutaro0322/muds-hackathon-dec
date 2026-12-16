"""
国会会議録検索システム API からデータを集めて ../data.js を作るスクリプト。

なぜ事前に集めるのか：
  - API の利用条件で「数秒あけてリクエストする」決まりがあり、
    年ごとの件数をその場で10回以上取ると、画面が出るまで30秒以上かかってしまう
  - 事前に集めておけば、アプリはすぐ表示でき、API にも負担をかけない

使い方（kokkai-mieru フォルダで実行）:
  python3 scripts/fetch_data.py
"""

import json
import re
import time
import unicodedata
import urllib.parse
import urllib.request
from collections import Counter
from datetime import date
from pathlib import Path

API = "https://kokkai.ndl.go.jp/api/speech"
WAIT = 3  # リクエストの間に空ける秒数（利用条件に合わせる）
YEARS = list(range(2016, date.today().year + 1))
OUT = Path(__file__).resolve().parent.parent / "data.js"

# 話題の一覧。keyword は API で検索する言葉（スペースで区切ると AND 検索になるので1語にする）
TOPICS = [
    # 小学生から
    {"id": "ijime", "group": "kids", "label": "いじめ", "keyword": "いじめ"},
    {"id": "futoko", "group": "kids", "label": "不登校", "keyword": "不登校"},
    {"id": "kyushoku", "group": "kids", "label": "給食", "keyword": "学校給食"},
    {"id": "smaho", "group": "kids", "label": "スマホ", "keyword": "スマートフォン"},
    {"id": "gakudo", "group": "kids", "label": "学童", "keyword": "放課後児童クラブ"},
    # 中高生
    {"id": "bukatsu", "group": "teens", "label": "部活", "keyword": "部活動"},
    {"id": "kosoku", "group": "teens", "label": "校則", "keyword": "校則"},
    {"id": "nyushi", "group": "teens", "label": "大学入試", "keyword": "大学入試"},
    {"id": "sns", "group": "teens", "label": "SNS", "keyword": "SNS"},
    {"id": "senkyo", "group": "teens", "label": "選挙・投票", "keyword": "主権者教育"},
    # 20代
    {"id": "shogakukin", "group": "young", "label": "奨学金", "keyword": "奨学金"},
    {"id": "gakuhi", "group": "young", "label": "学費", "keyword": "授業料"},
    {"id": "shukatsu", "group": "young", "label": "就活", "keyword": "就職活動"},
    {"id": "chingin", "group": "young", "label": "最低賃金", "keyword": "最低賃金"},
    {"id": "ai", "group": "young", "label": "生成AI", "keyword": "生成AI"},
]

ANSWER_WORDS = ("大臣", "副大臣", "政務官", "政府参考人", "局長", "長官", "審議官", "部長", "理事長", "総理")
CHAIR_WORDS = ("委員長", "議長", "会長")


def get(params):
    """API を1回呼び出して JSON を返す。呼んだあと WAIT 秒待つ"""
    params = {**params, "recordPacking": "json"}
    url = API + "?" + urllib.parse.urlencode(params)
    req = urllib.request.Request(url, headers={"User-Agent": "kokkai-mieru-student-app"})
    with urllib.request.urlopen(req, timeout=60) as res:
        data = json.load(res)
    time.sleep(WAIT)
    return data


def role_of(r):
    """発言者が「質問した人（議員）」「答えた人（大臣・役所）」「司会」「その他」のどれかを判定する"""
    head = r["speech"][:30]
    pos = r.get("speakerPosition") or ""
    if any(w in pos for w in CHAIR_WORDS) or re.match(r"○\S*(委員長|議長|会長)", head):
        return "chair"
    if pos and any(w in pos for w in ANSWER_WORDS) or "政府参考人" in head or "国務大臣" in head:
        return "answer"
    if r.get("speakerGroup"):
        return "question"
    return "other"


def clean(text):
    """発言の先頭の「○名前　」を取り、空白や改行を整える"""
    text = re.sub(r"^○\S+[\s　]+", "", text)
    text = re.sub(r"[\r\n]+[\s　]*", " ", text)
    return text.strip()


def excerpt(text, keyword, width=110):
    """キーワードの前後を切り出す。全角・半角の違いは NFKC で揃えてから探す"""
    norm = unicodedata.normalize("NFKC", text)
    kw = unicodedata.normalize("NFKC", keyword)
    i = norm.find(kw)
    if i < 0:
        return norm[:width * 2], False, False
    start = max(0, i - width)
    end = min(len(norm), i + len(kw) + width)
    # 文の区切り（。）に合わせて読みやすくする
    s = norm.rfind("。", start, i)
    if s != -1:
        start = s + 1
    e = norm.find("。", i, end + 60)
    if e != -1:
        end = e + 1
    return norm[start:end].strip(), start > 0, end < len(norm)


def pick(r, keyword):
    body = clean(r["speech"])
    text, cut_head, cut_tail = excerpt(body, keyword)
    return {
        "speaker": r["speaker"],
        "position": r.get("speakerPosition") or "",
        "group": r.get("speakerGroup") or "",
        "role": role_of(r),
        "house": r["nameOfHouse"],
        "meeting": r["nameOfMeeting"],
        "date": r["date"],
        "text": text,
        "cutHead": cut_head,
        "cutTail": cut_tail,
        "url": r["speechURL"],
    }


def build_topic(t):
    print(f"■ {t['label']}（{t['keyword']}）")
    counts = {}
    for y in YEARS:
        d = get({"any": t["keyword"], "from": f"{y}-01-01", "until": f"{y}-12-31", "maximumRecords": 1})
        counts[str(y)] = int(d.get("numberOfRecords") or 0)
        print(f"  {y}: {counts[str(y)]}件")

    # 最新100件の発言から、委員会・話した人の種類・質問と答えのペアを集める
    d = get({"any": t["keyword"], "maximumRecords": 100})
    recs = [r for r in d.get("speechRecord", []) if r["speaker"] != "会議録情報"]
    meetings = Counter(f"{r['nameOfHouse']}・{r['nameOfMeeting']}" for r in recs)
    roles = Counter(role_of(r) for r in recs)

    # 同じ会議で「質問の次が答え」になっている組を探す（チャット風に見せるため）
    by_key = {(r["issueID"], int(r["speechOrder"])): r for r in recs}
    pairs = []
    used_meetings = set()
    for r in recs:
        if role_of(r) != "question" or r["issueID"] in used_meetings:
            continue
        nxt = by_key.get((r["issueID"], int(r["speechOrder"]) + 1))
        if nxt and role_of(nxt) == "answer":
            pairs.append({"q": pick(r, t["keyword"]), "a": pick(nxt, t["keyword"])})
            used_meetings.add(r["issueID"])
        if len(pairs) >= 3:
            break

    return {
        **t,
        "total": int(d.get("numberOfRecords") or 0),
        "counts": counts,
        "meetings": meetings.most_common(5),
        "roles": dict(roles),
        "sample": len(recs),
        "pairs": pairs,
    }


def main():
    topics = [build_topic(t) for t in TOPICS]
    data = {"updated": date.today().isoformat(), "years": [str(y) for y in YEARS], "topics": topics}
    OUT.write_text("// fetch_data.py で自動生成。手で編集しない\nwindow.KOKKAI_DATA = "
                   + json.dumps(data, ensure_ascii=False, indent=1) + ";\n", encoding="utf-8")
    print("書き出し完了:", OUT)


if __name__ == "__main__":
    main()
