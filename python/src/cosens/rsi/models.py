"""Local RSI contracts. No model credentials or model instances are serialized."""

from __future__ import annotations

import re
from typing import Annotated, Literal
from urllib.parse import urlsplit

from pydantic import AfterValidator, BaseModel, ConfigDict, Field, StringConstraints, model_validator

TASK_INPUT_FILENAME = "task-input.txt"
# Match the whitespace characters in the TypeScript SDK's JavaScript pattern.
_TASK_INPUT_HAS_TEXT = re.compile(
    r"[^\x09-\x0d \u00a0\u1680\u2000-\u200a\u2028\u2029\u202f\u205f\u3000\ufeff]"
)


def validate_task_input_text(value: object) -> str:
    if not isinstance(value, str) or "\0" in value or not _TASK_INPUT_HAS_TEXT.search(value):
        raise ValueError("input_text must contain non-whitespace text without NUL characters")
    return value


class RSIError(RuntimeError):
    """Base error with a stable, transport-independent code."""

    code = "rsi_error"


class NotFound(RSIError):
    code = "not_found"


class Conflict(RSIError):
    code = "conflict"


class InvalidState(RSIError):
    code = "invalid_state"


class LeaseLost(RSIError):
    code = "lease_lost"


class InputChanged(RSIError):
    code = "input_changed"


class ModelOutputError(RSIError):
    code = "invalid_model_output"
    _reasons = frozenset({
        "unreadable_json", "invalid_envelope", "output_truncated", "content_filtered",
        "duplicate_tool_call_id", "empty_response", "invalid_structured_output",
        "incomplete_response", "refusal", "tool_limit",
    })
    _finishes = frozenset({
        "stop", "length", "content_filter", "tool_calls", "function_call", "error",
        "insufficient_system_resource",
    })

    def __init__(self, *args, subreason=None, finish_reason=None):
        super().__init__(*args)
        self.subreason = subreason if isinstance(subreason, str) and subreason in self._reasons else None
        self.finish_reason = self.safe_finish(finish_reason)

    @classmethod
    def safe_finish(cls, value):
        return value if isinstance(value, str) and value in cls._finishes else None


class Contract(BaseModel):
    model_config = ConfigDict(extra="forbid")


class ModelConfig(Contract):
    model: str = Field(min_length=1)
    base_url: str | None = None
    api_key_env: str = "RSI_MODEL_API_KEY"
    credential_scope: str | None = Field(default=None, pattern=r"^[0-9a-f]{64}$")
    timeout: float = Field(default=120, gt=0, le=3600)
    # None leaves the completion budget to the endpoint; reasoning models need more than a fixed 4096.
    max_tokens: int | None = Field(default=None, gt=0)

    @model_validator(mode="after")
    def public_endpoint(self):
        if self.base_url:
            url = urlsplit(self.base_url)
            if (
                url.scheme not in {"http", "https"}
                or not url.hostname
                or url.username
                or url.password
                or url.query
                or url.fragment
            ):
                raise ValueError(
                    "base_url must be an HTTP(S) endpoint without credentials, query or fragment"
                )
        if not self.api_key_env.isidentifier():
            raise ValueError("api_key_env must name an environment variable")
        return self


class LocalConfig(Contract):
    model: ModelConfig
    max_executions: int = Field(default=2, ge=1, le=32)
    max_model_requests: int = Field(default=2, ge=1, le=32)
    lease_seconds: float = Field(default=30, ge=3, le=3600)
    max_file_bytes: int = Field(default=4 * 1024 * 1024, ge=1)
    max_bundle_bytes: int = Field(default=32 * 1024 * 1024, ge=1)
    recursion_limit: int = Field(default=40, ge=4, le=500)

    @model_validator(mode="before")
    @classmethod
    def discard_legacy_settings(cls, value):
        if isinstance(value, dict):
            return {
                key: item for key, item in value.items()
                if key not in {"test_python_image", "test_script_mode", "max_input_file_bytes"}
            }
        return value


class ReplayReference(Contract):
    verify_json_as: str | None = Field(default=None, min_length=1, max_length=512)

    @model_validator(mode="after")
    def check_target(self):
        target = self.verify_json_as
        if target is not None:
            if self.role != "artifact":
                raise ValueError("verify_json_as requires a confirmed artifact")
            if (any(part in {"", ".", ".."} for part in target.split("/"))
                    or any(c in target for c in ("\\", ":", "\0"))):
                raise ValueError("verify_json_as must be a relative output path")
        return self


class FileRef(ReplayReference):
    path: str
    role: Literal["input", "artifact", "reference", "feedback", "recipe"] = "input"
    description: str = ""


class RecipeReference(Contract):
    path: str = Field(min_length=1)
    recipe_id: Annotated[str, Field(min_length=1)] | None = None
    recipe_version_id: Annotated[str, Field(min_length=1)] | None = None

    @model_validator(mode="after")
    def version_requires_recipe(self):
        if self.recipe_version_id is not None and self.recipe_id is None:
            raise ValueError("recipe_version_id requires recipe_id")
        return self


def _distinct_episodes(ids: list[str]) -> list[str]:
    if len(set(ids)) != len(ids):
        raise ValueError("episode_uuids must contain distinct IDs")
    return ids


EpisodeUUIDs = Annotated[
    list[Annotated[str, StringConstraints(strict=True, min_length=1, max_length=256, pattern=r"^\S+$")]],
    Field(strict=True, max_length=16, json_schema_extra={"uniqueItems": True}),
    AfterValidator(_distinct_episodes),
]


class MaterialManifest(Contract):
    context_path: str | None = None
    files: list[FileRef] = Field(default_factory=list, max_length=1000)
    source_session_id: str | None = None
    source_task_id: str | None = None
    capture_boundary: str | None = None
    feedback_context: dict | None = None


class EvidenceRef(Contract):
    material_id: str = Field(
        pattern=r"^material_[0-9a-f]{32}$",
        description="The catalog's material_id, without any /file-index suffix.",
    )
    locator: str = Field(
        min_length=1,
        description="The exact file locator from the catalog: material_id/file-index.",
    )

    @model_validator(mode="after")
    def belongs_to_material(self):
        if not self.locator.startswith(self.material_id + "/"):
            raise ValueError(
                "locator must belong to material_id; copy the two separate catalog fields"
            )
        return self


class FeedbackRule(Contract):
    kind: Literal["requirement", "correction"]
    rule: str = Field(min_length=1)
    evidence_refs: list[EvidenceRef] = Field(min_length=1)


class FeedbackExtraction(Contract):
    items: list[FeedbackRule]


class Criterion(Contract):
    id: str = Field(min_length=1)
    description: str = Field(min_length=1)
    source: Literal["task", "user_feedback", "trajectory", "agent_inference"]
    evidence: list[EvidenceRef] = Field(default_factory=list)
    required: bool = True


class RubricsContent(Contract):
    criteria: list[Criterion] = Field(min_length=1)
    pass_threshold: float = Field(default=0.8, ge=0, le=1)

    @model_validator(mode="after")
    def unique_ids(self):
        if len({c.id for c in self.criteria}) != len(self.criteria):
            raise ValueError("criterion IDs must be unique")
        return self


def parse_stored_rubrics(content):
    # Ignore the obsolete tool requirement in stored Rubrics and checkpoints.
    normalized = dict(content)
    normalized.pop("requires_python", None)
    return RubricsContent.model_validate(normalized).model_dump()


class Option(Contract):
    id: str = Field(min_length=1)
    label: str = Field(min_length=1)


class Question(Contract):
    id: str = Field(min_length=1)
    revision: int = Field(default=1, ge=1)
    question: str = Field(min_length=1)
    options: list[Option] = Field(min_length=2, max_length=3)
    assumption: str = Field(min_length=1)

    @model_validator(mode="after")
    def unique_ids(self):
        if len({o.id for o in self.options}) != len(self.options):
            raise ValueError("option IDs must be unique")
        return self


class PossibleCause(Contract):
    observed_issue: str = Field(min_length=1)
    reason: str = Field(min_length=1)
    uncertainty: str = Field(min_length=1)
    evidence_refs: list[EvidenceRef] = Field(min_length=1)


class Attribution(Contract):
    possible_causes: list[PossibleCause] = Field(min_length=1)


RecipeName = Annotated[
    str,
    StringConstraints(
        strip_whitespace=True, min_length=1, max_length=120, pattern=r"^[^\r\n]+$"
    ),
]


TaskReason = Annotated[str, StringConstraints(strip_whitespace=True, min_length=1, max_length=280)]


class TaskPresentation(Contract):
    language: str = Field(pattern=r"^[A-Za-z]{2,8}(?:-[A-Za-z0-9]{1,8}){0,5}$")
    missing_task: TaskReason
    no_output: TaskReason
    interrupted: TaskReason | None = None


class Analysis(Contract):
    recipe_name: RecipeName | None = None
    sufficient_information: bool
    hypothesis: str | None = None
    questions: list[Question] = Field(default_factory=list)
    rubrics: RubricsContent
    attribution: Attribution | None = None
    task_presentation: TaskPresentation | None = None

    @model_validator(mode="after")
    def necessary_questions(self):
        if self.sufficient_information and (self.questions or self.hypothesis):
            raise ValueError(
                "sufficient information must not produce hypotheses or questions"
            )
        if not self.sufficient_information and (
            not self.questions or not self.hypothesis
        ):
            raise ValueError(
                "missing necessary information requires a hypothesis and selectable questions"
            )
        if len({q.id for q in self.questions}) != len(self.questions):
            raise ValueError("question IDs must be unique")
        return self


class NamedAnalysis(Analysis):
    recipe_name: RecipeName


RecipeText = Annotated[str, StringConstraints(strip_whitespace=True, min_length=1)]


class RecipeMetadata(Contract):
    name: RecipeText
    description: RecipeText


class RecipeContent(RecipeMetadata):
    instructions: str = Field(pattern=r"\S")


class RecipeResource(Contract):
    path: str = Field(min_length=1, max_length=4096)
    content: str

    @model_validator(mode="after")
    def safe_resource_path(self):
        parts = self.path.split("/")
        if (
            len(parts) < 2
            or parts[0] not in {"scripts", "templates", "references"}
            or any(part in {"", ".", ".."} for part in parts)
            or "\\" in self.path
            or ":" in self.path
            or any(ord(char) < 32 or ord(char) == 127 for char in self.path)
        ):
            raise ValueError(
                "Recipe resource must be a relative file under scripts/, templates/ or references/"
            )
        return self


class BundledRecipeContent(RecipeContent):
    resources: list[RecipeResource] = Field(default_factory=list, max_length=100)

    @model_validator(mode="after")
    def distinct_resources(self):
        paths = {resource.path.casefold() for resource in self.resources}
        if len(paths) != len(self.resources):
            raise ValueError("Recipe resource paths must be unique")
        for path in paths:
            parts = path.split("/")
            if any("/".join(parts[:n]) in paths for n in range(1, len(parts))):
                raise ValueError("Recipe resource paths overlap")
        return self


class ObjectiveCheck(Contract):
    kind: Literal["exists", "text_equals", "text_contains", "sha256"]
    path: str = Field(min_length=1)
    value: str | None = None

    @model_validator(mode="after")
    def valid_path_and_value(self):
        from pathlib import PurePosixPath

        path = PurePosixPath(self.path)
        if (
            path.is_absolute()
            or ".." in path.parts
            or not path.name
            or "\\" in self.path
            or ":" in self.path
        ):
            raise ValueError("check path must be a relative workspace file")
        if self.kind != "exists" and self.value is None:
            raise ValueError("this objective check requires a value")
        return self


class TestTask(Contract):
    instruction: str = Field(min_length=1)
    replay_current_case: Literal[True] | None = None
    input_locators: list[str] | None = None
    shared_reference_locators: list[str] | None = None
    # Deterministic checks on files produced in a fresh test workspace.
    checks: list[ObjectiveCheck] = Field(default_factory=list)


ClarificationMode = Literal["required", "unattended"]


def clarifications_block_publication(execution):
    return execution["policy"].get("clarification_mode") != "unattended" and any(
        f"{q['id']}:{q['revision']}" not in execution["answers"] for q in execution["questions"]
    )


class ExecutionPolicy(Contract):
    artifact_confirmed: Literal[True]
    confirmation_ref: str = Field(min_length=1)
    max_rounds: int = Field(default=2, ge=1, le=10)
    test_task: TestTask | None = None
    clarification_mode: ClarificationMode = "required"


class CriterionScore(Contract):
    criterion_id: str
    status: Literal["verified", "unverified"] = "verified"
    score: float | None = Field(ge=0, le=1)
    evidence: str = Field(min_length=1)
    unverified_reason: Literal["not_applicable", "insufficient_evidence"] | None = None

    @model_validator(mode="after")
    def score_matches_status(self):
        if self.unverified_reason is not None and (self.status != "unverified" or not self.evidence.strip()):
            raise ValueError("unverified_reason requires an unverified criterion with evidence")
        if (self.status == "unverified") != (self.score is None):
            raise ValueError(
                "unverified criteria require null scores; verified criteria require numeric scores"
            )
        return self


class Assessment(Contract):
    verifiable: bool
    scores: list[CriterionScore]
    reason: str


TERMINAL = {"completed", "failed", "cancelled"}
