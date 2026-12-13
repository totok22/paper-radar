"""Manual, fixed-destination probes. Never return upstream text or credentials."""
import math

import requests

from .http import UA


def probe(source: str, keys: dict) -> str:
    endpoints = {
        "openalex": ("OPENALEX_API_KEY", "https://api.openalex.org/rate-limit", {}),
        "semantic_scholar": ("S2_API_KEY", "https://api.semanticscholar.org/graph/v1/paper/ARXIV:1706.03762",
                             {"fields": "title"}),
        "core": ("CORE_API_KEY", "https://api.core.ac.uk/v3/search/outputs/", {"q": "graph", "limit": 1}),
    }
    if source not in endpoints:
        return "未知数据源"
    field, url, params = endpoints[source]
    key = keys.get(field)
    if not key:
        return "未配置密钥" + ("，检索将共用网络额度" if source == "openalex" else "")
    headers = dict(UA)
    if source == "semantic_scholar":
        headers["x-api-key"] = key
    elif source == "core":
        headers["Authorization"] = f"Bearer {key}"
    else:
        params["api_key"] = key
    try:
        r = requests.get(url, params=params, headers=headers, timeout=(4, 8), allow_redirects=False)
        if r.status_code in (401, 403):
            return f"HTTP {r.status_code}，密钥无效或权限不足"
        if r.status_code == 429:
            return "HTTP 429，已限流，请稍后重试或检查当日额度"
        if r.status_code != 200:
            return f"请求失败，HTTP {r.status_code}"
        data = r.json()
        if source == "openalex":
            quota = data["rate_limit"]
            left, budget = quota["daily_remaining_usd"], quota["daily_budget_usd"]
            if not all(type(n) in (int, float) and math.isfinite(n) for n in (left, budget)):
                raise ValueError
            return f"连接成功，今日剩余 {left} / {budget} 美元（UTC 0 点重置）"
        field, expected = ("results", list) if source == "core" else ("paperId", str)
        if isinstance(data, dict) and isinstance(data.get(field), expected):
            return "携带密钥请求成功"
    except requests.Timeout:
        return "请求超时"
    except (KeyError, ValueError, TypeError, OverflowError):
        pass
    except requests.RequestException:
        return "连接失败，请检查网络"
    return "响应格式异常，无法确认"
