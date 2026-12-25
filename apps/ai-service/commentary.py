"""Minimal semantic commentary phrasing, deterministic rendering, and sanitized diagnostics.

Gemma 4 chooses only 4 closed-enum semantic wording fields (`opener`, `framing`, `bridge`,
`score_style`) based solely on the ball outcome (no player names or scores are sent to the model).
Decorative formatting (separators and punctuation) is applied deterministically by the application,
never trusted to the LLM. Extra/unknown keys are never rendered. Output is always validated against
the exact GRAMMAR regex shared with apps/worker/editor.ts.
"""

from __future__ import annotations

import json
import re
from pathlib import Path
from typing import Literal

from pydantic import BaseModel, ConfigDict

GRAMMAR = re.compile(
    r"(?:(?:Here we go|From the crease|Now|Here comes the delivery)[,:] )?"
    r"(?:<bowler> (?:to|bowls to|delivers to) <batter>|<batter> (?:faces|is facing|takes on) <bowler>)"
    r"(?: — | - |: |, )"
    r"(?:and (?:that is |it's )?|that is |it's )?"
    r"<outcome>[.!]?"
    r"(?: (?:Score|The score|That makes it|Now|Score now)(?: is|:)? <score>[.!]?)?"
)
# Shared placeholder template fixture verified against apps/worker/editor.ts.
EXAMPLES: list[str] = json.loads(
    Path(__file__).with_name("commentary_examples.json").read_text(encoding="utf-8")
)

OPENERS: dict[str, str] = {
    "none": "",
    "now": "Now, ",
    "here_we_go": "Here we go, ",
    "from_the_crease": "From the crease, ",
    "here_comes": "Here comes the delivery, ",
}
FRAMINGS: dict[str, str] = {
    "bowler_to": "<bowler> to <batter>",
    "bowler_bowls": "<bowler> bowls to <batter>",
    "bowler_delivers": "<bowler> delivers to <batter>",
    "batter_faces": "<batter> faces <bowler>",
    "batter_facing": "<batter> is facing <bowler>",
    "batter_takes_on": "<batter> takes on <bowler>",
}
BRIDGES: dict[str, str] = {
    "none": "",
    "and": "and ",
    "that_is": "that is ",
    "its": "it's ",
    "and_that_is": "and that is ",
    "and_its": "and it's ",
}
SCORE_STYLES: dict[str, str] = {
    "none": "",
    "score": " Score: <score>.",
    "the_score": " The score is <score>.",
    "that_makes_it": " That makes it <score>.",
    "now": " Now <score>.",
    "score_now": " Score now: <score>.",
}

# Exact semantic aliases onto canonical enum values (never accepts arbitrary text).
_OPENER_ALIASES: dict[str, str] = {
    "": "none",
    "none": "none",
    "now": "now",
    "now,": "now",
    "here we go": "here_we_go",
    "here we go,": "here_we_go",
    "here_we_go": "here_we_go",
    "from the crease": "from_the_crease",
    "from the crease,": "from_the_crease",
    "from_the_crease": "from_the_crease",
    "here comes": "here_comes",
    "here comes the delivery": "here_comes",
    "here comes the delivery,": "here_comes",
    "here_comes": "here_comes",
}
_FRAMING_ALIASES: dict[str, str] = {
    "bowler_to": "bowler_to",
    "to": "bowler_to",
    "bowler_bowls": "bowler_bowls",
    "bowls to": "bowler_bowls",
    "bowls_to": "bowler_bowls",
    "bowler_delivers": "bowler_delivers",
    "delivers to": "bowler_delivers",
    "delivers_to": "bowler_delivers",
    "batter_faces": "batter_faces",
    "faces": "batter_faces",
    "batter_facing": "batter_facing",
    "is facing": "batter_facing",
    "is_facing": "batter_facing",
    "batter_takes_on": "batter_takes_on",
    "takes on": "batter_takes_on",
    "takes_on": "batter_takes_on",
}
_BRIDGE_ALIASES: dict[str, str] = {
    "": "none",
    "none": "none",
    "and": "and",
    "that_is": "that_is",
    "that is": "that_is",
    "its": "its",
    "it's": "its",
    "it\u2019s": "its",
    "and_that_is": "and_that_is",
    "and that is": "and_that_is",
    "and_its": "and_its",
    "and it's": "and_its",
    "and it\u2019s": "and_its",
}
_SCORE_STYLE_ALIASES: dict[str, str] = {
    "": "none",
    "none": "none",
    "score": "score",
    "score:": "score",
    "the_score": "the_score",
    "the score": "the_score",
    "the score is": "the_score",
    "that_makes_it": "that_makes_it",
    "that makes it": "that_makes_it",
    "now": "now",
    "score_now": "score_now",
    "score now": "score_now",
    "score now:": "score_now",
}

_FIELD_ALIASES: dict[str, dict[str, str]] = {
    "opener": _OPENER_ALIASES,
    "framing": _FRAMING_ALIASES,
    "bridge": _BRIDGE_ALIASES,
    "score_style": _SCORE_STYLE_ALIASES,
}

_DRAMATIC_OUTCOMES = frozenset({"six", "four", "bowled"})
ALLOWED_SLOTS = frozenset({"bowler", "batter", "outcome", "score"})
_SLOT_RE = re.compile(r"<([a-zA-Z0-9_]+)>")
_NON_ASCII_PUNCT_RE = re.compile(r"[\u2018\u2019\u201c\u201d\u2013]")


class Ungrounded(ValueError):
    """Raised when model output violates grounding rules; carries a fixed sanitized rule code."""

    def __init__(self, rule: str = "grammar_mismatch") -> None:
        super().__init__(rule)
        self.rule = rule


class CommentaryPhrasing(BaseModel):
    # Decorative/unknown extra keys (e.g. separator, punctuation, metadata) are ignored & never rendered.
    model_config = ConfigDict(strict=True, extra="ignore")

    opener: Literal["none", "now", "here_we_go", "from_the_crease", "here_comes"]
    framing: Literal[
        "bowler_to",
        "bowler_bowls",
        "bowler_delivers",
        "batter_faces",
        "batter_facing",
        "batter_takes_on",
    ]
    bridge: Literal["none", "and", "that_is", "its", "and_that_is", "and_its"]
    score_style: Literal[
        "none", "score", "the_score", "that_makes_it", "now", "score_now"
    ]


PHRASING_EXAMPLE_SINGLE = {
    "opener": "now",
    "framing": "bowler_bowls",
    "bridge": "none",
    "score_style": "none",
}
PHRASING_EXAMPLE_BATCH = {
    "b": [
        [1, "now", "bowler_bowls", "none", "none"],
        [2, "here_we_go", "batter_takes_on", "its", "that_makes_it"],
    ]
}

_PHRASING_SPEC = (
    "opener: none | now | here_we_go | from_the_crease | here_comes\n"
    "framing: bowler_to | bowler_bowls | bowler_delivers | batter_faces | batter_facing | batter_takes_on\n"
    "bridge: none | and | that_is | its | and_that_is | and_its\n"
    "score_style: none | score | the_score | that_makes_it | now | score_now\n"
)

COMMENTARY_PROMPT = (
    "Pick commentary phrasing for the cricket outcome as one JSON object (no names, numbers, or punctuation fields):\n"
    + _PHRASING_SPEC
    + "Example: "
    + json.dumps(PHRASING_EXAMPLE_SINGLE, separators=(",", ":"))
)

BATCH_COMMENTARY_PROMPT = (
    'For each [id,outcome] in b, return {"b":[[id,opener,framing,bridge,score_style],...]} once per id (no names, numbers, or punctuation fields):\n'
    + _PHRASING_SPEC
    + "Example: "
    + json.dumps(PHRASING_EXAMPLE_BATCH, separators=(",", ":"))
)


def parse_batch_tuple(entry: object, outcome: str = "") -> tuple[int, str]:
    """Validate one compact [seq, opener, framing, bridge, score_style] batch tuple."""
    if not isinstance(entry, list) or len(entry) != 5:
        raise Ungrounded("invalid_batch_tuple")
    seq = entry[0]
    if type(seq) is not int or seq < 1:
        raise Ungrounded("invalid_batch_seq")
    obj = {
        "opener": entry[1],
        "framing": entry[2],
        "bridge": entry[3],
        "score_style": entry[4],
    }
    return seq, parse_phrasing_object(obj, outcome)


def _is_dramatic(outcome: str) -> bool:
    norm = outcome.strip().lower().rstrip("!.")
    return norm in _DRAMATIC_OUTCOMES or "wicket" in norm or "bowled" in norm


def _normalize_choice(field: str, value: object) -> str:
    if not isinstance(value, str):
        raise Ungrounded(f"invalid_{field}")
    cleaned = re.sub(r"\s+", " ", value.strip().lower())
    canonical = _FIELD_ALIASES[field].get(cleaned)
    if canonical is None:
        raise Ungrounded(f"invalid_{field}")
    return canonical


def assemble_phrasing(phrasing: CommentaryPhrasing, outcome: str = "") -> str:
    """Deterministically apply decorative separator and punctuation around AI-selected phrasing."""
    dramatic = _is_dramatic(outcome)
    if dramatic:
        separator = " — " if phrasing.framing != "bowler_to" else ": "
        outcome_punct = "!"
    else:
        separator = ": " if phrasing.framing.startswith("bowler_") else " - "
        outcome_punct = "."
    line = (
        f"{OPENERS[phrasing.opener]}"
        f"{FRAMINGS[phrasing.framing]}"
        f"{separator}"
        f"{BRIDGES[phrasing.bridge]}"
        f"<outcome>{outcome_punct}"
        f"{SCORE_STYLES[phrasing.score_style]}"
    )
    if not GRAMMAR.fullmatch(line):
        raise Ungrounded(diagnose_template(line))
    return line


def parse_phrasing_object(obj: dict, outcome: str = "") -> str:
    """Validate and safely normalize semantic phrasing fields; ignore decorative/extra keys."""
    if not isinstance(obj, dict):
        raise TypeError("Expected object")
    if "framing" not in obj and "line" in obj:
        raise Ungrounded("legacy_line_format_returned")
    normalized: dict[str, str] = {}
    for field in ("opener", "framing", "bridge", "score_style"):
        if field not in obj:
            raise Ungrounded(f"missing_{field}")
        normalized[field] = _normalize_choice(field, obj[field])
    phrasing = CommentaryPhrasing.model_validate(normalized)
    return assemble_phrasing(phrasing, outcome)


def diagnose_template(line: str, facts: dict | None = None) -> str:
    """Return a fixed, sanitized failure code explaining why a template string failed GRAMMAR."""
    if not isinstance(line, str) or not line:
        return "empty_or_blocked_output"
    if line != line.strip():
        return "leading_or_trailing_whitespace"
    if _NON_ASCII_PUNCT_RE.search(line):
        return "non_ascii_punctuation"
    if facts:
        for field in ("bowler", "batter", "score"):
            val = facts.get(field)
            if (
                isinstance(val, str)
                and val
                and f"<{field}>" not in line
                and val.lower() in line.lower()
            ):
                return "substituted_fact_detected"
    found = _SLOT_RE.findall(line)
    if any(name not in ALLOWED_SLOTS for name in found):
        return "unapproved_placeholder"
    counts = {name: found.count(name) for name in set(found)}
    if any(c > 1 for c in counts.values()):
        return "repeated_slot"
    for required in ("bowler", "batter", "outcome"):
        if required not in counts:
            return f"missing_{required}_slot"
    if "score" in counts and not re.search(
        r"(?:Score|The score|That makes it|Now|Score now)(?: is|:)? <score>[.!]?$",
        line,
    ):
        return "invalid_score_lead"
    if not re.search(
        r"(?:<bowler> (?:to|bowls to|delivers to) <batter>|<batter> (?:faces|is facing|takes on) <bowler>)",
        line,
    ):
        return "invalid_verb_order"
    if not re.search(r"(?: — | - |: |, )", line):
        return "invalid_separator"
    return "grammar_mismatch"


def diagnose_highlights(highlights: list[str], facts: list[str]) -> str:
    if len(highlights) != 3:
        return "highlight_count"
    if len(set(highlights)) != 3:
        return "duplicate_highlight"
    if not set(highlights).issubset(facts):
        return "ungrounded_highlight"
    return "ok"
