"""Golden-set accuracy regression (marker: slow; weekly CI only)."""

import pytest

from prompt_anonymizer.languages import SUPPORTED_LANGUAGES

pytestmark = [pytest.mark.slow, pytest.mark.integration]

# Regression floors, intentionally below current measured values so that
# only real regressions fail the suite. Update after significant model or
# recognizer changes (see docs/EVAL.md for current numbers).
#
# Structured-PII floors (phone / email / card) apply to every language: the
# golden generator only emits notations the regex recognizers are built for.
# PERSON / LOCATION floors sit ~0.1 below the measured spaCy sm recall on
# this test's 60 cases. Some are low because the default models are weak there
# (docs/EVAL.md); they still catch a language silently dropping to zero.
_STRUCTURED_FLOORS = {
    "PHONE_NUMBER": 0.9,
    "EMAIL_ADDRESS": 0.9,
    "CREDIT_CARD": 0.9,
}

MIN_RECALL = {
    (language, entity): floor
    for language in SUPPORTED_LANGUAGES
    for entity, floor in _STRUCTURED_FLOORS.items()
}
MIN_RECALL.update(
    {
        ("ja", "JP_POSTAL_CODE"): 0.9,
        ("ja", "JP_MY_NUMBER"): 0.9,
    }
)
_NER_FLOORS = {
    # language: (PERSON, LOCATION)
    "ja": (0.65, 0.65),
    "en": (0.8, 0.85),
    "es": (0.5, 0.6),
    "vi": (0.8, 0.1),
    "zh": (0.45, 0.1),
    "ko": (0.35, 0.05),
    "fr": (0.8, 0.45),
    "de": (0.85, 0.9),
    "pt": (0.7, 0.85),
    "it": (0.85, 0.9),
}
for _language, (_person, _location) in _NER_FLOORS.items():
    MIN_RECALL[(_language, "PERSON")] = _person
    MIN_RECALL[(_language, "LOCATION")] = _location


def test_every_language_has_ner_floors() -> None:
    assert set(_NER_FLOORS) == set(SUPPORTED_LANGUAGES)


@pytest.mark.parametrize("language", SUPPORTED_LANGUAGES)
def test_recall_floor(language: str) -> None:
    from prompt_anonymizer import PromptAnonymizer
    from prompt_anonymizer.evals.generate import generate_cases
    from prompt_anonymizer.evals.metrics import evaluate_cases

    cases = generate_cases(language, count=60)
    pa = PromptAnonymizer(languages=[language], model_size="sm")
    predictions = [
        r.entities
        for r in pa.anonymize_batch([c.text for c in cases], language=language, batch_size=16)
    ]
    report = evaluate_cases(cases, predictions)

    for (lang, entity), floor in MIN_RECALL.items():
        if lang != language or entity not in report.per_entity:
            continue
        recall = report.per_entity[entity].recall
        assert recall >= floor, f"{lang}/{entity} recall {recall:.2f} < floor {floor}"
