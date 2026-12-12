#!/usr/bin/env python3
"""Собирает оглавление документации платформы на ИТС (its.1c.ru) в tools/its-toc.json.

Страницы глав (/db/<db>/content/<N>/hdoc) открыты без авторизации и содержат
оглавление главы с кодами разделов (#TI000000xxx). Адрес раздела:
https://its.1c.ru/db/<db>/bookmark/<book>/TI000000xxx

Запуск: python3 tools/its-toc-fetch.py [v8327doc]
"""
import html, json, re, sys, time, urllib.request
from pathlib import Path

DB = sys.argv[1] if len(sys.argv) > 1 else "v8327doc"
BASE = "https://its.1c.ru"
UA = {"User-Agent": "Mozilla/5.0"}
OUT = Path(__file__).with_name("its-toc.json")


def get(url):
    for i in range(3):
        try:
            req = urllib.request.Request(url, headers=UA)
            with urllib.request.urlopen(req, timeout=30) as r:
                return r.read().decode("cp1251", errors="replace")
        except Exception as e:  # noqa
            err = e
            time.sleep(2)
    raise err


def text(s):
    return html.unescape(re.sub(r"<[^>]+>", "", s)).strip()


def main():
    root = get(f"{BASE}/db/metadata/{DB}/nav_tree/13/-1_")
    guides = re.findall(r'<a href="(/db/%s/browse/13/-1/\d+)">([^<]+)</a>' % DB, root)
    entries = []
    for gurl, gtitle in guides:
        page = get(BASE + gurl)
        docs = re.findall(r'<li id="nav_d(\d+)" class="doc"><a href="[^"]+">([^<]+)</a>', page)
        for n, chtitle in docs:
            chtitle = text(chtitle)
            p = get(f"{BASE}/db/{DB}/content/{n}/hdoc")
            m = re.search(r'rel="canonical"[^>]*href="[^"]*/bookmark/(\w+)/(TI\d+)"', p)
            if not m:
                print("no bookmark:", n, chtitle, file=sys.stderr)
                continue
            book, chti = m.groups()
            mk = lambda ti: f"{BASE}/db/{DB}/bookmark/{book}/{ti}"
            entries.append({"guide": text(gtitle), "chapter": chtitle, "title": chtitle,
                            "level": 0, "url": mk(chti)})
            for ti, t in re.findall(r'<li[^>]*id="toc_%s_ti\d+"[^>]*><a href="#(TI\d+)">(.*?)</a>' % n, p):
                t = text(t)
                lvl = t.split(" ")[0].count(".") if re.match(r"^[\dА-Я]+\.", t) else 1
                entries.append({"guide": text(gtitle), "chapter": chtitle, "title": t,
                                "level": lvl, "url": mk(ti)})
            print(f"{gtitle[:30]} | {chtitle[:50]} | {book}", file=sys.stderr)
            time.sleep(0.3)
    lines = ",\n".join(json.dumps(e, ensure_ascii=False) for e in entries)
    OUT.write_text(f'{{"db": "{DB}", "source": "{BASE}/db/{DB}", "entries": [\n{lines}\n]}}\n',
                   encoding="utf-8")
    print(f"{len(entries)} entries -> {OUT}")


if __name__ == "__main__":
    main()
