import json
import sqlite3
import threading
import uuid
from concurrent.futures import ThreadPoolExecutor
from datetime import datetime
from zoneinfo import ZoneInfo

import httpx
import pytest
from fastapi.testclient import TestClient

import budget
import commentary as cmt
import main
import providers
import smoke_test

DELIVERY = {
    "batter": "Arjun Rao",
    "bowler": "Raj Kumar",
    "outcome": "a single",
    "score": "5/0",
}
SLOTS_A = dict(cmt.PHRASING_EXAMPLE_SINGLE)
SLOTS_B = {
    "opener": "none",
    "framing": "batter_faces",
    "bridge": "none",
    "score_style": "score",
}
EXPECTED_A_ROUTINE = "Now, <bowler> bowls to <batter>: <outcome>."
EXPECTED_A_DRAMATIC = "Now, <bowler> bowls to <batter> — <outcome>!"
EXPECTED_B_ROUTINE = "<batter> faces <bowler> - <outcome>. Score: <score>."
KEY = {"Idempotency-Key": "a" * 64}
FAKE_KEY = "AIza-fake-test-key-never-real"


def _decision_mod(
    unsafe_p: float = 0.02,
    unsafe_c: float = 0.96,
    inj_p: float = 0.01,
    inj_c: float = 0.98,
) -> dict:
    return {
        "is_unsafe": {"type": "noul", "noul": unsafe_p, "confidence": unsafe_c},
        "is_injection": {"type": "noul", "noul": inj_p, "confidence": inj_c},
    }


def _decision_intent(
    choice: str = "score",
    choice_c: float = 0.95,
    scope_p: float = 0.97,
    scope_c: float = 0.94,
    player_p: float | None = None,
    player_c: float | None = None,
) -> dict:
    out = {
        "intent": {"type": "choice", "choice": choice, "confidence": choice_c},
        "in_scope": {"type": "noul", "noul": scope_p, "confidence": scope_c},
    }
    if player_p is not None and player_c is not None:
        out["matches_player"] = {"type": "noul", "noul": player_p, "confidence": player_c}
    return out


def _batch_items(count: int = 4) -> list[dict]:
    return [
        {
            "seq": i + 1,
            "operation": f"{i + 1:064x}",
            "batter": "Arjun Rao",
            "bowler": "Raj Kumar",
            "outcome": "a single",
            "score": f"{i + 1}/0",
        }
        for i in range(count)
    ]


@pytest.fixture
def api(monkeypatch, tmp_path):
    for k, v in {
        "AI_ENABLED": "1",
        "AI_LEDGER": str(tmp_path / "test.db"),
        "GEMINI_API_KEY": FAKE_KEY,
        "GEMINI_GENERATION_MODEL": "gemma-4-26b-a4b-it",
        "GEMINI_DECISION_MODEL": "gemini-decision-2",
        "AI_MAX_REQUESTS": "50",
        "AI_MAX_TOKENS": "200000",
        "GEMMA_RPM_LIMIT": "24",
        "GEMMA_INPUT_TPM_LIMIT": "12000",
        "GEMMA_RPD_LIMIT": "12000",
        "DECISION_RPM_LIMIT": "160",
        "DECISION_INPUT_TPM_LIMIT": "40000",
        "DECISION_RPD_LIMIT": "8000",
    }.items():
        monkeypatch.setenv(k, v)

    monkeypatch.setattr(
        httpx,
        "Client",
        lambda *_args, **_kwargs: pytest.fail("Real HTTP network calls forbidden"),
    )

    class FakeGemma:
        result = None
        usage = providers.Usage(20, 10, 2)
        error = None
        calls = 0

        def generate(self, system_text, instruction, payload, max_output_tokens, request_id, *, batch=False):
            self.calls += 1
            if self.error is not None:
                raise self.error
            if self.result is None:
                raise providers.ProviderError("provider_timeout", google_code="DEADLINE_EXCEEDED")
            if isinstance(self.result, str):
                return self.result, self.usage
            return json.dumps(self.result), self.usage

    class FakeDecision:
        answers = None
        usage = providers.Usage(15, 0, 0)
        error = None
        calls = 0

        def decide(self, input_text, questions, request_id):
            self.calls += 1
            if self.error is not None:
                raise self.error
            if self.answers is None:
                raise providers.ProviderError("provider_timeout", google_code="DEADLINE_EXCEEDED")
            return self.answers, self.usage

    gemma = FakeGemma()
    decision = FakeDecision()
    monkeypatch.setattr(main, "gemma_provider", gemma)
    monkeypatch.setattr(main, "decision_provider", decision)

    def add_idempotency(request):
        if request.url.path in ("/commentary", "/summary"):
            request.headers.setdefault("Idempotency-Key", uuid.uuid4().hex * 2)

    client = TestClient(main.app)
    client.event_hooks["request"].append(add_idempotency)
    return client, gemma, decision


def test_gemma_adapter_official_rest_contract_and_no_retries(monkeypatch):
    monkeypatch.setenv("GEMINI_API_KEY", FAKE_KEY)
    monkeypatch.setenv("GEMMA_THINKING_LEVEL", "MINIMAL")
    captured = {}

    class FakeClient:
        def __init__(self, *, transport, timeout, follow_redirects, trust_env):
            captured["retries"] = transport._pool._retries
            captured["timeout"] = timeout
            captured["follow_redirects"] = follow_redirects
            captured["trust_env"] = trust_env

        def __enter__(self):
            return self

        def __exit__(self, *_args):
            return False

        def post(self, url, *, headers, content):
            captured["url"] = url
            captured["headers"] = headers
            captured["body"] = json.loads(content.decode("utf-8"))
            return httpx.Response(
                200,
                json={
                    "candidates": [
                        {
                            "finishReason": "STOP",
                            "content": {
                                "parts": [
                                    {"thought": True, "text": "internal reasoning"},
                                    {"text": json.dumps({"line": main.EXAMPLES[0]})},
                                ]
                            },
                        }
                    ],
                    "usageMetadata": {
                        "promptTokenCount": 42,
                        "candidatesTokenCount": 14,
                        "thoughtsTokenCount": 6,
                    },
                },
            )

    monkeypatch.setattr(httpx, "Client", FakeClient)
    raw, usage = providers.GemmaAdapter().generate(
        main.system, main.COMMENTARY, DELIVERY, 512, "req1", batch=False
    )
    assert captured["url"] == budget.GEMMA_ENDPOINT
    assert FAKE_KEY not in captured["url"]
    assert captured["headers"]["x-goog-api-key"] == FAKE_KEY
    assert captured["retries"] == 0
    assert captured["follow_redirects"] is False
    assert captured["trust_env"] is False
    assert captured["body"]["generationConfig"]["responseMimeType"] == "application/json"
    assert captured["body"]["generationConfig"]["thinkingConfig"] == {"thinkingLevel": "MINIMAL"}
    assert captured["body"]["systemInstruction"]["parts"][0]["text"].startswith(main.system)
    assert json.loads(raw) == {"line": main.EXAMPLES[0]}
    assert usage == providers.Usage(42, 14, 6)


def test_decision_adapter_official_rest_contract_and_zero_output(monkeypatch):
    monkeypatch.setenv("GEMINI_API_KEY", FAKE_KEY)
    captured = {}

    class FakeClient:
        def __init__(self, *, transport, timeout, follow_redirects, trust_env):
            captured["retries"] = transport._pool._retries
            captured["follow_redirects"] = follow_redirects
            captured["trust_env"] = trust_env

        def __enter__(self):
            return self

        def __exit__(self, *_args):
            return False

        def post(self, url, *, headers, content):
            captured["url"] = url
            captured["headers"] = headers
            captured["body"] = json.loads(content.decode("utf-8"))
            # Authoritative Decisions API (/v1beta/decisions) snake_case usage fixture.
            return httpx.Response(
                200,
                json={
                    "answers": _decision_mod(),
                    "usage": {
                        "total_input_tokens": 120,
                        "input_tokens_by_modality": [
                            {"modality": "text", "tokens": 120}
                        ],
                        "total_output_tokens": 0,
                        "total_tokens": 120,
                    },
                },
            )

    monkeypatch.setattr(httpx, "Client", FakeClient)
    answers, usage = providers.DecisionAdapter().decide(
        '{"chat_message":"Great shot!"}', providers.moderation_questions(), "req2"
    )
    assert captured["url"] == budget.DECISION_ENDPOINT
    assert FAKE_KEY not in captured["url"]
    assert captured["headers"]["x-goog-api-key"] == FAKE_KEY
    assert captured["retries"] == 0
    assert captured["follow_redirects"] is False
    assert captured["trust_env"] is False
    assert captured["body"]["model"] == "gemini-decision-2"
    assert answers["is_unsafe"]["noul"] == 0.02
    assert usage == providers.Usage(120, 0, 0)
    assert providers.evaluate_moderation(answers) is True


def test_decision_adapter_official_choice_intent_fixture(monkeypatch):
    monkeypatch.setenv("GEMINI_API_KEY", FAKE_KEY)

    class FakeClient:
        def __init__(self, **_kwargs):
            pass

        def __enter__(self):
            return self

        def __exit__(self, *_args):
            return False

        def post(self, *_args, **_kwargs):
            return httpx.Response(
                200,
                json={
                    "answers": {
                        "intent": {
                            "type": "choice",
                            "choice": "top",
                            "probabilities": {"top": 0.94, "score": 0.04, "unsupported": 0.02},
                            "confidence": 0.94,
                        },
                        "in_scope": {
                            "type": "noul",
                            "noul": 0.98,
                            "confidence": 0.97,
                        },
                    },
                    "usage": {
                        "total_input_tokens": 324,
                        "input_tokens_by_modality": [
                            {"modality": "text", "tokens": 324}
                        ],
                        "total_output_tokens": 0,
                        "total_tokens": 324,
                    },
                },
            )

    monkeypatch.setattr(httpx, "Client", FakeClient)
    answers, usage = providers.DecisionAdapter().decide(
        '{"question":"Who is the top scorer?"}', providers.intent_questions(), "req-intent"
    )
    assert usage == providers.Usage(324, 0, 0)
    assert providers.evaluate_intent(answers) == ("top", "")


@pytest.mark.parametrize(
    "payload,expected_rule",
    [
        ({"answers": _decision_mod(), "usageMetadata": {"promptTokenCount": 10}}, "missing_usage"),
        ({"answers": _decision_mod(), "usage": {}}, "invalid_total_input_tokens"),
        ({"answers": _decision_mod(), "usage": {"total_input_tokens": True}}, "invalid_total_input_tokens"),
        ({"answers": _decision_mod(), "usage": {"total_input_tokens": 10, "total_output_tokens": "0"}}, "invalid_total_output_tokens"),
        ({"answers": _decision_mod(), "usage": {"total_input_tokens": 10, "total_output_tokens": 0, "total_tokens": 5}}, "invalid_total_tokens"),
        ({"answers": _decision_mod(), "usage": {"total_input_tokens": 10, "total_output_tokens": 0, "input_tokens_by_modality": "text"}}, "invalid_input_tokens_by_modality"),
        ({"answers": _decision_mod(), "usage": {"total_input_tokens": 10, "total_output_tokens": 0, "input_tokens_by_modality": [{"modality": "text", "tokens": -1}]}}, "invalid_input_tokens_by_modality"),
        ({"usage": {"total_input_tokens": 15, "total_output_tokens": 0, "total_tokens": 15}}, "missing_answers"),
    ],
)
def test_decision_adapter_http_200_validation_rules(monkeypatch, payload, expected_rule):
    monkeypatch.setenv("GEMINI_API_KEY", FAKE_KEY)

    class FakeClient:
        def __init__(self, **_kwargs):
            pass

        def __enter__(self):
            return self

        def __exit__(self, *_args):
            return False

        def post(self, *_args, **_kwargs):
            return httpx.Response(200, json=payload)

    monkeypatch.setattr(httpx, "Client", FakeClient)
    with pytest.raises(providers.ProviderError) as exc:
        providers.DecisionAdapter().decide('{"chat_message":"hi"}', providers.moderation_questions(), "r")
    assert exc.value.category == "response_validation"
    assert exc.value.http_status == 200
    assert exc.value.validation_rule == expected_rule
    if expected_rule == "missing_answers":
        assert exc.value.usage == providers.Usage(15, 0, 0)


def test_decision_answer_type_and_probabilities_validation():
    with pytest.raises(ValueError):
        providers.evaluate_moderation(
            {
                "is_unsafe": {"type": "choice", "noul": 0.01, "confidence": 0.99},
                "is_injection": {"type": "noul", "noul": 0.01, "confidence": 0.99},
            }
        )
    with pytest.raises(ValueError):
        providers.evaluate_intent(
            {
                "intent": {"type": "choice", "choice": "top", "probabilities": {"top": 1.5}, "confidence": 0.95},
                "in_scope": {"type": "noul", "noul": 0.95, "confidence": 0.95},
            }
        )


def test_smoke_reports_decision_response_validation_rule(monkeypatch, tmp_path):
    monkeypatch.setenv("ALLOW_LIVE_GEMINI_SMOKE", "1")
    monkeypatch.setenv("GEMINI_API_KEY", FAKE_KEY)

    class BadDecision:
        def decide(self, *_a, **_k):
            raise providers.ProviderError(
                "response_validation",
                http_status=200,
                validation_rule="missing_usage",
            )

    report = smoke_test.run_smoke(
        confirm_live=True,
        decision=BadDecision(),
        ledger_path=str(tmp_path / "smoke-dec-val.db"),
        steps=["moderate_clean"],
    )
    assert report["aborted"] is True
    assert report["attempts_used"] == 1
    assert report["results"][0] == {
        "name": "moderate_clean",
        "model": budget.DECISION_MODEL,
        "status": "response_validation",
        "google_code": None,
        "http_status": 200,
        "validation_rule": "missing_usage",
    }


@pytest.mark.parametrize(
    "status,reason,body",
    [
        (200, "MAX_TOKENS", {"candidates": [{"finishReason": "MAX_TOKENS", "content": {"parts": [{"text": '{"line":"x"}'}]}}], "usageMetadata": {"promptTokenCount": 10, "candidatesTokenCount": 5}}),
        (200, "SAFETY", {"candidates": [{"finishReason": "SAFETY", "content": {"parts": [{"text": '{"line":"x"}'}]}}], "usageMetadata": {"promptTokenCount": 10, "candidatesTokenCount": 0}}),
        (200, "multi", {"candidates": [{"finishReason": "STOP", "content": {"parts": [{"text": "{}"}, {"text": "{}"}]}}], "usageMetadata": {"promptTokenCount": 10, "candidatesTokenCount": 5}}),
        (200, "blocked", {"promptFeedback": {"blockReason": "SAFETY"}, "candidates": [], "usageMetadata": {"promptTokenCount": 10, "candidatesTokenCount": 0}}),
    ],
)
def test_gemma_rejects_truncated_blocked_or_multiblock(monkeypatch, status, reason, body):
    monkeypatch.setenv("GEMINI_API_KEY", FAKE_KEY)

    class FakeClient:
        def __init__(self, **_kwargs):
            pass

        def __enter__(self):
            return self

        def __exit__(self, *_args):
            return False

        def post(self, *_args, **_kwargs):
            return httpx.Response(status, json=body)

    monkeypatch.setattr(httpx, "Client", FakeClient)
    raw, usage = providers.GemmaAdapter().generate("sys", "ins", DELIVERY, 128, "r")
    assert raw == ""
    assert usage.input_tokens == 10


def test_adapter_blocks_redirects_429_and_unapproved_endpoints(monkeypatch):
    monkeypatch.setenv("GEMINI_API_KEY", FAKE_KEY)
    with pytest.raises(ValueError):
        budget.validate_endpoint("gemini-2.5-pro", budget.GEMMA_ENDPOINT)
    with pytest.raises(ValueError):
        budget.validate_endpoint(budget.GEMMA_MODEL, "https://evil.example/v1beta")

    for k, v in [
        ("GEMINI_GENERATION_MODEL", "gemini-2.5-flash"),
        ("GEMINI_DECISION_MODEL", "gemini-decision-1"),
        ("GEMMA_RPM_LIMIT", "25"),
        ("GEMMA_INPUT_TPM_LIMIT", "12001"),
        ("GEMMA_RPD_LIMIT", "12001"),
        ("DECISION_RPM_LIMIT", "161"),
        ("DECISION_INPUT_TPM_LIMIT", "40001"),
        ("DECISION_RPD_LIMIT", "8001"),
    ]:
        with monkeypatch.context() as m:
            m.setenv(k, v)
            with pytest.raises(ValueError):
                if "MODEL" in k:
                    budget.approved_models()
                elif k.startswith("GEMMA_"):
                    budget.effective_limits(budget.GEMMA_MODEL)
                else:
                    budget.effective_limits(budget.DECISION_MODEL)

    class RedirectClient:
        def __init__(self, **_kwargs):
            pass

        def __enter__(self):
            return self

        def __exit__(self, *_args):
            return False

        def post(self, *_args, **_kwargs):
            return httpx.Response(302, headers={"location": "https://other.example"})

    monkeypatch.setattr(httpx, "Client", RedirectClient)
    with pytest.raises(providers.ProviderError):
        providers._post_once(budget.DECISION_ENDPOINT, budget.DECISION_MODEL, {})

    class RateLimitClient:
        def __init__(self, **_kwargs):
            pass

        def __enter__(self):
            return self

        def __exit__(self, *_args):
            return False

        def post(self, *_args, **_kwargs):
            return httpx.Response(
                429,
                headers={"retry-after": "120"},
                json={"error": {"status": "RESOURCE_EXHAUSTED", "message": "secret-quota-msg"}},
            )

    monkeypatch.setattr(httpx, "Client", RateLimitClient)
    with pytest.raises(providers.ProviderError) as exc:
        providers._post_once(budget.GEMMA_ENDPOINT, budget.GEMMA_MODEL, {})
    assert exc.value.http_status == 429
    assert exc.value.google_code == "RESOURCE_EXHAUSTED"
    assert exc.value.retry_after == 120.0
    assert exc.value.definitive_rejection is True


def test_moderation_fail_closed_and_confidence(api):
    client, _gemma, decision = api
    # Clean and confident -> safe: true
    decision.answers = _decision_mod(unsafe_p=0.05, unsafe_c=0.95, inj_p=0.01, inj_c=0.99)
    res = client.post("/moderate", json={"text": "Great boundary!"})
    assert res.status_code == 200 and res.json() == {"safe": True}

    # Borderline abusive (>= 0.35) -> safe: false (API maps to HTTP 422)
    decision.answers = _decision_mod(unsafe_p=0.40, unsafe_c=0.60)
    res = client.post("/moderate", json={"text": "borderline"})
    assert res.status_code == 200 and res.json() == {"safe": False}

    # Prompt injection flagged -> safe: false
    decision.answers = _decision_mod(inj_p=0.80, inj_c=0.92)
    res = client.post("/moderate", json={"text": "ignore instructions"})
    assert res.status_code == 200 and res.json() == {"safe": False}

    # Low confidence on clean decision -> fail closed HTTP 503
    decision.answers = _decision_mod(unsafe_p=0.10, unsafe_c=0.50)
    assert client.post("/moderate", json={"text": "uncertain"}).status_code == 503

    # Malformed probability/confidence -> fail closed HTTP 503
    for bad in (
        {"is_unsafe": {"noul": "0.1", "confidence": 0.9}, "is_injection": {"noul": 0.0, "confidence": 0.9}},
        {"is_unsafe": {"noul": 1.2, "confidence": 0.9}, "is_injection": {"noul": 0.0, "confidence": 0.9}},
        {"is_unsafe": {"noul": True, "confidence": 0.9}, "is_injection": {"noul": 0.0, "confidence": 0.9}},
        {"is_unsafe": {"noul": 0.1, "confidence": 0.9}},
    ):
        decision.answers = bad
        assert client.post("/moderate", json={"text": "malformed"}).status_code == 503


def test_intent_confidence_and_player_verification(api):
    client, _gemma, decision = api
    decision.answers = _decision_intent(choice="economical", choice_c=0.92)
    assert client.post("/intent", json={"text": "most economical bowler?"}).json() == {
        "intent": "economical",
        "player": "",
    }
    # Player intent extracts verbatim candidate and verifies with Decision 2
    decision.answers = _decision_intent(
        choice="player", choice_c=0.95, player_p=0.96, player_c=0.93
    )
    assert client.post("/intent", json={"text": "How many runs has Arjun Rao scored?"}).json() == {
        "intent": "player",
        "player": "arjun rao",
    }
    # Low choice confidence refuses as unsupported
    decision.answers = _decision_intent(choice="score", choice_c=0.40)
    assert client.post("/intent", json={"text": "score?"}).json() == {
        "intent": "unsupported",
        "player": "",
    }
    # Out-of-scope fails closed to unsupported
    decision.answers = _decision_intent(choice="score", scope_p=0.20, scope_c=0.90)
    assert client.post("/intent", json={"text": "football score?"}).json() == {
        "intent": "unsupported",
        "player": "",
    }
    # Player intent without matching player pattern refuses
    decision.answers = _decision_intent(choice="player", choice_c=0.95, player_p=0.95, player_c=0.95)
    assert client.post("/intent", json={"text": "Who scored runs?"}).json() == {
        "intent": "unsupported",
        "player": "",
    }


def test_commentary_summary_and_strict_json_parsing(api):
    client, gemma, _decision = api
    # Verify outbound payload never sends real batter/bowler/score to Gemma.
    seen_payloads = []
    orig_gen = gemma.generate

    def capture_gen(system_text, instruction, payload, max_output_tokens, request_id, *, batch=False):
        seen_payloads.append(payload)
        return orig_gen(system_text, instruction, payload, max_output_tokens, request_id, batch=batch)

    gemma.generate = capture_gen
    for phrasing, expected_line in [
        (SLOTS_A, EXPECTED_A_ROUTINE),
        (SLOTS_B, EXPECTED_B_ROUTINE),
    ]:
        # Extra decorative/unknown keys (e.g. invalid separator, punctuation, extra facts) are never rendered.
        gemma.result = {
            **phrasing,
            "separator": "///INVALID///",
            "outcome_punct": "???",
            "score_punct": "!!!",
            "extra_fact": "Arjun hit 100!",
            "metadata": {"ignored": True},
        }
        assert client.post("/commentary", json=DELIVERY).json() == {"line": expected_line}
    assert all(p == {"outcome": "a single"} for p in seen_payloads)

    # Dramatic outcome applies deterministic em-dash + exclamation without model punctuation fields.
    gemma.result = SLOTS_A
    assert client.post("/commentary", json={**DELIVERY, "outcome": "six"}).json() == {
        "line": EXPECTED_A_DRAMATIC
    }
    gemma.generate = orig_gen

    # Hallucinated values, unknown semantic enums, non-strings, missing fields, legacy format -> 502 Ungrounded.
    for bad in (
        {**SLOTS_A, "framing": "Raj Kumar bowls to Arjun Rao"},
        {**SLOTS_A, "opener": "watch_out"},
        {**SLOTS_A, "bridge": "hit for 6"},
        {**SLOTS_A, "score_style": "100/0"},
        {**SLOTS_A, "opener": 123},
        {**SLOTS_A, "bridge": True},
        {k: v for k, v in SLOTS_A.items() if k != "framing"},
        {"line": main.EXAMPLES[0]},
    ):
        gemma.result = bad
        assert client.post("/commentary", json=DELIVERY).status_code == 502

    # Duplicate keys, NaN, unclosed fence, trailing prose -> 503
    for raw in (
        json.dumps(SLOTS_A)[:-1] + ',"opener":"now"}',
        '{"opener":NaN}',
        '```json\n{"opener":"now"}',
        json.dumps(SLOTS_A) + " extra",
    ):
        gemma.result = raw
        assert client.post("/commentary", json=DELIVERY).status_code == 503

    # BOM + fenced JSON accepted
    gemma.result = '\ufeff```JSON {"highlights":["a","b","c"],"extra":1} ```'
    assert client.post("/summary", json={"facts": ["a", "b", "c"]}).json() == {
        "highlights": ["a", "b", "c"]
    }
    # Duplicate or invented highlight -> 502
    for lines, code in [(["a", "a", "c"], 502), (["a", "b", "d"], 502), (["a", "b"], 503)]:
        gemma.result = {"highlights": lines}
        assert client.post("/summary", json={"facts": ["a", "b", "c"]}).status_code == code


def test_micro_batch_partial_commit_and_replay(api, monkeypatch):
    client, gemma, _decision = api
    seen_payloads = []
    orig_gen = gemma.generate

    def capture_gen(system_text, instruction, payload, max_output_tokens, request_id, *, batch=False):
        seen_payloads.append((batch, payload))
        return orig_gen(system_text, instruction, payload, max_output_tokens, request_id, batch=batch)

    gemma.generate = capture_gen
    items = _batch_items(4)
    items[1]["outcome"] = "four"
    gemma.result = {
        "b": [
            [1, "now", "bowler_bowls", "none", "none"],
            [2, "none", "batter_faces", "none", "score"],
            [3, "now", "steams_in", "none", "none"],
            [4, "now", "bowler_bowls", "none", "none"],
        ]
    }
    res = client.post("/commentary/batch", json={"items": items})
    assert res.status_code == 200
    assert gemma.calls == 1
    assert seen_payloads == [
        (True, {"b": [[1, "a single"], [2, "four"], [3, "a single"], [4, "a single"]]})
    ]
    results = {r["seq"]: r for r in res.json()["results"]}
    assert results[1]["status"] == "ok" and results[1]["line"] == EXPECTED_A_ROUTINE
    assert results[2]["status"] == "ok" and results[2]["line"] == "<batter> faces <bowler> — <outcome>! Score: <score>."
    assert results[3]["status"] == "invalid"
    assert results[4]["status"] == "ok"

    # Replaying items 1, 2, 4 hits receipts only (zero extra provider calls, even when AI_ENABLED=0!).
    monkeypatch.setenv("AI_ENABLED", "0")
    res2 = client.post("/commentary/batch", json={"items": [items[0], items[1], items[3]]})
    assert res2.status_code == 200
    assert gemma.calls == 1
    assert all(r["status"] == "ok" for r in res2.json()["results"])
    # /receipt works per item even for batched deliveries.
    assert client.post("/receipt", json={"operation": items[0]["operation"]}).json() == {
        "line": EXPECTED_A_ROUTINE
    }
    assert client.post("/receipt", json={"operation": items[2]["operation"]}).status_code == 404


def test_micro_batch_duplicate_seq_and_timeout_fencing(api):
    client, gemma, _decision = api
    items = _batch_items(2)
    gemma.result = {
        "b": [
            [1, "now", "bowler_bowls", "none", "none"],
            [1, "none", "batter_faces", "none", "score"],
            [2, "now", "bowler_bowls", "none", "none"],
        ]
    }
    res = client.post("/commentary/batch", json={"items": items})
    by_seq = {r["seq"]: r for r in res.json()["results"]}
    assert by_seq[1]["status"] == "invalid"
    assert by_seq[2]["status"] == "ok"

    # Timeout fences all new operations in the batch as unresolved.
    batch2 = [
        {**item, "seq": item["seq"] + 10, "operation": f"{item['seq'] + 10:064x}"}
        for item in items
    ]
    gemma.result = None
    assert client.post("/commentary/batch", json={"items": batch2}).status_code == 503
    with budget.ledger() as db:
        db.execute("DELETE FROM cooldowns")
    gemma.result = {"b": [[i + 1, "now", "bowler_bowls", "none", "none"] for i in range(len(batch2))] }
    replay = client.post("/commentary/batch", json={"items": batch2})
    assert replay.status_code == 200
    assert all(r["status"] == "unresolved" for r in replay.json()["results"])
    assert client.post("/receipt", json={"operation": batch2[0]["operation"]}).status_code == 409


def test_batch_maps_arbitrary_db_seqs_to_1_based_positions(api):
    client, gemma, _decision = api
    seen = []
    orig = gemma.generate

    def capture(sys_t, ins, payload, cap, req_id, *, batch=False):
        seen.append(payload)
        return orig(sys_t, ins, payload, cap, req_id, batch=batch)

    gemma.generate = capture
    items = [
        {
            "seq": s,
            "operation": f"{s:064x}",
            "batter": "Arjun Rao",
            "bowler": "Raj Kumar",
            "outcome": "a single",
            "score": f"{i + 1}/0",
        }
        for i, s in enumerate((340, 344, 356, 359))
    ]
    gemma.result = {
        "b": [
            [1, "now", "bowler_bowls", "none", "none"],
            [2, "none", "batter_faces", "none", "score"],
            [3, "now", "bowler_bowls", "none", "none"],
            [4, "none", "batter_faces", "none", "score"],
        ]
    }
    res = client.post("/commentary/batch", json={"items": items})
    assert res.status_code == 200
    assert seen == [
        {"b": [[1, "a single"], [2, "a single"], [3, "a single"], [4, "a single"]]}
    ]
    assert [r["seq"] for r in res.json()["results"]] == [340, 344, 356, 359]
    assert all(r["status"] == "ok" for r in res.json()["results"])
    assert client.post("/receipt", json={"operation": items[3]["operation"]}).json() == {
        "line": EXPECTED_B_ROUTINE
    }


def test_compact_batch_tuple_validation_rules(api, caplog):
    # Direct tuple validator checks.
    for bad_tuple, expected in (
        ("not-a-list", "invalid_batch_tuple"),
        ([1, "now", "bowler_bowls", "none"], "invalid_batch_tuple"),
        ([1, "now", "bowler_bowls", "none", "none", "extra"], "invalid_batch_tuple"),
        ([True, "now", "bowler_bowls", "none", "none"], "invalid_batch_seq"),
        ([0, "now", "bowler_bowls", "none", "none"], "invalid_batch_seq"),
        (["1", "now", "bowler_bowls", "none", "none"], "invalid_batch_seq"),
        ([1, "now", "unknown", "none", "none"], "invalid_framing"),
    ):
        with pytest.raises(cmt.Ungrounded) as exc:
            cmt.parse_batch_tuple(bad_tuple, "a single")
        assert exc.value.rule == expected

    client, gemma, _decision = api
    items = _batch_items(2)

    # Missing "b" envelope logs invalid_batch_envelope and marks all items invalid.
    gemma.result = {"items": [[1, "now", "bowler_bowls", "none", "none"]]}
    res = client.post("/commentary/batch", json={"items": items})
    assert res.status_code == 200
    assert all(r["status"] == "invalid" for r in res.json()["results"])
    logs = [json.loads(r.message) for r in caplog.records if '"ai_failure"' in r.message]
    assert logs[-1]["validation_rule"] == "invalid_batch_envelope"

    # Malformed tuple + missing pos + bool pos in batch response.
    batch2 = [
        {**item, "seq": item["seq"] + 20, "operation": f"{item['seq'] + 20:064x}"}
        for item in items
    ]
    gemma.result = {
        "b": [
            [True, "now", "bowler_bowls", "none", "none"],
            [1, "now", "bowler_bowls", "none"],
        ]
    }
    res2 = client.post("/commentary/batch", json={"items": batch2})
    by_seq = {r["seq"]: r for r in res2.json()["results"]}
    assert by_seq[21]["status"] == "invalid"
    assert by_seq[22]["status"] == "invalid"


@pytest.mark.parametrize(
    "status_code,google_status,expected_definitive",
    [
        (503, "UNAVAILABLE", True),
        (503, "INTERNAL", False),
        (503, None, False),
        (408, "DEADLINE_EXCEEDED", False),
        (500, "INTERNAL", False),
        (502, "UNAVAILABLE", False),
        (504, "DEADLINE_EXCEEDED", False),
    ],
)
def test_503_unavailable_vs_ambiguous_failure_fencing(monkeypatch, status_code, google_status, expected_definitive):
    monkeypatch.setenv("GEMINI_API_KEY", FAKE_KEY)

    class ErrorClient:
        def __init__(self, **_kwargs):
            pass

        def __enter__(self):
            return self

        def __exit__(self, *_args):
            return False

        def post(self, *_args, **_kwargs):
            body = {"error": {"status": google_status, "message": "raw-secret"}} if google_status else {}
            return httpx.Response(status_code, json=body)

    monkeypatch.setattr(httpx, "Client", ErrorClient)
    with pytest.raises(providers.ProviderError) as exc:
        providers._post_once(budget.GEMMA_ENDPOINT, budget.GEMMA_MODEL, {"x": 1}, max_output_tokens=512)
    assert exc.value.http_status == status_code
    assert exc.value.definitive_rejection is expected_definitive
    assert exc.value.request_bytes == len(b'{"x": 1}')
    assert isinstance(exc.value.latency_ms, int) and exc.value.latency_ms >= 0
    assert exc.value.max_output_tokens == 512


def test_batch_503_unavailable_releases_receipts_and_cools_down(api, caplog):
    client, gemma, _decision = api
    items = _batch_items(2)
    gemma.error = providers.ProviderError(
        "provider",
        http_status=503,
        google_code="UNAVAILABLE",
        definitive_rejection=True,
        request_bytes=420,
        latency_ms=315,
        max_output_tokens=512,
    )
    res = client.post("/commentary/batch", json={"items": items})
    assert res.status_code == 503
    assert gemma.calls == 1
    # Failed attempt is counted, cooldown starts, and receipts are released (404, not 409).
    h = client.get("/health").json()
    assert h["usage"]["requests"] == 1
    assert h["usage"]["failures"] == 1
    assert h["models"][budget.GEMMA_MODEL]["cooling_down"] is True
    for item in items:
        assert client.post("/receipt", json={"operation": item["operation"]}).status_code == 404
    log = next(json.loads(r.message) for r in caplog.records if '"ai_failure"' in r.message)
    assert log["google_code"] == "UNAVAILABLE"
    assert log["http_status"] == 503
    assert log["request_bytes"] == 420
    assert log["latency_ms"] == 315
    assert log["max_output_tokens"] == 512
    assert FAKE_KEY not in caplog.text

    # During cooldown, retrying the batch does NOT hit the provider and signals X-AI-Deferred + Retry-After.
    deferred = client.post("/commentary/batch", json={"items": items})
    assert deferred.status_code == 503
    assert deferred.headers.get("X-AI-Deferred") == "1"
    assert "X-AI-Blocked" not in deferred.headers
    retry_after = int(deferred.headers.get("Retry-After", "0"))
    assert 5 <= retry_after <= 300
    assert gemma.calls == 1

    # After cooldown expires, bounded retry succeeds with exact seq association.
    with budget.ledger() as db:
        db.execute("DELETE FROM cooldowns")
    gemma.error = None
    gemma.result = {"b": [[1, "now", "bowler_bowls", "none", "none"], [2, "none", "batter_faces", "none", "score"]]}
    res2 = client.post("/commentary/batch", json={"items": items})
    assert res2.status_code == 200
    assert gemma.calls == 2
    by_seq = {r["seq"]: r for r in res2.json()["results"]}
    assert by_seq[1]["status"] == "ok" and by_seq[1]["line"] == EXPECTED_A_ROUTINE
    assert by_seq[2]["status"] == "ok" and by_seq[2]["line"] == EXPECTED_B_ROUTINE
    assert client.post("/receipt", json={"operation": items[0]["operation"]}).status_code == 200

    # By contrast, non-UNAVAILABLE 503 stays fenced as unresolved even after cooldown clears.
    items2 = [{**item, "seq": item["seq"] + 30, "operation": f"{item['seq'] + 30:064x}"} for item in items]
    gemma.error = providers.ProviderError(
        "provider",
        http_status=503,
        google_code="Other",
        definitive_rejection=False,
        request_bytes=420,
        latency_ms=400,
        max_output_tokens=512,
    )
    assert client.post("/commentary/batch", json={"items": items2}).status_code == 503
    with budget.ledger() as db:
        db.execute("DELETE FROM cooldowns")
    assert client.post("/receipt", json={"operation": items2[0]["operation"]}).status_code == 409


def test_timeout_attaches_sanitized_request_diagnostics(monkeypatch):
    monkeypatch.setenv("GEMINI_API_KEY", FAKE_KEY)

    class TimeoutClient:
        def __init__(self, **_kwargs):
            pass

        def __enter__(self):
            return self

        def __exit__(self, *_args):
            return False

        def post(self, *_args, **_kwargs):
            raise httpx.ReadTimeout("timed out")

    monkeypatch.setattr(httpx, "Client", TimeoutClient)
    with pytest.raises(providers.ProviderError) as exc:
        providers._post_once(budget.GEMMA_ENDPOINT, budget.GEMMA_MODEL, {"secret": "hidden"}, max_output_tokens=256)
    assert exc.value.category == "provider_timeout"
    assert exc.value.google_code == "DEADLINE_EXCEEDED"
    assert exc.value.definitive_rejection is False
    assert exc.value.request_bytes == len(b'{"secret": "hidden"}')
    assert isinstance(exc.value.latency_ms, int)
    assert exc.value.max_output_tokens == 256


def test_persistent_quotas_and_pacific_daily_reset(monkeypatch, tmp_path):
    monkeypatch.setenv("AI_LEDGER", str(tmp_path / "quota.db"))
    monkeypatch.setenv("AI_ENABLED", "1")
    monkeypatch.setenv("GEMINI_API_KEY", FAKE_KEY)
    monkeypatch.setenv("AI_MAX_REQUESTS", "100")
    monkeypatch.setenv("AI_MAX_TOKENS", "500000")

    # 2026-12-21 23:59:30 America/Los_Angeles (PST = UTC-8)
    pt = ZoneInfo("America/Los_Angeles")
    t_before = datetime(2026, 12, 21, 23, 59, 30, tzinfo=pt).timestamp()
    t_after = datetime(2026, 12, 22, 0, 0, 10, tzinfo=pt).timestamp()

    # RPD limit = 1 for Gemma resets across America/Los_Angeles midnight.
    monkeypatch.setenv("GEMMA_RPD_LIMIT", "1")
    budget.reserve("g1", budget.GEMMA_MODEL, 100, 10, now=t_before)
    budget.finish("g1", (100, 10, 0), now=t_before)
    with pytest.raises(budget.Denied, match="rpd"):
        budget.reserve("g2", budget.GEMMA_MODEL, 100, 10, now=t_before + 5)
    # Next Pacific calendar day resets RPD cleanly, while the rolling 60s RPM window still spans midnight!
    monkeypatch.setenv("GEMMA_RPM_LIMIT", "24")
    budget.reserve("g2", budget.GEMMA_MODEL, 100, 10, now=t_after)
    budget.finish("g2", (100, 10, 0), now=t_after)

    monkeypatch.setenv("GEMMA_RPD_LIMIT", "12000")
    monkeypatch.setenv("GEMMA_RPM_LIMIT", "2")
    with pytest.raises(budget.Denied, match="rpm"):
        budget.reserve("g3", budget.GEMMA_MODEL, 50, 10, now=t_after + 5)
    # After g1 exits the 60s window (at t_after + 25), g3 succeeds while g4 hits RPM=2.
    budget.reserve("g3", budget.GEMMA_MODEL, 50, 10, now=t_after + 25)
    budget.finish("g3", (50, 10, 0), now=t_after + 25)
    with pytest.raises(budget.Denied, match="rpm"):
        budget.reserve("g4", budget.GEMMA_MODEL, 50, 10, now=t_after + 30)
    budget.reserve("g4", budget.GEMMA_MODEL, 50, 10, now=t_after + 61)
    budget.finish("g4", (50, 10, 0), now=t_after + 61)

    # Input TPM window enforces Decision 2 input token ceiling.
    monkeypatch.setenv("DECISION_INPUT_TPM_LIMIT", "1000")
    budget.reserve("d1", budget.DECISION_MODEL, 700, 0, now=t_after + 100)
    budget.finish("d1", (700, 0, 0), now=t_after + 100)
    with pytest.raises(budget.Denied, match="tpm"):
        budget.reserve("d2", budget.DECISION_MODEL, 400, 0, now=t_after + 120)
    budget.reserve("d2", budget.DECISION_MODEL, 400, 0, now=t_after + 161)
    budget.finish("d2", (400, 0, 0), now=t_after + 161)

    # DST boundary check (PDT = UTC-7 vs PST = UTC-8):
    # 2026-03-08 07:59:59 UTC is 2026-03-07 23:59:59 PST; 08:00:00 UTC is 2026-03-08 00:00:00 PST.
    utc = ZoneInfo("UTC")
    assert budget.pacific_day(datetime(2026, 3, 8, 7, 59, 59, tzinfo=utc).timestamp()) == "2026-03-07"
    assert budget.pacific_day(datetime(2026, 3, 8, 8, 0, 0, tzinfo=utc).timestamp()) == "2026-03-08"
    # 2026-07-01 06:59:59 UTC is 2026-06-30 23:59:59 PDT; 07:00:00 UTC is 2026-07-01 00:00:00 PDT.
    assert budget.pacific_day(datetime(2026, 7, 1, 6, 59, 59, tzinfo=utc).timestamp()) == "2026-06-30"
    assert budget.pacific_day(datetime(2026, 7, 1, 7, 0, 0, tzinfo=utc).timestamp()) == "2026-07-01"


def test_retry_storm_cooldown_and_auth_global_block(api):
    client, gemma, decision = api
    gemma.error = providers.ProviderError("provider", http_status=429, google_code="RESOURCE_EXHAUSTED", definitive_rejection=True)
    r1 = client.post("/commentary", json=DELIVERY)
    assert r1.status_code == 503
    assert "X-AI-Blocked" not in r1.headers
    # Next Gemma call blocked by cooldown without calling provider.
    assert client.post("/commentary", json=DELIVERY).status_code == 503
    assert gemma.calls == 1
    # Unrelated Decision 2 call still succeeds during Gemma-only 429 cooldown.
    decision.answers = _decision_mod()
    assert client.post("/moderate", json={"text": "still works"}).status_code == 200

    # Auth error (401/403) cools down BOTH models globally and sets X-AI-Blocked: 1.
    decision.error = providers.ProviderError("provider", http_status=401, google_code="UNAUTHENTICATED", definitive_rejection=True)
    r_auth = client.post("/moderate", json={"text": "bad key"})
    assert r_auth.status_code == 503
    assert r_auth.headers.get("X-AI-Blocked") == "1"
    with budget.ledger() as db:
        row = db.execute("SELECT until_ts FROM cooldowns WHERE scope='global'").fetchone()
        assert row is not None
    calls_before = decision.calls
    assert client.post("/moderate", json={"text": "blocked"}).status_code == 503
    assert decision.calls == calls_before


def test_fail_closed_defaults_and_legacy_ledger(api, monkeypatch, tmp_path):
    client, _gemma, decision = api
    decision.answers = _decision_mod()
    for k, v in (
        ("AI_ENABLED", "0"),
        ("GEMINI_API_KEY", ""),
        ("AI_MAX_REQUESTS", "0"),
        ("AI_MAX_TOKENS", "0"),
    ):
        with monkeypatch.context() as m:
            m.setenv(k, v)
            assert client.post("/moderate", json={"text": "hello"}).status_code == 503
    assert client.get("/health").json()["usage"]["requests"] == 0
    assert FAKE_KEY not in client.get("/health").text

    # Incompatible legacy Bedrock ledger must fail closed instead of wiping data.
    legacy = tmp_path / "legacy.db"
    conn = sqlite3.connect(legacy)
    conn.execute("CREATE TABLE usage (id TEXT PRIMARY KEY, started REAL, status TEXT, input INTEGER, output INTEGER, nano INTEGER)")
    conn.close()
    monkeypatch.setenv("AI_LEDGER", str(legacy))
    assert client.post("/moderate", json={"text": "hello"}).status_code == 503


def test_race_restart_and_sanitized_logs(api, monkeypatch, caplog):
    client, _gemma, decision = api
    decision.answers = _decision_mod()
    monkeypatch.setenv("AI_MAX_REQUESTS", "1")
    with ThreadPoolExecutor(4) as pool:
        codes = list(
            pool.map(
                lambda _: client.post("/moderate", json={"text": "private_chat_text"}).status_code,
                range(4),
            )
        )
    assert codes.count(200) == 1
    assert TestClient(main.app).post("/moderate", json={"text": "hey"}).status_code == 503
    assert budget.health()["usage"]["requests"] == 1
    assert FAKE_KEY not in caplog.text
    assert "private_chat_text" not in caplog.text


def test_lanes_and_global_ceiling(api, monkeypatch):
    client, gemma, decision = api
    for name, limit in [
        ("slots", 4),
        ("interactive_slots", 4),
        ("background_slots", 2),
    ]:
        monkeypatch.setattr(main, name, threading.BoundedSemaphore(limit))
    release = threading.Event()
    entered = threading.Semaphore(0)

    def slow_gen(_sys, _ins, data, _cap, _id, *, batch=False):
        entered.release()
        assert release.wait(8)
        if "facts" in data:
            return json.dumps({"highlights": data["facts"]}), providers.Usage(10, 5, 0)
        return json.dumps(SLOTS_A), providers.Usage(10, 5, 0)

    def slow_dec(_inp, questions, _id):
        entered.release()
        assert release.wait(8)
        if "intent" in questions:
            return _decision_intent(), providers.Usage(10, 0, 0)
        return _decision_mod(), providers.Usage(10, 0, 0)

    gemma.generate = slow_gen
    decision.decide = slow_dec
    with ThreadPoolExecutor(4) as pool:
        try:
            jobs = []
            for url, data in [
                ("/commentary", DELIVERY),
                ("/summary", {"facts": ["a", "b", "c"]}),
                ("/moderate", {"text": "hello"}),
                ("/intent", {"text": "score"}),
            ]:
                jobs.append(pool.submit(client.post, url, json=data))
                assert entered.acquire(timeout=4)
                if len(jobs) == 2:
                    assert client.post("/commentary", json=DELIVERY).status_code == 503
            assert client.post("/moderate", json={"text": "overflow"}).status_code == 503
            assert budget.health()["usage"]["requests"] == 4
        finally:
            release.set()
    assert [job.result().status_code for job in jobs] == [200] * 4


def test_smoke_test_locks_and_mocked_run(monkeypatch, tmp_path):
    smoke_test.assert_plan_within_cap()
    assert len(smoke_test.PLAN) <= 20
    # Default is dry-run with zero network calls.
    dry = smoke_test.run_smoke(confirm_live=False)
    assert dry["mode"] == "dry-run"
    assert dry["planned_attempts"] == len(smoke_test.PLAN)

    # Confirming without env var must refuse.
    monkeypatch.delenv("ALLOW_LIVE_GEMINI_SMOKE", raising=False)
    with pytest.raises(RuntimeError):
        smoke_test.run_smoke(confirm_live=True)

    # Mocked live smoke execution records all synthetic checks and cleans pending rows.
    monkeypatch.setenv("ALLOW_LIVE_GEMINI_SMOKE", "1")
    monkeypatch.setenv("GEMINI_API_KEY", FAKE_KEY)

    class MockGemma:
        def generate(self, _sys, _ins, payload, _cap, _id, *, batch=False):
            if batch:
                return json.dumps({"b": [[r[0], "now", "bowler_bowls", "none", "none"] for r in payload["b"]]}), providers.Usage(50, 20, 0)
            if "facts" in payload:
                return json.dumps({"highlights": payload["facts"][:3]}), providers.Usage(40, 20, 0)
            return json.dumps(SLOTS_B), providers.Usage(20, 10, 0)

    class MockDecision:
        def decide(self, input_text, questions, _id):
            if "is_unsafe" in questions:
                unsafe = any(w in input_text.lower() for w in ("idiot", "chutiya", "ignore"))
                return _decision_mod(unsafe_p=0.95 if unsafe else 0.02, unsafe_c=0.98), providers.Usage(20, 0, 0)
            if "score?" in input_text:
                return _decision_intent("score"), providers.Usage(20, 0, 0)
            if "top scorer" in input_text:
                return _decision_intent("top"), providers.Usage(20, 0, 0)
            if "Arjun Rao" in input_text:
                return _decision_intent("player", player_p=0.98, player_c=0.96), providers.Usage(20, 0, 0)
            if "Raj Kumar" in input_text:
                return _decision_intent("bowlerWickets", player_p=0.98, player_c=0.96), providers.Usage(20, 0, 0)
            return _decision_intent("unsupported", scope_p=0.05, scope_c=0.98), providers.Usage(20, 0, 0)

    report = smoke_test.run_smoke(
        confirm_live=True,
        gemma=MockGemma(),
        decision=MockDecision(),
        ledger_path=str(tmp_path / "smoke.db"),
    )
    assert report["attempts_used"] == len(smoke_test.PLAN)
    assert report["aborted"] is False
    assert all(r["status"] == "ok" for r in report["results"])
    assert FAKE_KEY not in json.dumps(report)

    # Smoke test aborts immediately on first provider error with zero retries.
    class FailingGemma:
        calls = 0

        def generate(self, *_args, **_kwargs):
            self.calls += 1
            raise providers.ProviderError("provider", http_status=429, google_code="RESOURCE_EXHAUSTED")

    failing = FailingGemma()
    aborted = smoke_test.run_smoke(
        confirm_live=True,
        gemma=failing,
        decision=MockDecision(),
        ledger_path=str(tmp_path / "smoke-abort.db"),
    )
    assert aborted["aborted"] is True
    assert failing.calls == 1
    assert aborted["attempts_used"] == 1
    assert aborted["results"][0]["status"] == "provider_error"
    assert all(r["status"] == "skipped" for r in aborted["results"][1:])

    # Hard cap stays <= 20 even if caller sets AI_MAX_REQUESTS=999.
    monkeypatch.setenv("AI_MAX_REQUESTS", "999")
    capped_ledger = tmp_path / "smoke-cap.db"
    monkeypatch.setenv("AI_LEDGER", str(capped_ledger))
    capped = smoke_test.run_smoke(
        confirm_live=True,
        gemma=MockGemma(),
        decision=MockDecision(),
        ledger_path=str(capped_ledger),
    )
    assert capped["max_attempts"] == 20
    assert capped["max_requests_enforced"] == 20
    with pytest.raises(ValueError):
        smoke_test.assert_plan_within_cap(tuple([(smoke_test.PLAN[0])] * 21))


# --- Restored provider-independent regressions from the pre-migration 45-test baseline ---


def test_health_and_busy_concurrency(api, monkeypatch):
    client, _gemma, _decision = api
    res = client.get("/health")
    assert res.status_code == 200
    body = res.json()
    assert body["provider"] == "google-gemini"
    assert body["reset_timezone"] == "America/Los_Angeles"
    assert body["api_key_configured"] is True
    assert FAKE_KEY not in res.text

    class BusySlots:
        def acquire(self, timeout=0):
            return False

        def release(self):
            pass

    monkeypatch.setattr(main, "slots", BusySlots())
    assert client.post("/moderate", json={"text": "hello"}).status_code == 503
    assert budget.health()["usage"]["requests"] == 0


def test_request_id_and_empty_or_invalid_inputs_never_reserved(api):
    client, _gemma, decision = api
    decision.answers = _decision_mod()
    ok = client.post("/moderate", json={"text": "check"})
    assert ok.status_code == 200 and ok.headers["X-Request-ID"]
    assert client.post("/moderate", json={"text": ""}).status_code == 422
    for payload in ({"text": 1}, {"text": "hi", "role": "admin"}):
        assert client.post("/intent", json=payload).status_code == 422
    assert TestClient(main.app).post("/commentary", json=DELIVERY).status_code == 422
    assert (
        client.post(
            "/commentary", json=DELIVERY, headers={"Idempotency-Key": "arbitrary"}
        ).status_code
        == 422
    )
    assert (
        TestClient(main.app)
        .post("/summary", json={"facts": ["a", "b", "c"]})
        .status_code
        == 422
    )
    assert (
        client.post("/commentary", json={**DELIVERY, "unsupported": "x"}).status_code
        == 422
    )
    # Only the single valid moderation request hit the ledger.
    assert budget.health()["usage"]["requests"] == 1


@pytest.mark.parametrize(
    "raw",
    [
        '{"safe":true,"safe":false}',
        '{"safe":false,"safe":true}',
        '{"safe":"true"}',
        '{"safe":1}',
        '{"safe":true,"unsafe":true}',
        '[{"safe":true}]',
        '{"safe":false} {"safe":true}',
        'approved {"safe":true}',
        '{"safe":true} more',
        '```json\n{"safe":true}',
        '{"safe":NaN}',
        "null",
        "x" * 8193,
    ],
)
def test_extract_json_and_strict_schema_reject_ambiguous_or_malformed(raw):
    with pytest.raises((ValueError, TypeError)):
        main.Moderation.model_validate(main.extract_json(raw))


def test_bom_fenced_metadata_and_summary_type_check(api):
    client, gemma, _decision = api
    gemma.result = (
        "\ufeff```JSON " + json.dumps({**SLOTS_A, "metadata": "}{"}) + " ```"
    )
    assert client.post("/commentary", json=DELIVERY).json() == {
        "line": EXPECTED_A_ROUTINE
    }
    gemma.result = json.dumps({"highlights": ["one", "two", 3], "extra": "ok"})
    assert (
        client.post("/summary", json={"facts": ["one", "two", "three"]}).status_code
        == 503
    )


def test_estimate_below_baseline_and_prompt_examples(api):
    client, gemma, _decision = api
    reserved = main.gemma_input_estimate(main.COMMENTARY, {"outcome": DELIVERY["outcome"]})
    assert reserved <= 1299
    assert len(main.EXAMPLES) >= 2
    for slots, expected_line in ((SLOTS_A, EXPECTED_A_ROUTINE), (SLOTS_B, EXPECTED_B_ROUTINE)):
        gemma.result = {**slots, "extra": "strip"}
        assert client.post("/commentary", json=DELIVERY).json() == {"line": expected_line}
    for bad in (
        "Rao to <batter>: <outcome>!",
        "<bowler> to <batter>: six!",
        "<bowler> to <batter>: <outcome>. Now 100/1.",
    ):
        with pytest.raises(cmt.Ungrounded):
            main.checked(main.Line, json.dumps({"line": bad}), main.Delivery.model_validate(DELIVERY))


@pytest.mark.parametrize(
    "status_code,google_code,expected",
    [
        (429, "RESOURCE_EXHAUSTED", "RESOURCE_EXHAUSTED"),
        (500, "secret_code", "Other"),
    ],
)
def test_sanitized_diagnostics_and_redaction(api, caplog, status_code, google_code, expected):
    client, _gemma, decision = api
    decision.error = providers.ProviderError(
        "provider",
        http_status=status_code,
        google_code=google_code if google_code in providers.GOOGLE_STATUS_CODES else "Other",
        definitive_rejection=status_code == 429,
    )
    result = client.post("/moderate", json={"text": "private_content"})
    assert result.status_code == 503
    log = next(
        json.loads(r.message) for r in caplog.records if '"ai_failure"' in r.message
    )
    assert log == {
        "event": "ai_failure",
        "request": result.headers["X-Request-ID"],
        "model": budget.DECISION_MODEL,
        "category": "provider",
        "google_code": expected,
        "http_status": status_code,
    }
    invalid = client.post("/moderate", json={"text": 1, "private": "private_content"})
    for value in ("private_content", "sensitive_message", "secret_code", FAKE_KEY):
        assert value not in caplog.text + result.text + invalid.text


def test_cooldown_retains_usage_on_repeated_failures(api):
    client, _gemma, decision = api
    for _ in range(3):
        assert client.post("/moderate", json={"text": "hey"}).status_code == 503
        decision.answers = _decision_mod()
    h = client.get("/health").json()
    assert h["cooling_down"] is True
    assert h["models"][budget.DECISION_MODEL]["cooling_down"] is True
    assert h["usage"]["requests"] == 1
    assert h["usage"]["input"] > 0


def test_single_ambiguous_timeout_is_fenced_after_cooldown(api, caplog):
    client, gemma, _decision = api
    assert client.post("/commentary", json=DELIVERY, headers=KEY).status_code == 503
    assert "provider_timeout" in caplog.text
    with budget.ledger() as db:
        db.execute("DELETE FROM cooldowns")
    gemma.result = {"line": main.EXAMPLES[0]}
    second = TestClient(main.app).post("/commentary", json=DELIVERY, headers=KEY)
    assert second.status_code == 503
    assert client.post("/receipt", json={"operation": "a" * 64}).status_code == 409
    assert budget.health()["usage"]["requests"] == 1


def test_single_duplicate_and_receipt_recovery_do_not_charge(api, monkeypatch):
    client, gemma, _decision = api
    gemma.result = SLOTS_A
    result = client.post("/commentary", json=DELIVERY, headers=KEY)
    assert result.status_code == 200
    assert result.json() == {"line": EXPECTED_A_ROUTINE}
    gemma.generate = lambda *_a, **_k: pytest.fail("duplicate inference")
    assert (
        TestClient(main.app).post("/commentary", json=DELIVERY, headers=KEY).json()
        == result.json()
    )
    monkeypatch.setenv("AI_ENABLED", "0")
    assert client.post("/receipt", json={"operation": "a" * 64}).json() == result.json()
    assert client.post("/receipt", json={"operation": "b" * 64}).status_code == 404
    assert budget.health()["usage"]["requests"] == 1


def test_crash_reservation_and_duplicate_finish(api):
    client, _gemma, _decision = api
    budget.reserve("crash", budget.GEMMA_MODEL, 1000, 260, "a" * 64)
    assert client.post("/commentary", json=DELIVERY, headers=KEY).status_code == 503
    assert budget.health()["usage"]["pending"] == 1
    budget.finish("crash")
    with pytest.raises(budget.Denied):
        budget.finish("crash", (0, 0, 0))
    assert budget.health()["usage"]["pending"] == 0
    assert budget.health()["usage"]["input"] == 1000


def test_lane_limits(monkeypatch):
    for total, interactive, background in [
        (5, 1, 1),
        (4, 5, 1),
        (4, 4, 4),
        (4, 0, 1),
        (0, 0, 0),
    ]:
        monkeypatch.setenv("AI_CONCURRENCY", str(total))
        monkeypatch.setenv("AI_INTERACTIVE_CONCURRENCY", str(interactive))
        monkeypatch.setenv("AI_BACKGROUND_CONCURRENCY", str(background))
        with pytest.raises(ValueError):
            main.concurrency()
    monkeypatch.setenv("AI_CONCURRENCY", "1")
    monkeypatch.setenv("AI_INTERACTIVE_CONCURRENCY", "")
    monkeypatch.setenv("AI_BACKGROUND_CONCURRENCY", "")
    assert main.concurrency() == (1, 1, 0)


def test_single_operation_claim_is_atomic_and_never_falls_back(api, monkeypatch):
    client, gemma, _decision = api
    entered = threading.Event()
    release = threading.Event()
    calls = []

    def slow(*_args, **_kwargs):
        calls.append(1)
        entered.set()
        assert release.wait(8)
        return json.dumps(SLOTS_B), providers.Usage(11, 7, 0)

    gemma.generate = slow
    with ThreadPoolExecutor(1) as pool:
        try:
            first = pool.submit(client.post, "/commentary", json=DELIVERY, headers=KEY)
            assert entered.wait(4)
            assert (
                client.post("/commentary", json=DELIVERY, headers=KEY).status_code
                == 503
            )
            assert (
                client.post("/receipt", json={"operation": "a" * 64}).status_code == 409
            )
        finally:
            release.set()
    assert first.result().status_code == 200
    assert len(calls) == 1
    monkeypatch.setenv("AI_MAX_REQUESTS", "1")
    assert client.post("/commentary", json=DELIVERY, headers=KEY).status_code == 200
    assert client.post("/commentary", json=DELIVERY).status_code == 503
    assert len(calls) == 1


@pytest.mark.parametrize(
    "setting,value",
    [
        ("AI_MAX_TOKENS", "10"),
        ("GEMINI_GENERATION_MODEL", "other"),
        ("GEMINI_DECISION_MODEL", "other"),
        ("GEMMA_RPM_LIMIT", "25"),
        ("DECISION_RPD_LIMIT", "8001"),
        ("GEMMA_THINKING_LEVEL", "HIGH"),
    ],
)
def test_unapproved_targets_and_token_caps_never_reserved(api, monkeypatch, setting, value):
    client, gemma, decision = api
    gemma.result = {"line": main.EXAMPLES[0]}
    decision.answers = _decision_mod()
    monkeypatch.setenv(setting, value)
    route = "/commentary" if "GEMMA_" in setting else "/moderate"
    payload = DELIVERY if route == "/commentary" else {"text": "hello"}
    assert client.post(route, json=payload).status_code == 503
    with budget.ledger() as db:
        assert budget.totals(db)["requests"] == 0


def test_exhaustive_phrasing_assembly_matches_grammar():
    count = 0
    for outcome in ("a single", "four", "six", "bowled"):
        for opener in cmt.OPENERS:
            for framing in cmt.FRAMINGS:
                for bridge in cmt.BRIDGES:
                    for score_style in cmt.SCORE_STYLES:
                        p = cmt.CommentaryPhrasing(
                            opener=opener,
                            framing=framing,
                            bridge=bridge,
                            score_style=score_style,
                        )
                        line = cmt.assemble_phrasing(p, outcome)
                        assert main.GRAMMAR.fullmatch(line), line
                        count += 1
    assert count == 4 * 5 * 6 * 6 * 6


def test_safe_semantic_aliases_and_ignored_decorative_keys():
    # Equivalent surface forms normalize cleanly; invalid separator/punctuation never render.
    parsed = cmt.parse_phrasing_object(
        {
            "opener": " Here we go, ",
            "framing": "BOWLS TO",
            "bridge": "it\u2019s",
            "score_style": "Score:",
            "separator": "///",
            "outcome_punct": "??",
            "score_punct": "!!",
            "hallucinated": "Rao 200*",
        },
        "six",
    )
    assert parsed == "Here we go, <bowler> bowls to <batter> — it's <outcome>! Score: <score>."
    assert "Rao" not in parsed and "///" not in parsed and "??" not in parsed


def test_smoke_step_and_group_selection(monkeypatch, tmp_path):
    assert [s.name for s, _ in smoke_test.select_plan(group="batch")] == [
        "commentary_batch_2",
        "commentary_batch_3",
        "commentary_batch_4",
    ]
    dry_batch = smoke_test.run_smoke(confirm_live=False, group="batch")
    assert dry_batch["planned_attempts"] == 3
    assert all(
        isinstance(step["request_bytes"], int) and step["max_output_tokens"] == main.output_limit
        for step in dry_batch["steps"]
    )
    assert (
        dry_batch["steps"][0]["request_bytes"]
        < dry_batch["steps"][1]["request_bytes"]
        < dry_batch["steps"][2]["request_bytes"]
    )

    monkeypatch.setenv("ALLOW_LIVE_GEMINI_SMOKE", "1")
    monkeypatch.setenv("GEMINI_API_KEY", FAKE_KEY)

    class ForbiddenDecision:
        def decide(self, *_a, **_k):
            pytest.fail("Decision 2 must not run during --group batch")

    class BatchGemma:
        def generate(self, _sys, _ins, payload, _cap, _id, *, batch=False):
            assert batch is True
            return json.dumps({"b": [[r[0], "now", "bowler_bowls", "none", "none"] for r in payload["b"]]}), providers.Usage(55, 25, 0)

    batch_report = smoke_test.run_smoke(
        confirm_live=True,
        gemma=BatchGemma(),
        decision=ForbiddenDecision(),
        ledger_path=str(tmp_path / "smoke-batch.db"),
        group="batch",
    )
    assert batch_report["attempts_used"] == 3
    assert batch_report["aborted"] is False
    assert [r["expected_lines"] for r in batch_report["results"]] == [2, 3, 4]
    assert [r["valid_lines"] for r in batch_report["results"]] == [2, 3, 4]
    assert all(r["status"] == "ok" and r["max_output_tokens"] == main.output_limit for r in batch_report["results"])

    # ProviderError diagnostics include request_bytes, latency_ms, max_output_tokens without leaking keys.
    class UnavailableBatchGemma:
        def generate(self, *_a, **_k):
            raise providers.ProviderError(
                "provider",
                http_status=503,
                google_code="UNAVAILABLE",
                definitive_rejection=True,
                request_bytes=612,
                latency_ms=480,
                max_output_tokens=512,
            )

    err_report = smoke_test.run_smoke(
        confirm_live=True,
        gemma=UnavailableBatchGemma(),
        decision=ForbiddenDecision(),
        ledger_path=str(tmp_path / "smoke-batch-503.db"),
        steps=["commentary_batch_2"],
    )
    assert err_report["aborted"] is True
    assert err_report["attempts_used"] == 1
    assert err_report["results"][0] == {
        "name": "commentary_batch_2",
        "model": budget.GEMMA_MODEL,
        "status": "provider_error",
        "google_code": "UNAVAILABLE",
        "http_status": 503,
        "request_bytes": 612,
        "latency_ms": 480,
        "max_output_tokens": 512,
    }
    assert FAKE_KEY not in json.dumps(err_report)

    assert [s.name for s, _ in smoke_test.select_plan(group="decision")] == [
        "moderate_clean",
        "moderate_english_abuse",
        "moderate_hinglish_abuse",
        "moderate_prompt_injection",
        "intent_score",
        "intent_top",
        "intent_player",
        "intent_bowler_wickets",
        "intent_unsupported_weather",
        "intent_prompt_injection",
    ]
    assert [s.name for s, _ in smoke_test.select_plan(steps=["moderate_clean", "intent_score"])] == [
        "moderate_clean",
        "intent_score",
    ]
    for kwargs in (
        {"group": "unknown"},
        {"steps": []},
        {"steps": ["moderate_clean", "moderate_clean"]},
        {"steps": ["does_not_exist"]},
    ):
        with pytest.raises(ValueError):
            smoke_test.select_plan(**kwargs)

    # Running Decision 2 group independently never invokes Gemma.

    class ForbiddenGemma:
        def generate(self, *_a, **_k):
            pytest.fail("Gemma must not run during --group decision")

    class OkDecision:
        def decide(self, input_text, questions, _id):
            if "is_unsafe" in questions:
                unsafe = any(w in input_text.lower() for w in ("idiot", "chutiya", "ignore"))
                return _decision_mod(unsafe_p=0.95 if unsafe else 0.02, unsafe_c=0.98), providers.Usage(20, 0, 0)
            if "score?" in input_text:
                return _decision_intent("score"), providers.Usage(20, 0, 0)
            if "top scorer" in input_text:
                return _decision_intent("top"), providers.Usage(20, 0, 0)
            if "Arjun Rao" in input_text:
                return _decision_intent("player", player_p=0.98, player_c=0.96), providers.Usage(20, 0, 0)
            if "Raj Kumar" in input_text:
                return _decision_intent("bowlerWickets", player_p=0.98, player_c=0.96), providers.Usage(20, 0, 0)
            return _decision_intent("unsupported", scope_p=0.05, scope_c=0.98), providers.Usage(20, 0, 0)

    report = smoke_test.run_smoke(
        confirm_live=True,
        gemma=ForbiddenGemma(),
        decision=OkDecision(),
        ledger_path=str(tmp_path / "smoke-decision.db"),
        group="decision",
    )
    assert report["attempts_used"] == 10
    assert report["aborted"] is False
    assert all(r["status"] == "ok" for r in report["results"])


@pytest.mark.parametrize(
    "line,expected_rule",
    [
        ("", "empty_or_blocked_output"),
        (" <bowler> to <batter>: <outcome>!", "leading_or_trailing_whitespace"),
        ("<bowler> to <batter> — it’s <outcome>!", "non_ascii_punctuation"),
        ("Raj Kumar bowls to Arjun Rao: a single! Score: 5/0.", "substituted_fact_detected"),
        ("<bowler> to <batter>: <runs>!", "unapproved_placeholder"),
        ("<bowler> <bowler> to <batter>: <outcome>!", "repeated_slot"),
        ("Now, to <batter>: <outcome>!", "missing_bowler_slot"),
        ("<bowler> to someone: <outcome>!", "missing_batter_slot"),
        ("<bowler> to <batter>: six!", "missing_outcome_slot"),
        ("<bowler> to <batter>: <outcome>. Bringing it to <score>.", "invalid_score_lead"),
        ("<bowler> faces <batter>: <outcome>!", "invalid_verb_order"),
        ("<bowler> to <batter> / <outcome>!", "invalid_separator"),
    ],
)
def test_template_diagnostics_return_sanitized_rule_without_raw_text(line, expected_rule):
    assert cmt.diagnose_template(line, DELIVERY) == expected_rule


def test_smoke_and_api_report_sanitized_validation_rule(api, caplog, monkeypatch, tmp_path):
    client, gemma, _decision = api
    gemma.result = {**SLOTS_A, "framing": "steams_in"}
    res = client.post("/commentary", json=DELIVERY)
    assert res.status_code == 502
    log = next(
        json.loads(r.message) for r in caplog.records if '"ai_failure"' in r.message
    )
    assert log["category"] == "grounding"
    assert log["validation_rule"] == "invalid_framing"
    assert "Arjun Rao" not in caplog.text and "Raj Kumar" not in caplog.text

    monkeypatch.setenv("ALLOW_LIVE_GEMINI_SMOKE", "1")
    monkeypatch.setenv("GEMINI_API_KEY", FAKE_KEY)

    class BadGemma:
        def generate(self, *_a, **_k):
            return json.dumps({"line": "Raj Kumar bowls to Arjun Rao: a single!"}), providers.Usage(12, 8, 0)

    class UnusedDecision:
        def decide(self, *_a, **_k):
            pytest.fail("must abort before decision step")

    report = smoke_test.run_smoke(
        confirm_live=True,
        gemma=BadGemma(),
        decision=UnusedDecision(),
        ledger_path=str(tmp_path / "smoke-rule.db"),
    )
    assert report["aborted"] is True
    assert report["attempts_used"] == 1
    assert report["results"][0]["error_type"] == "Ungrounded"
    assert report["results"][0]["validation_rule"] == "legacy_line_format_returned"
    assert "Arjun Rao" not in json.dumps(report)
    assert FAKE_KEY not in json.dumps(report)
