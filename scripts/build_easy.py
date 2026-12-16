"""
easy_src.py の「やさしく言うと」を、data.js の発言URLと結びつけて ../easy.js を作る。
URL をキーにするのは、data.js を作り直してペアの順番が変わっても、ちがう発言に要約がつかないようにするため。

使い方（kokkai-mieru フォルダで実行）:
  python3 scripts/build_easy.py
"""

import json
from pathlib import Path

from easy_src import EASY

ROOT = Path(__file__).resolve().parent.parent
raw = (ROOT / "data.js").read_text(encoding="utf-8")
data = json.loads(raw.split("window.KOKKAI_DATA = ", 1)[1].rstrip().rstrip(";"))

out, missing = {}, []
for t in data["topics"]:
    for i, pair in enumerate(t["pairs"]):
        for k in ("q", "a"):
            key = f"{t['id']}-{i}{k}"
            if key in EASY:
                out[pair[k]["url"]] = EASY[key]
            else:
                missing.append(key)

(ROOT / "easy.js").write_text(
    "// build_easy.py で自動生成。手で編集しない（文は scripts/easy_src.py に書く）\n"
    "window.KOKKAI_EASY = " + json.dumps(out, ensure_ascii=False, indent=1) + ";\n",
    encoding="utf-8",
)
print(f"{len(out)}件を書き出し。要約がない発言: {missing or 'なし'}")
