"""Anonymize / deanonymize core built on Presidio + spaCy."""

from __future__ import annotations

from collections.abc import Sequence
from typing import TYPE_CHECKING

from prompt_anonymizer import labeling
from prompt_anonymizer.exceptions import ModelNotDownloadedError, UnsupportedLanguageError
from prompt_anonymizer.labeling import AnonymizeResult, EntitySpan
from prompt_anonymizer.languages import DEFAULT_LANGUAGES, LANGUAGES
from prompt_anonymizer.normalize import DetectView, normalize_for_detect

if TYPE_CHECKING:
    from presidio_analyzer import AnalyzerEngine, BatchAnalyzerEngine, RecognizerResult

DEFAULT_ENTITIES = [
    "PERSON",
    "EMAIL_ADDRESS",
    "LOCATION",
    "PHONE_NUMBER",
    "JP_POSTAL_CODE",
    "JP_MY_NUMBER",
    "CREDIT_CARD",
]

# Opt-in entity types — pass via ``entities=`` on :class:`PromptAnonymizer`.
OPTIONAL_ENTITIES = ["US_SSN", "IBAN_CODE"]

_MODEL_SIZES = ("sm", "lg")

_NER_BACKENDS = ("spacy", "hf")

# Same model family as the TypeScript core (web/packages/core/src/ner.ts),
# which runs ONNX exports of these models via transformers.js. Using the
# original checkpoints here keeps NER behaviour aligned across both cores.
# Exception: vi uses the native VLSP-trained ELECTRA model (no ONNX export
# exists), while the TS core falls back to the multilingual HRL model.
DEFAULT_HF_NER_MODELS = {code: config.hf_ner_model for code, config in LANGUAGES.items()}

# Mirror of the TS core's TAG_MAP (web/packages/core/src/ner.ts). Tags not
# listed here (ORG, PRD, ...) are filtered out by the engine-level entity
# filter in ``AnalyzerEngine.analyze``.
_HF_LABEL_MAPPING = {
    "PER": "PERSON",
    "PERSON": "PERSON",
    "LOC": "LOCATION",
    "LOCATION": "LOCATION",
    "GPE": "LOCATION",
}

# spaCy's Korean pipelines are trained on KLUE and emit its tag names, which
# Presidio's default label mapping does not know and therefore drops: without
# these entries every ko PERSON / LOCATION span is silently discarded.
_EXTRA_SPACY_LABEL_MAPPING = {
    "PS": "PERSON",
    "LC": "LOCATION",
    "OG": "ORGANIZATION",
    "DT": "DATE_TIME",
    "TI": "DATE_TIME",
}


class PromptAnonymizer:
    """Anonymize PII with consistent, reversible labels.

    Example:
        >>> pa = PromptAnonymizer(languages=["ja"])
        >>> result = pa.anonymize("山田太郎の電話は090-1234-5678", language="ja")
        >>> result.text
        '<人名_1>の電話は<電話番号_1>'
        >>> pa.deanonymize(result.text, result.mapping)
        '山田太郎の電話は090-1234-5678'

    Args:
        languages: Languages to load spaCy pipelines for.
        model_size: ``"sm"`` (fast, default) or ``"lg"`` (more accurate).
        entities: Entity types to detect. Defaults to :data:`DEFAULT_ENTITIES`.
        deny_list: Strings to always mask (labelled ``CUSTOM``).
        allow_list: Strings to never mask even when detected.
        score_threshold: Minimum recognizer confidence to accept a span.
        ner_backend: ``"spacy"`` (default) uses the spaCy model's NER for
            PERSON / LOCATION. ``"hf"`` additionally runs a transformer NER
            model (requires the ``hf`` extra: ``pip install
            "prompt-anonymizer[hf]"``) for markedly better ja PERSON recall.
            Defaults mirror the TypeScript core's models
            (:data:`DEFAULT_HF_NER_MODELS`).
        hf_models: Override the per-language transformer models used when
            ``ner_backend="hf"``.
        split_person_names: Label name parts of multi-token PERSON spans
            individually (``<Name_1_First_Name>`` / ``<人名_1_姓>`` ...),
            sharing one person index per full name. Off by default; the
            split is whitespace-based, so unspaced names (e.g. ``山田太郎``)
            keep a plain person label.
    """

    def __init__(
        self,
        languages: Sequence[str] = DEFAULT_LANGUAGES,
        model_size: str = "sm",
        entities: Sequence[str] | None = None,
        deny_list: Sequence[str] | None = None,
        allow_list: Sequence[str] | None = None,
        score_threshold: float = 0.4,
        ner_backend: str = "spacy",
        hf_models: dict[str, str] | None = None,
        split_person_names: bool = False,
    ) -> None:
        if model_size not in _MODEL_SIZES:
            raise ValueError(f"model_size must be one of {sorted(_MODEL_SIZES)}")
        if ner_backend not in _NER_BACKENDS:
            raise ValueError(f"ner_backend must be one of {sorted(_NER_BACKENDS)}")
        self.languages = list(languages)
        self.model_size = model_size
        self.entities = list(entities) if entities is not None else list(DEFAULT_ENTITIES)
        self.deny_list = list(deny_list) if deny_list else []
        self.allow_list = list(allow_list) if allow_list else []
        self.score_threshold = score_threshold
        self.ner_backend = ner_backend
        self.split_person_names = split_person_names
        self.hf_models = {**DEFAULT_HF_NER_MODELS, **(hf_models or {})}
        self._labels: dict[str, dict[str, str]] = {}
        self._analyzer: AnalyzerEngine | None = None
        self._batch_analyzer: BatchAnalyzerEngine | None = None

    # -- engine ---------------------------------------------------------

    def _model_name(self, language: str) -> str:
        config = LANGUAGES.get(language)
        if config is None:
            return f"{language}_core_news_sm"
        return config.spacy_lg if self.model_size == "lg" else config.spacy_sm

    def _ensure_models(self) -> None:
        import spacy.util

        for language in self.languages:
            model = self._model_name(language)
            if not spacy.util.is_package(model):
                raise ModelNotDownloadedError(model)

    def _build_analyzer(self) -> AnalyzerEngine:
        from presidio_analyzer import AnalyzerEngine
        from presidio_analyzer.nlp_engine import NerModelConfiguration, NlpEngineProvider

        from prompt_anonymizer.recognizers import (
            JaPostalCodeRecognizer,
            MyNumberRecognizer,
            UsPhoneRegexRecognizer,
            build_credit_card_recognizers,
            build_ja_phone_recognizers,
            build_phone_recognizers,
            build_us_ssn_recognizers,
        )

        self._ensure_models()
        provider = NlpEngineProvider(
            nlp_configuration={
                "nlp_engine_name": "spacy",
                "models": [
                    {"lang_code": lang, "model_name": self._model_name(lang)}
                    for lang in self.languages
                ],
                "ner_model_configuration": {
                    "model_to_presidio_entity_mapping": {
                        **(NerModelConfiguration().model_to_presidio_entity_mapping or {}),
                        **_EXTRA_SPACY_LABEL_MAPPING,
                    },
                },
            }
        )
        from presidio_analyzer.context_aware_enhancers import LemmaContextAwareEnhancer

        analyzer = AnalyzerEngine(
            nlp_engine=provider.create_engine(),
            supported_languages=self.languages,
            # Presidio's default "substring" mode can false-boost when a
            # context word appears inside an unrelated token (e.g. "TEL"
            # in "hotel"). Golden-set metrics are identical in both modes
            # for ja and en, so prefer the strict one.
            context_aware_enhancer=LemmaContextAwareEnhancer(context_matching_mode="whole_word"),
        )

        if "ja" in self.languages:
            for recognizer in build_ja_phone_recognizers():
                analyzer.registry.add_recognizer(recognizer)
            analyzer.registry.add_recognizer(JaPostalCodeRecognizer())
            analyzer.registry.add_recognizer(MyNumberRecognizer())

        for language in self.languages:
            # Language-scoped phone recognizers come from the registry
            # (prompt_anonymizer.languages); languages without a phone spec
            # rely on the cross-language ja/us recognizers below.
            for recognizer in build_phone_recognizers(language):
                analyzer.registry.add_recognizer(recognizer)
            if language != "ja":
                analyzer.registry.add_recognizer(
                    JaPostalCodeRecognizer(supported_language=language)
                )
                analyzer.registry.add_recognizer(MyNumberRecognizer(supported_language=language))
            # libphonenumber (PhoneRecognizer) rejects well-formed numbers
            # with unassigned area codes; keep a regex fallback in parity
            # with the TS core.
            analyzer.registry.add_recognizer(UsPhoneRegexRecognizer(supported_language=language))

        # Presidio's built-in CreditCardRecognizer is registered for ``en``
        # only and its \b anchors never match next to CJK text. Replace it
        # with a CJK-safe variant covering every configured language,
        # mirroring the TS core.
        analyzer.registry.remove_recognizer("CreditCardRecognizer")
        for recognizer in build_credit_card_recognizers(self.languages):
            analyzer.registry.add_recognizer(recognizer)

        # Presidio's built-in UsSsnRecognizer is registered for ``en`` only
        # and its \b anchors never match next to CJK text. Replace it with a
        # CJK-safe variant covering every configured language.
        # IBAN_CODE is available opt-in via Presidio's built-in IbanRecognizer
        # (already registered for all languages, mod-97 validated).
        analyzer.registry.remove_recognizer("UsSsnRecognizer")
        for recognizer in build_us_ssn_recognizers(self.languages):
            analyzer.registry.add_recognizer(recognizer)

        if self.ner_backend == "hf":
            self._add_hf_ner(analyzer)
        return analyzer

    def _add_hf_ner(self, analyzer: AnalyzerEngine) -> None:
        """Add a transformer NER recognizer on top of spaCy's.

        Union (rather than replacement) measured best on the golden set:
        the transformer is far stronger on ja PERSON (0.72 -> 1.00 recall,
        sm model) while spaCy still catches long-form JP addresses the
        transformer misses. For an anonymizer, over-masking beats leaking.
        The models are the same family the TypeScript core runs via
        transformers.js, keeping cross-core NER behaviour aligned.
        """
        try:
            from presidio_analyzer.predefined_recognizers import HuggingFaceNerRecognizer
        except ImportError as exc:  # pragma: no cover - depends on extras
            raise ImportError(
                'ner_backend="hf" requires the hf extra: pip install "prompt-anonymizer[hf]"'
            ) from exc

        for language in self.languages:
            analyzer.registry.add_recognizer(
                HuggingFaceNerRecognizer(
                    model_name=self.hf_models.get(language, DEFAULT_HF_NER_MODELS["en"]),
                    supported_language=language,
                    label_mapping=_HF_LABEL_MAPPING,
                )
            )

    @property
    def analyzer(self) -> AnalyzerEngine:
        if self._analyzer is None:
            self._analyzer = self._build_analyzer()
        return self._analyzer

    @property
    def batch_analyzer(self) -> BatchAnalyzerEngine:
        if self._batch_analyzer is None:
            from presidio_analyzer import BatchAnalyzerEngine

            self._batch_analyzer = BatchAnalyzerEngine(analyzer_engine=self.analyzer)
        return self._batch_analyzer

    def _labels_for(self, language: str) -> dict[str, str]:
        if language not in self._labels:
            self._labels[language] = labeling.load_labels(language)
        return self._labels[language]

    # -- public API -------------------------------------------------------

    def anonymize(self, text: str, language: str = "en") -> AnonymizeResult:
        """Detect PII in ``text`` and replace it with consistent labels.

        Returns an :class:`AnonymizeResult` whose ``mapping`` allows the
        original values to be restored with :meth:`deanonymize`. The mapping
        is never persisted by this library; storing it safely is the
        caller's responsibility.

        Detection runs on an NFC (+ language-fold) view of ``text``; spans
        are mapped back so labels and mapping values always use the original
        surface form.
        """
        if language not in self.languages:
            raise UnsupportedLanguageError(language, self.languages)

        view = normalize_for_detect(text, language)
        allow = (
            [normalize_for_detect(item, language).text for item in self.allow_list]
            if self.allow_list
            else None
        )
        results = self.analyzer.analyze(
            text=view.text,
            language=language,
            entities=list(self.entities),
            allow_list=allow,
            score_threshold=self.score_threshold,
        )
        return self._finalize(text, view, results, language)

    def anonymize_batch(
        self,
        texts: Sequence[str],
        language: str = "en",
        batch_size: int = 8,
        n_process: int = 1,
    ) -> list[AnonymizeResult]:
        """Anonymize many texts at once.

        Runs the NLP pipeline through Presidio's :class:`BatchAnalyzerEngine`
        (spaCy ``nlp.pipe`` under the hood), which is considerably faster
        than calling :meth:`anonymize` in a loop. Each text is labelled
        independently: label numbering and mappings do NOT carry over
        between texts.
        """
        if language not in self.languages:
            raise UnsupportedLanguageError(language, self.languages)

        views = [normalize_for_detect(text, language) for text in texts]
        allow = (
            [normalize_for_detect(item, language).text for item in self.allow_list]
            if self.allow_list
            else None
        )
        results_per_text = self.batch_analyzer.analyze_iterator(
            texts=[view.text for view in views],
            language=language,
            batch_size=batch_size,
            n_process=n_process,
            entities=list(self.entities),
            allow_list=allow,
            score_threshold=self.score_threshold,
        )
        return [
            self._finalize(text, view, results, language)
            for text, view, results in zip(texts, views, results_per_text, strict=True)
        ]

    def _finalize(
        self,
        text: str,
        view: DetectView,
        results: Sequence[RecognizerResult],
        language: str,
    ) -> AnonymizeResult:
        # Some recognizers (e.g. Presidio's HuggingFaceNerRecognizer) pass
        # through entity types outside the requested list as "discovery"
        # results; keep the output limited to what was asked for.
        requested = set(self.entities)
        spans = view.map_spans(
            [
                EntitySpan(start=r.start, end=r.end, entity_type=r.entity_type, score=r.score)
                for r in results
                if r.entity_type in requested
            ]
        )
        # Deny-list match on the same detect view so halfwidth/fullwidth
        # (and NFC) variants of a denied term still hit; map back after.
        if self.deny_list:
            needles = [normalize_for_detect(item, language).text for item in self.deny_list]
            spans.extend(view.map_spans(labeling.deny_list_spans(view.text, needles)))
        # NER models can miss a repeat of a name they detected elsewhere in
        # the same text; an exact repeat of a detected value is the same PII.
        spans.extend(labeling.propagate_entity_values(text, spans))
        # Re-check allow_list against the original surface (parity with TS).
        if self.allow_list:
            allowed = set(self.allow_list)
            spans = [s for s in spans if text[s.start : s.end] not in allowed]
        labels = self._labels_for(language)
        config = LANGUAGES.get(language)
        anonymized, mapping = labeling.apply_labels(
            text,
            spans,
            labels,
            split_person_names=self.split_person_names,
            family_name_first=config.family_name_first if config else False,
        )
        return AnonymizeResult(
            text=anonymized, mapping=mapping, entities=labeling.merge_spans(spans, text)
        )

    @staticmethod
    def deanonymize(text: str, mapping: dict[str, str]) -> str:
        """Restore original values using the mapping from :meth:`anonymize`."""
        return labeling.deanonymize(text, mapping)
