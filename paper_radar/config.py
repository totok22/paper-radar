from __future__ import annotations

import os
from pathlib import Path

import yaml

from .config_schema import normalize_config
from .validate import validate_config

ZOTERO_ENV_FIELDS = {"ZOTERO_ID": "library_id", "ZOTERO_KEY": "api_key"}


def parse_dotenv(path: str | Path) -> dict[str, str]:
    """Parse a simple KEY=VALUE .env file without external dependencies."""
    file_path = Path(path)
    if not file_path.is_file():
        return {}
    values: dict[str, str] = {}
    for raw in file_path.read_text(encoding="utf-8", errors="replace").splitlines():
        line = raw.strip()
        if not line or line.startswith("#"):
            continue
        if line.startswith("export "):
            line = line[7:].strip()
        if "=" not in line:
            continue
        key, val = line.split("=", 1)
        key = key.strip()
        if not key or not key.replace("_", "").isalnum():
            continue
        val = val.strip()
        if len(val) >= 2 and val[0] == val[-1] and val[0] in {"'", '"'}:
            quote = val[0]
            val = val[1:-1]
            if quote == '"':
                val = val.replace(r'\"', '"').replace(r"\\", "\\")
        values[key] = val
    return values


def load_config(path: str | Path, *, check: bool = True, prefer_zotero_dotenv: bool = False) -> dict:
    config_path = Path(path)
    with open(config_path, encoding="utf-8") as f:
        cfg = normalize_config(yaml.safe_load(f) or {})
    dotenv = parse_dotenv(config_path.resolve().parent / ".env")

    def env(name: str) -> str:
        return os.environ.get(name) or dotenv.get(name) or ""

    llm = cfg.setdefault("llm", {})
    llm["api_key"] = env("LLM_API_KEY") or llm.get("api_key") or ""
    llm["base_url"] = env("LLM_BASE_URL") or llm.get("base_url") or "https://api.deepseek.com"
    llm["model"] = env("LLM_MODEL") or llm.get("model") or "deepseek-flash"
    effort = env("LLM_REASONING_EFFORT") or str(llm.get("reasoning_effort") or "")
    if effort:
        llm["reasoning_effort"] = effort.strip().lower()
    emb = cfg.setdefault("embedding", {})
    emb["api_key"] = env("EMBED_API_KEY") or emb.get("api_key") or ""
    emb["base_url"] = env("EMBED_BASE_URL") or emb.get("base_url") or ""
    emb["model"] = env("EMBED_MODEL") or emb.get("model") or ""
    fs = cfg.setdefault("feishu", {})
    fs["webhook"] = env("FEISHU_WEBHOOK") or fs.get("webhook") or ""
    fs["secret"] = env("FEISHU_SECRET") or fs.get("secret") or ""
    fs["app_id"] = env("FEISHU_APP_ID") or fs.get("app_id") or ""
    fs["app_secret"] = env("FEISHU_APP_SECRET") or fs.get("app_secret") or ""
    fs["receive_id"] = env("FEISHU_RECEIVE_ID") or fs.get("receive_id") or ""
    fs["receive_id_type"] = env("FEISHU_RECEIVE_ID_TYPE") or fs.get("receive_id_type") or "open_id"
    fs["open_base"] = env("FEISHU_OPEN_BASE") or fs.get("open_base") or "https://open.feishu.cn"
    src = cfg.setdefault("sources", {})
    s2 = src.setdefault("semantic_scholar", {})
    s2["api_key"] = env("S2_API_KEY") or s2.get("api_key") or ""
    ds = src.setdefault("deepseek_search", {})
    ds["api_key"] = env("LLM_API_KEY") or ds.get("api_key") or llm.get("api_key") or ""
    oa = src.setdefault("openalex", {})
    oa["api_key"] = env("OPENALEX_API_KEY") or oa.get("api_key") or ""
    oa["email"] = env("OPENALEX_EMAIL") or oa.get("email") or ""
    ds["email"] = env("OPENALEX_EMAIL") or ds.get("email") or oa.get("email") or ""
    journals = src.setdefault("journals", {})
    journals["api_key"] = journals.get("api_key") or oa.get("api_key") or ""
    journals["email"] = journals.get("email") or oa.get("email") or ""
    pdf = cfg.setdefault("pdf", {})
    pdf["email"] = env("UNPAYWALL_EMAIL") or pdf.get("email") or oa.get("email") or ""
    pdf["core_api_key"] = env("CORE_API_KEY") or pdf.get("core_api_key") or ""
    z = cfg.setdefault("zotero", {})
    for name, field in ZOTERO_ENV_FIELDS.items():
        local_value = dotenv.get(name) if prefer_zotero_dotenv else None
        z[field] = local_value or env(name) or z.get(field) or ""
    if check:
        cfg["_warnings"] = validate_config(cfg)
    return cfg
