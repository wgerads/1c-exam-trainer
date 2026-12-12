#!/usr/bin/env python3
"""Готовит данные для ручного сопоставления вопросов с разделами ИТС.

Для каждого вопроса печатает текст, верный ответ и до K разделов из
tools/its-toc.json, похожих по словам (TF-IDF по основам слов). Это только
подсказка: окончательный выбор раздела записан вручную в tools/its-map.tsv.

Запуск: python3 tools/its-candidates.py set-1 [K]   > кандидаты по теме
        python3 tools/its-candidates.py toc dev     > нумерованное оглавление
"""
import json, math, re, sys
from collections import Counter
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
STOP = set("какой какая какие каким каких какое который которые которых можно нельзя является будет быть если этого этом этот этих данные данных всех верны верно указанные ответы ответ вариант варианты свойство свойства объекта объект конфигурации системы помощью может могут случае".split())


def load_questions():
    s = (ROOT / "data/questions.js").read_text(encoding="utf-8")
    s = s[s.index("{"): s.rstrip().rstrip(";").rindex("}") + 1]
    return json.loads(s)["questions"]


def load_toc():
    return json.loads((ROOT / "tools/its-toc.json").read_text(encoding="utf-8"))["entries"]


def stems(t):
    words = re.findall(r"[а-яёa-z]+", t.lower().replace("ё", "е"))
    return [w[:6] for w in words if len(w) >= 4 and w not in STOP]


def main():
    toc = load_toc()
    if sys.argv[1] == "toc":
        book = sys.argv[2] if len(sys.argv) > 2 else None
        for i, e in enumerate(toc):
            if book and f"/bookmark/{book}/" not in e["url"]:
                continue
            print(f"{i}\t{'  ' * e['level']}{e['title']}")
        return
    cat = sys.argv[1]
    k = int(sys.argv[2]) if len(sys.argv) > 2 else 6
    docs = [Counter(stems(e["title"]) * 3 + stems(e["chapter"])) for e in toc]
    df = Counter(w for d in docs for w in d)
    n = len(docs)
    idf = {w: math.log(n / c) for w, c in df.items()}
    for q in load_questions():
        if q["categoryId"] != cat:
            continue
        right = " | ".join(o["text"] for o in q["options"] if o["correct"])
        qs = Counter(stems(q["text"]) * 2 + stems(right))
        scored = []
        for i, d in enumerate(docs):
            sc = sum(idf.get(w, 0) * min(c, d[w]) for w, c in qs.items() if w in d)
            if sc:
                sc /= math.sqrt(sum(d.values()))
                if "/bookmark/dev/" in toc[i]["url"]:
                    sc *= 1.3
                scored.append((sc, i))
        scored.sort(reverse=True)
        cands = "; ".join(f"{i} {toc[i]['title'][:42]}" for sc, i in scored[:k])
        print(f"{q['id']}| {q['text'][:200]} = {right[:90]}\n    > {cands}")


if __name__ == "__main__":
    main()
