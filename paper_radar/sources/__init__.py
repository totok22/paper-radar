from .arxiv import ArxivSource
from .crossref import CrossrefJournalSource
from .deepseek_search import DeepSeekSearchSource
from .openalex import OpenAlexSource, OpenAlexJournalSource
from .semantic_scholar import S2RecommendSource
from .rss import RSSSource

REGISTRY = {
    "arxiv": ArxivSource,
    "openalex": OpenAlexSource,
    "crossref": CrossrefJournalSource,
    "journals": OpenAlexJournalSource,
    "semantic_scholar": S2RecommendSource,
    "deepseek_search": DeepSeekSearchSource,
    "rss": RSSSource,
}

__all__ = ["REGISTRY"]
