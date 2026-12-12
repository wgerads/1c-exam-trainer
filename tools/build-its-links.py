#!/usr/bin/env python3
"""Собирает data/its-links.js из tools/its-map.tsv.

its-map.tsv — ручное сопоставление вопросов с разделами документации ИТС
(id, точность exact|approx|none, адрес, название). Адреса берутся из
tools/its-toc.json (оглавление, см. tools/its-toc-fetch.py); скрипт проверяет,
что каждый адрес есть в оглавлении и все вопросы банка учтены.

Запуск: python3 tools/build-its-links.py
"""
import json, re, sys
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent


def main():
    toc = json.loads((ROOT / "tools/its-toc.json").read_text(encoding="utf-8"))
    by_url = {e["url"]: e for e in toc["entries"]}
    s = (ROOT / "data/questions.js").read_text(encoding="utf-8")
    ids = [q["id"] for q in json.loads(s[s.index("{"): s.rstrip().rstrip(";").rindex("}") + 1])["questions"]]

    links, seen, errors = {}, set(), []
    for line in (ROOT / "tools/its-map.tsv").read_text(encoding="utf-8").splitlines():
        if not line.strip() or line.startswith("#"):
            continue
        qid, kind, url, _title = (line.split("\t") + ["", "", ""])[:4]
        seen.add(qid)
        if kind == "none":
            continue
        e = by_url.get(url)
        if not e or not re.match(r"^https://its\.1c\.ru/db/v\d+doc/bookmark/\w+/TI\d+$", url):
            errors.append(f"{qid}: адреса нет в оглавлении: {url}")
            continue
        chapter = re.sub(r"^(Глава|Приложение) (\d+)\..*$", lambda m: ("гл. " if m[1] == "Глава" else "прил. ") + m[2], e["chapter"])
        item = {"url": url, "title": e["title"], "book": f"{e['guide']}, {chapter}"}
        if kind == "approx":
            item["approx"] = True
        links[qid] = item
    errors += [f"{q}: нет в its-map.tsv" for q in ids if q not in seen]
    errors += [f"{q}: нет в банке вопросов" for q in seen if q not in set(ids)]
    if errors:
        print("\n".join(errors), file=sys.stderr)
        sys.exit(1)

    body = "{\n" + ",\n".join(f"{json.dumps(k)}: {json.dumps(links[k], ensure_ascii=False)}"
                               for k in ids if k in links) + "\n}"
    out = ("/* Ссылки на разделы документации ИТС (its.1c.ru) к вопросам банка.\n"
           f"   Собрано tools/build-its-links.py из tools/its-map.tsv, документация {toc['db']}.\n"
           "   Не редактировать вручную: правьте its-map.tsv и пересоберите. */\n"
           f"window.ITS_LINKS = {body};\n")
    (ROOT / "data/its-links.js").write_text(out, encoding="utf-8")
    approx = sum(1 for v in links.values() if v.get("approx"))
    print(f"вопросов: {len(ids)}, со ссылкой: {len(links)} (точно {len(links) - approx}, "
          f"приблизительно {approx}), без ссылки: {len(ids) - len(links)}, "
          f"разных адресов: {len({v['url'] for v in links.values()})}")


if __name__ == "__main__":
    main()
