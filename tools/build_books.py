#!/usr/bin/env python3
"""Convert Standard Ebooks source repos (CC0 markup, US public-domain text) into
small JSON files the web reader loads from /books/<id>.json.

Usage: python3 tools/build_books.py <dir-with-cloned-standardebooks-repos>
Repos used (git clone --depth 1 https://github.com/standardebooks/<repo>):
  arthur-conan-doyle_the-adventures-of-sherlock-holmes
  jane-austen_pride-and-prejudice
  f-scott-fitzgerald_the-great-gatsby
"""
import json, os, re, sys
from lxml import etree

NS = {"x": "http://www.w3.org/1999/xhtml"}
SRC = sys.argv[1] if len(sys.argv) > 1 else "/tmp"
OUT = os.path.join(os.path.dirname(__file__), "..", "public", "books")

BOOKS = [
    {
        "id": "sherlock-holmes",
        "repo": "se_arthur-conan-doyle_the-adventures-of-sherlock-holmes",
        "title": "The Adventures of Sherlock Holmes",
        "titleZh": "福尔摩斯探案集",
        "author": "Arthur Conan Doyle",
        "year": 1892,
        "level": "B1–B2",
        "blurb": "12 个独立短篇，一晚读完一篇。",
        "files": ["a-scandal-in-bohemia", "the-redheaded-league", "a-case-of-identity"],
    },
    {
        "id": "pride-and-prejudice",
        "repo": "se_jane-austen_pride-and-prejudice",
        "title": "Pride and Prejudice",
        "titleZh": "傲慢与偏见",
        "author": "Jane Austen",
        "year": 1813,
        "level": "B2",
        "blurb": "长难句最多，最能练句子结构。",
        "files": [f"chapter-{i}" for i in range(1, 7)],
    },
    {
        "id": "great-gatsby",
        "repo": "se_f-scott-fitzgerald_the-great-gatsby",
        "title": "The Great Gatsby",
        "titleZh": "了不起的盖茨比",
        "author": "F. Scott Fitzgerald",
        "year": 1925,
        "level": "B2–C1",
        "blurb": "篇幅短、比喻多，最考验意译。",
        "files": [f"chapter-{i}" for i in range(1, 4)],
    },
]


def text_of(el):
    s = "".join(el.itertext())
    s = s.replace("\u2060", "").replace("\u00a0", " ")
    return re.sub(r"\s+", " ", s).strip()


def convert(book):
    chapters = []
    base = os.path.join(SRC, book["repo"], "src", "epub", "text")
    for f in book["files"]:
        tree = etree.parse(os.path.join(base, f + ".xhtml"))
        body = tree.find(".//x:body", NS)
        title_el = body.find(".//x:h2", NS)
        title = text_of(title_el) if title_el is not None else f
        if book["id"] != "sherlock-holmes":
            title = f"Chapter {title}"
        paras = []
        for el in body.iter("{%s}p" % NS["x"], "{%s}h3" % NS["x"]):
            t = text_of(el)
            if not t:
                continue
            if el.tag.endswith("h3"):
                paras.append({"h": t})
            else:
                paras.append(t)
        chapters.append({"title": title, "paragraphs": paras})
    meta = {k: book[k] for k in ("id", "title", "titleZh", "author", "year", "level", "blurb")}
    meta["source"] = "Standard Ebooks (CC0 markup; text in the US public domain)"
    meta["chapters"] = chapters
    return meta


def main():
    os.makedirs(OUT, exist_ok=True)
    index = []
    for b in BOOKS:
        data = convert(b)
        with open(os.path.join(OUT, b["id"] + ".json"), "w", encoding="utf-8") as fh:
            json.dump(data, fh, ensure_ascii=False)
        index.append({k: data[k] for k in ("id", "title", "titleZh", "author", "year", "level", "blurb")}
                     | {"chapterCount": len(data["chapters"]),
                        "words": sum(len((p if isinstance(p, str) else "").split())
                                     for c in data["chapters"] for p in c["paragraphs"])})
    with open(os.path.join(OUT, "index.json"), "w", encoding="utf-8") as fh:
        json.dump(index, fh, ensure_ascii=False, indent=1)
    print(json.dumps(index, ensure_ascii=False, indent=1))


if __name__ == "__main__":
    main()
