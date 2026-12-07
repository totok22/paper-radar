"""Format verified or locally stored bibliographic metadata."""
from __future__ import annotations

import re

from paper_radar.http import request
from paper_radar.models import norm_doi, norm_title
from paper_radar.sources.citations import CROSSREF, _json, crossref
from paper_radar.sources.deepseek_search import biblio_from_crossref
from paper_radar.util import shanghai_today

EXTENSIONS = {"ris": "ris", "bibtex": "bib", "gbt7714": "txt"}


def _single_line(value):
    return " ".join(str(value or "").split())


def verify(paper: dict) -> dict:
    doi = norm_doi(paper.get("doi"))
    found = crossref(doi) if doi else {}
    if not doi and paper.get("title"):
        text = paper["title"]
        response = request("GET", CROSSREF, params={"query.bibliographic": text, "rows": 6},
                           timeout=12, retries=1)
        items = (_json(response).get("message") or {}).get("items") or []
        matches = [item for item in items
                   if item.get("type") in {"journal-article", "proceedings-article"}
                   and norm_title((item.get("title") or [""])[0]) == norm_title(text)]
        if len(matches) == 1:
            found = matches[0]
            doi = norm_doi(found.get("DOI"))
    if not found or not doi or norm_doi(found.get("DOI")) != doi:
        return {**paper, "verified": False}
    info = biblio_from_crossref(found)
    return {**paper, **{k: v for k, v in info.items() if v and k != "abstract"},
            "title": (found.get("title") or [paper.get("title", "")])[0],
            "volume": found.get("volume", ""), "issue": found.get("issue", ""),
            "pages": found.get("page") or found.get("article-number") or "",
            "type": found.get("type", ""), "link": f"https://doi.org/{doi}", "verified": True}


def _ris(row):
    fields = [("TY", "JOUR" if row.get("venue") else "UNPB"), ("TI", row.get("title"))]
    fields.extend(("AU", name) for name in row.get("authors") or [])
    fields.extend((tag, val) for tag, val in (
        ("PY", (row.get("published") or "")[:4]), ("JO", row.get("venue")),
        ("VL", row.get("volume")), ("IS", row.get("issue")), ("SP", row.get("pages")),
        ("DO", row.get("doi")), ("UR", row.get("link")), ("AB", row.get("abstract")),
    ) if val)
    return "\r\n".join(f"{tag}  - {_single_line(value)}" for tag, value in fields) + "\r\nER  - \r\n"


def _tex(value):
    escapes = {"\\": r"\textbackslash{}", "{": r"\{", "}": r"\}", "&": r"\&", "%": r"\%",
               "_": r"\_", "#": r"\#", "$": r"\$", "^": r"\textasciicircum{}", "~": r"\textasciitilde{}"}
    return "".join(escapes.get(c, c) for c in _single_line(value))


def _bibtex(row, index):
    fields = {
        "title": row.get("title"), "author": " and ".join(row.get("authors") or []),
        "year": (row.get("published") or "")[:4], "journal": row.get("venue"),
        "volume": row.get("volume"), "number": row.get("issue"), "pages": row.get("pages"),
        "doi": row.get("doi"), "url": row.get("link"), "eprint": row.get("arxiv_id"),
        "archivePrefix": "arXiv" if row.get("arxiv_id") else "",
    }
    kind = "article" if row.get("venue") else "misc"
    key = re.sub(r"[^a-zA-Z0-9]", "", row.get("arxiv_id") or (row.get("authors") or ["radar"])[0]) or "radar"
    lines = [f"@{kind}{{{key}{fields['year']}{index},"]
    lines.extend(f"  {k} = {{{_tex(v)}}}," for k, v in fields.items() if v)
    return "\n".join(lines) + "\n}\n"


def _gbt(row):
    authors = row.get("authors") or []
    names = ", ".join(_single_line(a) for a in authors[:3])
    if len(authors) > 3:
        names += ", 等" if re.search(r"[\u3400-\u9fff]", row.get("title", "")) else ", et al."
    title = _single_line(row.get("title"))
    year = (row.get("published") or "")[:4]
    prefix = names + ". " if names else ""
    if venue := row.get("venue"):
        line = prefix + title + "[J]. " + _single_line(venue)
        vol, issue, pages = (row.get(k) for k in ("volume", "issue", "pages"))
        if year:
            line += ", " + year
        if vol:
            line += ", " + str(vol)
        if issue:
            line += f"({issue})"
        if pages:
            line += f": {pages}"
    else:
        line = prefix + title + "[EB/OL]. "
        if row.get("published"):
            line += f"({row['published']})"
        line += f"[{shanghai_today()}]. {row.get('link') or ''}"
    if row.get("doi"):
        line += ". DOI: " + row["doi"]
    return line.rstrip(". ") + "."


def export(papers, fmt):
    if fmt == "ris":
        return "\r\n".join(_ris(row) for row in papers)
    if fmt == "bibtex":
        return "\n".join(_bibtex(row, i) for i, row in enumerate(papers, 1))
    if fmt == "gbt7714":
        return "\n".join(f"[{i}] {_gbt(row)}" for i, row in enumerate(papers, 1)) + "\n"
    raise ValueError("请选择 GB/T 7714、BibTeX 或 RIS")
