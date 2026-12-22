"""Private, evidence-grounded experience plans and paired replay decisions."""

import asyncio
import hashlib
import os
from typing import Annotated, Literal, get_args

from pydantic import BaseModel, Field, StrictBool, StringConstraints, TypeAdapter, model_validator

from .. import memory
from .model_headers import model_headers
from .models import BundledRecipeContent, Contract, ModelOutputError, RecipeContent
from .portability import recipe_rule_text

Text = Annotated[str, StringConstraints(strip_whitespace=True, min_length=1, max_length=400)]
Identifier = Annotated[str, StringConstraints(strip_whitespace=True, min_length=1, max_length=256)]
Kind = Literal["failure_pattern", "success_pattern"]


Constraint = Literal["scripts_disabled", "package_read_only", "strict_json"]


class Attribution(BaseModel):
    rule_id: Identifier
    verdict: Literal["helpful", "harmful", "suspected_harmful", "neutral", "inconclusive"]
    when: Text | None = None
    do_not_apply_when: Text | None = None
    instruction: Text | None = None
    score: float | None = Field(default=None, strict=True, ge=0, le=1)
    comparison_score: float | None = Field(default=None, strict=True, ge=0, le=1)


Outcome = Literal["observed", "accepted", "rejected", "helpful", "harmful", "suspected_harmful"]


class Impact(BaseModel):
    revision: int = Field(strict=True, gt=0)
    published: StrictBool | None = None
    outcome: Outcome
    attribution: list[Attribution] = Field(min_length=1, max_length=4)


class PatternState(BaseModel):
    outcome: Outcome | None = None
    published: StrictBool | None = None
    history: list[Impact] | None = Field(default=None, max_length=8)
    kind: Kind
    root_cause: str
    status: Literal["persistent", "open", "addressed", "superseded"]
    revision: int = Field(strict=True, gt=0)
    recurrence_count: int = Field(strict=True, ge=0)
    side_effect_notes: list[str]
    attribution: list[Attribution] | None = Field(default=None, max_length=4)
    environment_constraints: list[Constraint] | None = Field(default=None, max_length=3)

    @model_validator(mode="after")
    def validate_history(self):
        previous = self.revision
        for event in self.history or ():
            if event.revision >= previous:
                raise ValueError("History must precede the current revision in descending order")
            previous = event.revision
        return self


class ContextEpisode(BaseModel):
    uuid: Identifier
    text: str


class ContextEntity(BaseModel):
    uuid: Identifier
    name: str


class ExperienceContext(BaseModel):
    episodes: list[ContextEpisode]
    entities: list[ContextEntity]
    related_experience_ids: list[Identifier]


class RecalledExperience(BaseModel):
    experience_id: Identifier
    situation: str
    action: str
    result: str | None = None
    pattern: PatternState | None = None
    context: ExperienceContext | None = None


class Pattern(Contract):
    id: Identifier
    kind: Kind
    situation: Text
    root_cause: Text
    action: Text
    evidence_locators: list[Identifier] = Field(min_length=1)


class Rule(Contract):
    id: Identifier
    when: Text
    do_not_apply_when: Text
    instruction: Text
    source_pattern_ids: list[Identifier] = Field(min_length=1)

    @model_validator(mode="after")
    def normalize_scope(self):
        self.when = " ".join(self.when.split())
        self.do_not_apply_when = " ".join(self.do_not_apply_when.split())
        self.instruction = " ".join(self.instruction.split())
        if self.when.casefold() == self.do_not_apply_when.casefold():
            raise ValueError("Rule activation and exclusion must differ")
        return self


class RegressionDiagnosis(Contract):
    drop_rule_ids: list[Identifier] = Field(max_length=4)
    reason: Text


class LearningRecipe(RecipeContent):
    patterns: list[Pattern] = Field(max_length=6)
    rules: list[Rule] = Field(max_length=4)
    no_action: StrictBool


class LearningBundle(LearningRecipe, BundledRecipeContent):
    pass


class MemoryExperiences:
    def __init__(self, execution):
        from .cloud import _region_gateway

        config = execution.get("recovery_config") or execution["runtime_config"]
        name = config["model"]["api_key_env"]
        headers = model_headers(name) if os.getenv(name) else {}
        scheme, _, token = headers.get("authorization", "").partition(" ")
        key = token if scheme.lower() == "bearer" and token else os.getenv("COSENS_API_KEY")
        if not key:
            raise memory.MemoryError("Experience learning requires RSIClient api_key or COSENS_API_KEY")
        gateway = _region_gateway(execution.get("memory_region") or "US")
        self.options = dict(base_url=gateway + "/api/memory", api_key=key)

    def search(self, query, *, limit):
        result = asyncio.run(memory.memory_experience_search(
            query=query, limit=limit, **self.options
        ))
        return result["items"]

    def batch(self, items, *, validate_only):
        return asyncio.run(memory.memory_experience_batch(
            items=items, validate_only=validate_only, **self.options,
        ))


def write_batch(store, items, *, validate_only=False):
    response = store.batch(items, validate_only=validate_only)
    receipts = response.get("items") if isinstance(response, dict) else None
    if not isinstance(receipts, list) or len(receipts) != len(items):
        raise memory.MemoryError("Unexpected Memory batch size")
    for event, receipt in zip(items, receipts, strict=True):
        if (not isinstance(receipt, dict) or receipt.get("experience_id") != event["experience_id"]
                or type(receipt.get("revision")) is not int
                or receipt["revision"] != event["pattern"]["expected_revision"] + 1):
            raise memory.MemoryError("Unexpected Memory batch receipt")


def incumbent(execution):
    return execution.get("publication_base_version_id", execution.get("base_recipe_version_id"))


def recall(store, criteria):
    query = "\n".join(c["description"] for c in criteria)[:4000]
    items = TypeAdapter(list[RecalledExperience | None]).validate_python(store.search(query, limit=8))
    priority = {"persistent": 0, "open": 1, "addressed": 3}
    active = [item for item in items if item and (not item.pattern or item.pattern.status != "superseded")]

    def order(item):
        if not item.pattern:
            return 2, 0
        return priority[item.pattern.status], -item.pattern.recurrence_count

    return [item.model_dump(exclude_none=True) for item in sorted(active, key=order)[:8]]


def environment_constraints(*, scripts, package, files):
    codes = []
    if not scripts:
        codes.append("scripts_disabled")
    if package:
        codes.append("package_read_only")
    if any(f.get("verify_json_as") for f in files):
        codes.append("strict_json")
    return codes


def render_rule(rule):
    return (f"- When {rule['when']}: {rule['instruction']} "
            f"(Do not apply when: {rule['do_not_apply_when']})")


def render_subset(content, instructions, rules, constraints):
    parts = [instructions, "\n".join(map(render_rule, rules))]
    if "strict_json" in constraints:
        parts.append(
            JSON_DELIVERY + " Final delivery check: the entire JSON file or direct JSON reply must parse "
            "as one JSON value as written. Start immediately with the value and stop at its end. "
            "Never wrap it in a code block or add a label, explanation or trailing text."
        )
    # A removed rule must disappear from both the body and the package front matter.
    description = "; ".join(rule["when"][:90] for rule in rules)[:240]
    return {
        **content,
        "description": description or "Follow the current task and host requirements.",
        "instructions": "\n\n".join(filter(None, parts)),
    }


def trial_indices(plan, existing, base):
    """Spend at most two extra replays on changes that can affect the decision."""
    if base and base["status"] == "passed" and base["score"] == 1:
        return []  # A tie cannot replace the incumbent.
    lines = set(existing.splitlines())
    failures = {p["id"] for p in plan["patterns"] if p["kind"] == "failure_pattern"}
    ranked = []
    for index, rule in enumerate(plan["rules"]):
        if render_rule(rule) in lines:
            continue
        sources = rule["source_pattern_ids"]
        ranked.append((len(sources) != 1, failures.isdisjoint(sources), index))
    return [index for _, _, index in sorted(ranked)[:2]]


JSON_DELIVERY = (
    "For JSON deliverables, write only the raw JSON value. "
    "Use the exact JSON field set and types specified by the task. No Markdown or additional fields. "
    "If supporting analysis is required, write it to a separate file, even if other steps suggest adding fields. "
    "Keep input-dependent keys dynamic."
)


def learning_locators(files):
    return {f["locator"] for f in files if f["role"] != "recipe"}


def compile_plan(content, recalled, files, literals, *, constraints=()):
    patterns = content.pop("patterns")
    rules = content.pop("rules")
    no_action = content.pop("no_action")
    if no_action == bool(rules):
        raise ModelOutputError("Supply rules for a change and zero rules for no_action")
    sources = {p["id"] for p in patterns}
    if len(sources) != len(patterns) or len({r["id"] for r in rules}) != len(rules):
        raise ModelOutputError("Duplicate pattern or rule identifier")
    ordinary = {item["experience_id"]: item for item in recalled if "pattern" not in item}
    locators = learning_locators(files)
    for pattern in patterns:
        original = ordinary.get(pattern["id"])
        if original and any(original[k] != pattern[k] for k in ("situation", "action")):
            raise ModelOutputError("Learning cannot rewrite an ordinary experience")
        if not set(pattern["evidence_locators"]) <= locators:
            raise ModelOutputError("Pattern refers to unauthorized learning evidence")
        if literals.found_in(pattern[k] for k in ("situation", "root_cause", "action")):
            raise ModelOutputError("Pattern contains learning-only literals")
    for rule in rules:
        if not set(rule["source_pattern_ids"]) <= sources:
            raise ModelOutputError("Rule must cite a currently evidenced pattern")
    # A fresh local label is not a new identity when the full pattern is unchanged.
    # Bind only against the authenticated recall and keep rule links in sync.
    known = {row["experience_id"] for row in recalled}
    aliases = {}
    for pattern in patterns:
        if pattern["id"] in known:
            continue
        matches = [
            row["experience_id"] for row in recalled
            if row.get("pattern") and row["pattern"]["kind"] == pattern["kind"]
            and row["pattern"]["root_cause"] == pattern["root_cause"]
            and row["situation"] == pattern["situation"] and row["action"] == pattern["action"]
        ]
        if len(matches) > 1:
            raise ModelOutputError("Multiple identical experiences require an explicit experience ID")
        if matches:
            aliases[pattern["id"]] = matches[0]
            pattern["id"] = matches[0]
    if len({p["id"] for p in patterns}) != len(patterns):
        raise ModelOutputError("Two patterns resolve to the same experience")
    for rule in rules:
        rule["source_pattern_ids"] = [aliases.get(key, key) for key in rule["source_pattern_ids"]]
    # Keep only host-owned statements outside rule units. Free prose can repeat
    # a rule in a different form and make its removal impossible to measure.
    common = "Apply only rules whose conditions hold. Respect each exclusion, the current task and observed tool results."
    # Retain version references for the later write, without copying Memory into the queue.
    revisions = {item["experience_id"]: item.get("pattern", {}).get("revision", 0) for item in recalled}
    verified = [item["experience_id"] for item in recalled if item.get("pattern", {}).get("status") == "addressed"]
    plan = dict(patterns=patterns, rules=rules, revisions=revisions, verified=verified,
                instructions=common, no_action=no_action, environment_constraints=list(constraints))
    proposed = render_subset(content, common, rules, constraints)
    private = set(get_args(Constraint)) | locators | {item["experience_id"] for item in recalled}
    private.update(note for item in recalled if "pattern" in item for note in item["pattern"]["side_effect_notes"] if note)
    for item in recalled:
        if context := item.get("context"):
            private.update(context["related_experience_ids"])
            for record in (*context["episodes"], *context["entities"]):
                private.update(value for value in record.values() if value)
    if any(token in text for doc in (content, proposed) for text in recipe_rule_text(doc) for token in private):
        raise ModelOutputError("Recipe contains private evidence or experience identifiers")
    content.update(proposed)
    return plan


def wins(candidate, base):
    if candidate["status"] != "passed" or candidate["score"] is None:
        return False
    if base is None:
        return True
    if base["status"] == "unverifiable" or base["score"] is None:
        return False
    scores = {s["criterion_id"]: s["score"] for s in candidate["scores"]}
    for previous in base["scores"]:
        score = scores.get(previous["criterion_id"])
        if previous["score"] is not None and (score is None or score < previous["score"]):
            return False
    checks = candidate.get("checks", [])
    for index, previous in enumerate(base.get("checks", [])):
        if previous["passed"] and (index >= len(checks) or not checks[index]["passed"]):
            return False
    return base["status"] == "failed" or candidate["score"] > base["score"]


def regressed(full, base):
    if not base:
        return False
    scores = {s["criterion_id"]: s["score"] for s in full["scores"]}
    return (
        (base["status"] == "passed" and full["status"] == "failed")
        or any(prev["passed"] and not curr["passed"] for prev, curr in zip(base["checks"], full["checks"]))
        or any(p["score"] is not None and (scores.get(p["criterion_id"]) is None
               or scores[p["criterion_id"]] < p["score"]) for p in base["scores"])
    )


def candidate_subsets(plan, existing, full, base, blamed):
    """Return distinct omitted index tuples. Budget includes the full proposal."""
    rules = plan["rules"]
    singles = trial_indices(plan, existing, base)
    if not singles:
        return []
    regression = regressed(full, base)
    # Without an incumbent the first passed proposal still needs independent evidence.
    if not regression and full["status"] != "failed":
        return [(i,) for i in singles]
    failures = {p["id"] for p in plan["patterns"] if p["kind"] == "failure_pattern"}
    core_drop = tuple(i for i, r in enumerate(rules) if failures.isdisjoint(r["source_pattern_ids"]))
    blame_drop = tuple(i for i, r in enumerate(rules) if r["id"] in blamed)
    groups = [drop for drop in (blame_drop, core_drop) if 0 < len(drop) < len(rules)]
    if regression:
        # Once a new interaction regresses, even an unchanged rule may be involved.
        groups.extend((i,) for i in range(len(rules)))
    else:
        groups.extend((i,) for i in singles)
        if base and len(rules) > 1:
            mid = len(rules) // 2
            groups.extend((tuple(range(mid)), tuple(range(mid, len(rules)))))
    return list(dict.fromkeys(groups))[:4 if base else 2]


def objective_gain(candidate, comparison):
    """Only a matched, previously failing check can decide a promotion without a second pair."""
    checks = candidate.get("checks", [])
    other = comparison.get("checks", [])
    return (len(checks) == len(other)
            and all((a["kind"], a["path"]) == (b["kind"], b["path"]) for a, b in zip(checks, other))
            and any(a["passed"] and not b["passed"] for a, b in zip(checks, other)))


def _digest(text):
    return hashlib.sha256(text.encode()).hexdigest()


def contribution(full, trial, *, confirmed=False):
    """Require comparable observations. A score gain cannot hide a lost criterion."""
    if trial is None or any(t["status"] == "unverifiable" or t["score"] is None for t in (full, trial)):
        return "inconclusive"

    def measurements(test):
        return {s["criterion_id"]: s["score"] for s in test["scores"]}

    a, b = measurements(full), measurements(trial)
    checks = [check["passed"] for check in full["checks"]]
    compared = [check["passed"] for check in trial["checks"]]
    if (len(checks) != len(compared) or a.keys() != b.keys()
            or any((a[k] is None) != (b[k] is None) for k in a)):
        return "inconclusive"
    if wins(full, trial):
        return "helpful"
    if wins(trial, full):
        return "harmful" if confirmed or objective_gain(trial, full) else "suspected_harmful"
    if a == b and checks == compared and full["score"] == trial["score"] and full["status"] == trial["status"]:
        return "neutral"
    return "inconclusive"


def events(state, plan, promote, full, selected, trials, episode_uuids, *, confirmed_removal=None):
    origin = f"{state['execution_id']}:{state['input_revision']}"
    source = f"{origin}:{state['round']}"
    payloads = []
    for pattern in plan["patterns"]:
        key = pattern["id"]
        previous = plan["revisions"].get(key, 0)
        experience_id = key if key in plan["revisions"] else "exp_" + _digest(f"{origin}:{key}")
        proof, direct = [], set()
        for rule in plan["rules"]:
            if key not in rule["source_pattern_ids"]:
                continue
            trial = trials.get(rule["id"])
            verdict = contribution(full, trial, confirmed=confirmed_removal == rule["id"])
            if trial and selected is not full and trial is not selected:
                # The remaining rules have not been independently tested in the reduced winner.
                verdict = "inconclusive"
            proof.append({
                "rule_id": rule["id"], "verdict": verdict, "score": full["score"],
                "when": rule["when"], "do_not_apply_when": rule["do_not_apply_when"],
                "instruction": rule["instruction"],
                "comparison_score": trial["score"] if trial else None,
                **({"comparison_version_id": trial["version_id"]} if trial else {}),
            })
            if len(rule["source_pattern_ids"]) == 1:
                direct.add(verdict)

        outcome, note = "observed", ""
        if "harmful" in direct and "helpful" not in direct:
            outcome, note = "harmful", "Removing a rule improved replay without a measured regression."
        elif promote and selected is full and "helpful" in direct and not direct & {"harmful", "suspected_harmful"}:
            outcome = "accepted"
        elif key in plan.get("verified", ()):
            # An inconclusive trial, a tie, or a new candidate losing does not invalidate prior evidence.
            continue
        elif "suspected_harmful" in direct and "helpful" not in direct:
            outcome = "suspected_harmful"
            note = "A single model comparison favored removal. Check the scope before reusing this rule."
        payloads.append({
            "experience_id": experience_id, "situation": pattern["situation"], "action": pattern["action"],
            "pattern": {
                "event_id": _digest(f"{source}:{experience_id}"),
                "expected_revision": previous, "kind": pattern["kind"],
                "root_cause": pattern["root_cause"], "source_ref": source,
                "recipe_id": state["recipe_id"], "recipe_version_id": full["version_id"],
                "published": promote and selected is full, "attribution": proof,
                **({"environment_constraints": plan["environment_constraints"]}
                   if plan.get("environment_constraints") else {}),
                **({"episode_uuids": episode_uuids} if episode_uuids else {}),
                "outcome": outcome, "note": note,
            },
        })
    return payloads
