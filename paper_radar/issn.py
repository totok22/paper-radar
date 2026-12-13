"""ISSN syntax and ISO 3297 check digit."""
import re


def checked_issn(value) -> str | None:
    raw = str(value or "").strip().upper()
    if not re.fullmatch(r"[0-9]{4}-?[0-9]{3}[0-9X]", raw):
        return None
    digits = raw.replace("-", "")
    if sum((10 if c == "X" else int(c)) * (8 - i) for i, c in enumerate(digits)) % 11:
        return None
    return digits[:4] + "-" + digits[4:]
