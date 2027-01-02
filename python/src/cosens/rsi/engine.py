"""Shared learning core. LangGraph checkpoints use Execution IDs as thread IDs."""

from __future__ import annotations

import json
from pathlib import Path
from typing import TypedDict

from pydantic import ValidationError

from . import experience
from .chat_completions import ModelStatusError, ModelTimeout, ModelUnavailable
from .materials import (
    EVIDENCE_PAGE_CHARS,
    atomic_json,
    authorized_test_files,
    confirmed_case_files,
    current_files,
    digest,
    json_checks,
    read_snapshot,
    read_snapshot_text,
)
from .models import (
    TASK_INPUT_FILENAME,
    Analysis,
    Assessment,
    FeedbackExtraction,
    Conflict,
    InputChanged,
    ModelOutputError,
    clarifications_block_publication,
    parse_stored_rubrics,
)
from .portability import (
    LearningLiterals,
    recipe_rule_fields,
    recipe_rule_text,
    rubric_rule_text,
)
from .recipe_package import (
    describe_recipe_resources,
    read_recipe_version_resources,
    stage_recipe_package_files,
)
from .replay_context import replay_host, replay_turns, replay_user_request, valid_prior_turns
from .store import check_learning_incumbent, feedback_for_active_version, uid


_REPLAY_ERRORS = (ModelOutputError, ModelStatusError, ModelTimeout, ModelUnavailable, TimeoutError, ValidationError)


class State(TypedDict, total=False):
    execution_id: str
    input_revision: int
    round: int
    analysis: dict
    recipe_id: str
    version_id: str
    rubrics_version_id: str
    test: dict
    learning_decision: str | None
    learning_events: list[dict]


class Engine:
    package_recipes = False
    # Recipe replay runs model-written scripts with the Worker account's permissions.
    # A service engine, whose Worker shares a host, declares False.
    runs_replay_scripts = True

    def __init__(self, client, runtime, owner, fence, execution_id):
        self.client, self.store, self.runtime = client, client.store, runtime
        self.owner, self.fence, self.execution_id = owner, fence, execution_id

    @property
    def local_replay(self):
        return self.runs_replay_scripts and not self.package_recipes

    def _recipe_version_directory(self, version):
        recipe = self.store.get(version["object_id"], "recipe")
        return self.store.root / recipe["storage_path"] / version["id"]

    def _recipe_resources(self, version):
        try:
            return read_recipe_version_resources(self._recipe_version_directory(version))
        except FileNotFoundError:
            if version["provenance"].get("source") == "cloud":
                raise
            # Some old Markdown-only versions have no on-disk version directory.
            return {}

    def prepare_test_workspace(self, recipe, workspace, state):
        """Stage immutable Recipe package resources for local tests."""
        stage_recipe_package_files(workspace, self._recipe_resources(state.get("trial_base", recipe)))

    def guard(self, revision=None):
        with self.store.transaction() as conn:
            return self.store.guard(
                conn, self.execution_id, self.owner, self.fence, revision
            )

    def begin(self, state, stage, *, round_number=1):
        return self.store.progress(
            self.execution_id,
            self.owner,
            self.fence,
            state["input_revision"],
            stage=stage,
            round_number=round_number,
        )

    def files(self, execution, *, test=False):
        files = current_files([
            f
            for material_id in execution["material_ids"]
            for f in self.client.material_get(material_id)["files"]
        ])
        task = execution["policy"].get("test_task")
        if test:
            return authorized_test_files(files, task)
        if task and task.get("replay_current_case"):
            return files
        held_out = set((task or {}).get("input_locators") or [])
        return [file for file in files if file["locator"] not in held_out]

    def learning_literals(self, execution, *source_execution_ids):
        sources = {execution["id"]: execution}
        for source_id in source_execution_ids:
            if source_id and source_id not in sources:
                sources[source_id] = self.store.get(source_id, "execution")
        files = {}
        for source in sources.values():
            authorized = {f["locator"] for f in self.files(source, test=True)}
            replays_current_case = (source["policy"].get("test_task") or {}).get(
                "replay_current_case"
            )
            files.update(
                (f["locator"], f)
                for f in self.files(source)
                if replays_current_case or f["locator"] not in authorized
            )
        task = execution["policy"].get("test_task") or {}
        test_files = self.files(execution, test=True)
        allowed_paths = [f["path"] for f in test_files]
        allowed_paths.extend(check["path"] for check in task.get("checks", []))
        # A replay of the current case must write these declared outputs, so a rule may name them.
        if task.get("replay_current_case"):
            allowed_paths.extend(
                f["verify_json_as"] for f in self.files(execution) if f.get("verify_json_as")
            )
        # Only the snapshot generated from input_text is its own source path.
        requests = [
            read_snapshot_text(f) for f in test_files
            if f["path"] == f["snapshot"] and Path(f["path"]).name == TASK_INPUT_FILENAME
        ]
        return LearningLiterals(files.values(), allowed_paths, requests)

    def directory(self, state):
        directory = (
            self.client.data_dir
            / "executions"
            / self.execution_id
            / f"input-{state['input_revision']}-lease-{self.fence}"
        )
        directory.mkdir(parents=True, exist_ok=True, mode=0o700)
        return directory

    def context(self, execution):
        return {
            "answers": {
                key: {
                    field: value
                    for field, value in answer.items()
                    if field != "continuation_execution_id"
                }
                for key, answer in execution["answers"].items()
            },
            "policy": {
                k: v for k, v in execution["policy"].items() if k != "test_task"
            },
        }

    def _replay_source(self, execution, inputs):
        host = replay_host(execution["policy"]["confirmation_ref"], inputs, self.client.data_dir)
        if not host:
            return None, None
        # Appending context or restarting cannot replace the original user input.
        source = next((
            file for material_id in execution["material_ids"]
            for file in self.client.material_get(material_id)["files"] if file["role"] == "context"
        ), None)
        return host, read_snapshot_text(source) if source else None

    def analyze(self, state):
        execution = self.begin(state, "analyze")
        if execution.get("analyzed_input_revision") == state["input_revision"]:
            rubrics_version_id = execution["rubrics_version_id"]
            return {
                "analysis": {
                    **execution["analysis"],
                    "questions": execution["questions"],
                    "rubrics": parse_stored_rubrics(
                        self.store.version_by_id(rubrics_version_id, "rubrics")["content"]
                    ),
                },
                "rubrics_version_id": rubrics_version_id,
            }
        context = self.context(execution)
        with self.store.connect() as conn:
            recipe_name = self.store.execution_recipe_name(conn, execution)
        context["recipe_name"] = recipe_name
        fixed_rubrics_id = (execution.get("test_request") or {}).get(
            "rubrics_version_id"
        )
        if fixed_rubrics_id:
            context["fixed_rubrics"] = parse_stored_rubrics(
                self.store.version_by_id(fixed_rubrics_id, "rubrics")["content"]
            )
        files = self.files(execution)
        literals = self.learning_literals(execution)
        feedback = None
        extract_feedback = getattr(self.runtime, "extract_feedback", None)
        if not fixed_rubrics_id and extract_feedback is not None:
            sources = [f for f in files if f["role"] in {"context", "feedback"}]
            feedback = (
                FeedbackExtraction.model_validate(
                    extract_feedback(
                        sources, self.directory(state) / "feedback-extraction.json"
                    )
                ).model_dump()["items"]
                if sources
                else []
            )
            source_locators = {f["locator"] for f in sources}
            if any(
                ref["locator"] not in source_locators
                for item in feedback
                for ref in item["evidence_refs"]
            ) or literals.found_in(item["rule"] for item in feedback):
                raise ModelOutputError(
                    "Extracted feedback contains learning-only details or unauthorized evidence references"
                )
            context["user_feedback"] = feedback
        feedback_locators = {
            ref["locator"] for item in (feedback or []) for ref in item["evidence_refs"]
        }
        turns = []
        task = execution["policy"].get("test_task") or {}
        if task.get("replay_current_case"):
            host, snapshot = self._replay_source(execution, authorized_test_files(files, task))
            if snapshot:
                turns = replay_turns(snapshot, host)
            if len(turns) > 1:
                size = max(1, EVIDENCE_PAGE_CHARS // len(turns))
                context["replay_turns"] = [
                    {"index": turn["index"], "preview": turn["text"][:size]} for turn in turns
                ]
        for attempt in range(3):
            raw = self.runtime.analyze(context, files, self.directory(state) / "analysis.json")
            # Keep custom runtimes that implement the original Analysis contract working.
            prior = None
            if isinstance(raw, dict) and "replay_prior_turns" in raw:
                raw = raw.copy()
                prior = raw.pop("replay_prior_turns")
                if len(turns) < 2 or not valid_prior_turns(turns, prior):
                    raise ModelOutputError("Invalid replay turn selection", subreason="invalid_structured_output")
            analysis = Analysis.model_validate(raw).model_dump()
            if prior is not None:
                analysis["replay_prior_turns"] = prior
            ungrounded_feedback = feedback is not None and any(
                criterion["source"] == "user_feedback"
                and not any(
                    ref["locator"] in feedback_locators for ref in criterion["evidence"]
                )
                for criterion in analysis["rubrics"]["criteria"]
            )
            proposed_name = analysis.get("recipe_name")
            if (
                recipe_name
                or not proposed_name
                or not literals.found_in([proposed_name])
            ) and (
                fixed_rubrics_id
                or (
                    not literals.found_in(rubric_rule_text(analysis["rubrics"]))
                    and not ungrounded_feedback
                )
            ):
                break
            if attempt == 2:
                raise ModelOutputError(
                    "Recipe name or Rubric rules contain learning-only details or unsupported feedback citations"
                )
            context["portability_feedback"] = (
                "Rewrite the Rubric as reusable rules for any future input. "
                "Express the requirements without copying details or references specific to past executions. Refer to input roles instead of naming learning source files. "
                "Use an evidence reference from an extracted rule for every user_feedback criterion. If asked to propose a Recipe name, make it reusable and omit learning-only details."
            )
        locators = {file["locator"] for file in files}
        for cause in (analysis["attribution"] or {}).get("possible_causes", []):
            if any(ref["locator"] not in locators for ref in cause["evidence_refs"]):
                raise ModelOutputError(
                    "Attribution contains unauthorized evidence references"
                )
        for criterion in (
            analysis["rubrics"]["criteria"] if not fixed_rubrics_id else []
        ):
            if criterion["source"] != "agent_inference" and not criterion["evidence"]:
                raise ValueError(
                    "evidence-based rubric criterion requires source references"
                )
            for evidence in criterion["evidence"]:
                if evidence["locator"] not in locators or not evidence[
                    "locator"
                ].startswith(evidence["material_id"] + "/"):
                    raise ValueError(
                        "rubric evidence reference is outside the Material catalog"
                    )
        if fixed_rubrics_id:
            analysis["rubrics"] = context["fixed_rubrics"]
        if recipe_name:
            analysis.pop("recipe_name", None)
        if feedback is not None:
            analysis["feedback"] = feedback
        for question in analysis["questions"]:
            question["revision"] = state["input_revision"]
        rubrics_version_id = self.store.save_analysis(
            self.execution_id, self.owner, self.fence, state["input_revision"], analysis
        )
        return {"analysis": analysis, "rubrics_version_id": rubrics_version_id}

    def experience_store(self, execution):
        return experience.MemoryExperiences(execution.get("memory_region"))

    def recall_experiences(self, execution, criteria):
        return experience.recall(self.experience_store(execution), criteria)

    def generate(self, state):
        round_number = state.get("round", 0) + 1
        execution = self.begin(state, "generate", round_number=round_number)
        with self.store.connect() as conn:
            recipe_name = self.store.execution_recipe_name(conn, execution)
        context = {
            **self.context(execution),
            "recipe_name": recipe_name,
            "analysis": {
                **{
                    key: value for key, value in state["analysis"].items()
                    if key not in ("task_presentation", "replay_prior_turns")
                },
                "rubrics": parse_stored_rubrics(state["analysis"]["rubrics"]),
            },
            "previous_test": state.get("test"),
        }
        base_id = state.get("version_id") or execution.get("base_recipe_version_id")
        if not base_id:
            base_id = experience.incumbent(execution)
        base = self.store.version_by_id(base_id, "recipe") if base_id else None
        request = execution.get("test_request")
        if request:
            return {
                "recipe_id": request["recipe_id"],
                "version_id": request["version_id"],
                "round": round_number,
            }
        base_resources = self._recipe_resources(base) if base and not self.package_recipes else {}
        key = f"recipe:{self.execution_id}:{state['input_revision']}:{round_number}"
        version = self.store.version_by_operation(key)
        if version:
            if base_resources:
                stage_recipe_package_files(self._recipe_version_directory(version), base_resources)
            return {
                "recipe_id": version["object_id"],
                "version_id": version["id"],
                "round": round_number,
            }
        files = self.files(execution)
        recipe_file = next((file for file in files if file["role"] == "recipe"), None)
        if base:
            context["base_recipe"] = base["content"]
        elif recipe_file:
            context["base_recipe"] = read_snapshot(recipe_file)["text"]
        if base_resources:
            context["base_recipe_resources"] = describe_recipe_resources(base_resources)
        literals = self.learning_literals(
            execution, base["provenance"].get("execution_id") if base else None
        )
        if self.package_recipes:
            context["package_recipes"] = True
        recalled = self.recall_experiences(execution, context["analysis"]["rubrics"]["criteria"])
        constraints = experience.environment_constraints(
            scripts=self.runs_replay_scripts, package=self.package_recipes or bool(base_resources), files=files,
        )
        context["experience_learning"] = {
            "environment_constraints": constraints,
            "recalled": recalled,
            "has_incumbent": bool(experience.incumbent(execution)),
            "can_run_scripts": self.runs_replay_scripts,
        }
        schema = experience.LearningBundle if self.package_recipes else experience.LearningRecipe
        for attempt in range(3):
            content = schema.model_validate(
                self.runtime.generate(
                    context,
                    files,
                    self.directory(state) / f"generate-{round_number}.json",
                )
            ).model_dump(exclude_defaults=True)
            original_fields = list(recipe_rule_fields(content))
            plan = experience.compile_plan(
                content, recalled, files, literals, constraints=constraints,
            )
            if plan["no_action"]:
                if not base:
                    raise ModelOutputError("no_action requires an existing Recipe")
                return {
                    "recipe_id": base["object_id"], "version_id": base["id"],
                    "round": round_number, "learning_decision": "no_action",
                }
            if recipe_name:
                content["name"] = recipe_name
            resources = content.get("resources", [])
            sizes = [len(resource["content"].encode("utf-8")) for resource in resources]
            if any(size > self.client.config.max_file_bytes for size in sizes) or sum(
                sizes
            ) > self.client.config.max_bundle_bytes:
                raise ModelOutputError(
                    "Recipe resources exceed the configured file limits"
                )
            blocked_field = next(
                (name for name, value in original_fields + list(recipe_rule_fields(content)) if literals.found_in((value,))),
                None,
            )
            if blocked_field is None:
                break
            if attempt == 2:
                raise ModelOutputError("Recipe rules contain learning-only literals")
            context["portability_feedback"] = (
                f"Copied learning material detected in: {blocked_field}. "
                "In the same rewrite, review the name, description, instructions, all resource paths, and all "
                "resource contents. Remove case-specific records and references throughout, including worked examples, "
                "sample rows, and expected results specific to a past execution. Use placeholders for case-specific "
                "inputs and outputs, and refer to input roles instead of evidence filenames. "
                "Keep the general procedure, fixed output values, and required formats."
            )
        version = self.store.publish_candidate(
            self.execution_id,
            self.owner,
            self.fence,
            state["input_revision"],
            content=content,
            recipe_id=state.get("recipe_id"),
            base_id=base_id,
            operation_key=key,
            learning_plan=plan,
        )
        if base_resources:
            stage_recipe_package_files(self._recipe_version_directory(version), base_resources)
        return {
            "recipe_id": version["object_id"],
            "version_id": version["id"],
            "round": round_number,
        }

    def test_id(self, state):
        key = f"test:{self.execution_id}:{state['input_revision']}:{state['round']}:{state['version_id']}"
        return key + ":confirm" if state.get("confirmation") else key

    def test(self, state):
        execution = self.begin(state, "test", round_number=state["round"])
        # Test IDs are deterministic for graph-node replay; each attempt gets a fresh workspace.
        test_id = self.test_id(state)
        if state.get("confirmation"):
            previous = execution.get("confirmation_tests", {}).get(test_id)
        else:
            previous = execution.get("rule_trials", {}).get(test_id) or next(
                (t for t in execution["test_results"] if t["id"] == test_id), None
            )
        if previous:
            return {"test": previous}
        recipe = state.get("trial") or self.store.version(state["recipe_id"], state["version_id"])
        rubric = self.store.version_by_id(state["rubrics_version_id"], "rubrics")
        rubrics = parse_stored_rubrics(rubric["content"])
        task = execution["policy"].get("test_task")
        presentation = (execution.get("analysis") or {}).get("task_presentation") or {}
        result = {
            "id": test_id,
            "execution_id": self.execution_id,
            "recipe_id": recipe["object_id"],
            "version_id": recipe["id"],
            "rubrics_version_id": rubric["id"],
            "input_revision": state["input_revision"],
            "round": state["round"],
            "status": "unverifiable",
            "scores": [],
            "score": None,
            "checks": [],
            "artifacts": [],
        }
        attempt = None
        if task is None:
            result["reason"] = presentation.get("missing_task") or (
                "Host did not supply a reproducible test task; Recipe is not validated"
                if self.package_recipes else
                "There wasn't enough information to repeat the task and check the Recipe."
            )
        else:
            test_files = self.files(execution, test=True)
            if task.get("replay_current_case"):
                host, snapshot = self._replay_source(execution, test_files)
                if host:
                    prior = (state.get("analysis") or {}).get("replay_prior_turns")
                    request = replay_user_request(snapshot, host, prior) if snapshot else None
                    if request is not None:
                        task = {**task, "instruction": f"{task['instruction']}\n\nOriginal user request:\n{request}"}
                    elif not test_files:
                        result["reason"] = (
                            "无法确定原始业务任务。请提供 evidence.input_text，或提供包含业务请求和完整回复的对话。"
                            if presentation.get("language", "").lower().startswith("zh") else
                            "No completed user task could be identified for replay. Supply evidence.input_text "
                            "or a transcript with the original request and completed reply."
                        )
                        return self._save_test_result(state, result, None)
            literals = self.learning_literals(
                execution,
                recipe["provenance"].get("execution_id"),
                rubric["provenance"].get("execution_id"),
            )
            # Existing versions must pass the same boundary without rewriting their rules.
            if literals.found_in(recipe_rule_text(recipe["content"])) or literals.found_in(
                rubric_rule_text(rubrics)
            ):
                raise ModelOutputError("Test rules contain learning-only literals")
            test_rubrics = {
                "pass_threshold": rubrics["pass_threshold"],
                "criteria": [
                    {field: c[field] for field in ("id", "description", "required")}
                    for c in rubrics["criteria"]
                ],
            }
            attempt = self.directory(state) / ("test-" + uid("attempt"))
            workspace = attempt / "outputs"
            workspace.mkdir(parents=True, mode=0o700)
            self.prepare_test_workspace(recipe, workspace, state)
            package_files = {
                path.relative_to(workspace).as_posix(): digest(path.read_bytes())
                for path in workspace.rglob("*")
                if path.is_file()
            }
            instructions = {
                field: recipe["content"][field]
                for field in ("name", "description", "instructions")
            }
            atomic_json(
                attempt / "test-input.json",
                {
                    "test_task": task,
                    "recipe": recipe,
                    "rubrics_version_id": rubric["id"],
                },
            )
            host_limits = {} if self.runs_replay_scripts else {"no_code_execution": True}
            if state.get("confirmation"):
                host_limits["confirmation"] = True
            constraints = experience.environment_constraints(
                scripts=self.runs_replay_scripts, package=bool(package_files),
                files=self.files(execution) if task.get("replay_current_case") else (),
            )
            try:
                executor_result = self.runtime.execute(
                    {
                        **host_limits,
                        "test_task": {"instruction": task["instruction"]},
                        "environment_constraints": constraints,
                        "recipe": instructions,
                        "criteria": test_rubrics["criteria"],
                        **({"package_files": sorted(package_files)} if package_files else {}),
                    },
                    test_files,
                    workspace,
                    attempt / "executor-trace.json",
                )
            except _REPLAY_ERRORS as error:
                return self._interrupted_test(state, execution, result, attempt, presentation, error, "test")
            atomic_json(attempt / "executor-result.json", executor_result)
            self.guard(state["input_revision"])
            for relative, expected in package_files.items():
                path = workspace / relative
                if (
                    not path.is_file()
                    or not path.resolve().is_relative_to(workspace.resolve())
                    or path.is_symlink()
                    or digest(path.read_bytes()) != expected
                ):
                    raise ModelOutputError("Test changed a staged Recipe package file")
            artifacts = []
            for path in sorted(workspace.rglob("*")):
                relative = path.relative_to(workspace)
                if relative.parts[0] == "scripts" or relative.as_posix() in package_files:
                    continue
                if path.is_file():
                    if path.is_symlink() or not path.resolve().is_relative_to(
                        workspace.resolve()
                    ):
                        raise ValueError("test artifact escaped workspace")
                    data = path.read_bytes()
                    if len(data) > self.client.config.max_file_bytes:
                        raise ValueError("test artifact exceeds size limit")
                    artifacts.append(
                        {
                            "path": str(path),
                            "snapshot": str(path),
                            "locator": "test/" + str(path.relative_to(workspace)),
                            "role": "artifact",
                            "description": "Actual Recipe test output",
                            "sha256": digest(data),
                            "size": len(data),
                        }
                    )
            result.update(
                workspace=str(workspace),
                artifacts=artifacts,
                trace_path=str(attempt / "executor-trace.json"),
            )

            reference_checks = json_checks(self.files(execution), artifacts) if task.get("replay_current_case") else []
            if not artifacts:
                result["checks"] = reference_checks
                result["reason"] = presentation.get("no_output") or (
                    "Recipe executor produced no verifiable output files"
                    if self.package_recipes else "The Recipe produced no files we could check."
                )
            else:
                checks = self.objective_checks(workspace, task["checks"])
                checks.extend(reference_checks)
                evaluator_files = artifacts + test_files
                if task.get("replay_current_case"):
                    # The executor never sees these; without them the evaluator recomputes from the
                    # raw inputs and rejects the result the user confirmed.
                    evaluator_files += confirmed_case_files(self.files(execution))
                executor_trace = attempt / "executor-trace.json"
                if executor_trace.is_file():
                    trace_bytes = executor_trace.read_bytes()
                    evaluator_files.append(
                        {
                            "path": str(executor_trace),
                            "snapshot": str(executor_trace),
                            "locator": "test/executor-trace.json",
                            "role": "trace",
                            "description": "Actual executor tool calls and results",
                            "sha256": digest(trace_bytes),
                            "size": len(trace_bytes),
                        }
                    )
                self.begin(state, "evaluate", round_number=state["round"])
                evaluation_context = {
                    **host_limits,
                    "test_task": task,
                    "rubrics": test_rubrics,
                    "objective_checks": checks,
                    "recipe": instructions,
                }
                if language := presentation.get("language"):
                    evaluation_context["task_language"] = language
                result["checks"] = checks
                try:
                    assessment = Assessment.model_validate(
                        self.runtime.assess(
                            evaluation_context,
                            evaluator_files,
                            attempt / "evaluator-trace.json",
                        )
                    ).model_dump()
                except _REPLAY_ERRORS as error:
                    return self._interrupted_test(state, execution, result, attempt, presentation, error, "evaluate")
                mismatches = [c["path"] for c in checks if c["kind"] == "json_equals" and not c["passed"]]
                mismatch_reason = "JSON differs from the confirmed delivery: " + ", ".join(mismatches) if mismatches else ""
                reason = mismatch_reason or assessment["reason"]
                if assessment["verifiable"]:
                    criteria = rubrics["criteria"]
                    scores = {
                        s["criterion_id"]: s["score"] for s in assessment["scores"]
                    }
                    if len(scores) != len(assessment["scores"]) or set(scores) != {
                        c["id"] for c in criteria
                    }:
                        return self._interrupted_test(
                            state, execution, result, attempt, presentation,
                            ModelOutputError("evaluator must report every fixed criterion exactly once"), "evaluate",
                        )
                    verified_scores = {
                        key: score for key, score in scores.items() if score is not None
                    }
                    if verified_scores:
                        result["score"] = sum(verified_scores.values()) / len(
                            verified_scores
                        )
                    threshold = rubrics["pass_threshold"]
                    # A legacy null without an explicit exemption is still missing evidence.
                    inactive = {s["criterion_id"] for s in assessment["scores"]
                                if s["unverified_reason"] == "not_applicable"}
                    missing = [c["id"] for c in criteria if c["required"]
                               and c["id"] not in verified_scores and c["id"] not in inactive]
                    zh = presentation.get("language", "").lower().startswith("zh")
                    if missing:
                        result["status"] = "unverifiable"
                        ids = ", ".join(missing)
                        reason = (f"必选项缺少验证证据，无法判定（{ids}）。" if zh else
                                  f"Missing evidence for required criteria ({ids}).")
                        if mismatch_reason:
                            reason += " " + mismatch_reason
                    elif not all(c["passed"] for c in checks):
                        result["status"] = "failed"
                    elif result["score"] is not None:
                        failed = [c["id"] for c in criteria if c["required"] and c["id"] in verified_scores
                                  and verified_scores[c["id"]] < threshold]
                        passed = result["score"] >= threshold and not failed
                        result["status"] = "passed" if passed else "failed"
                        if result["score"] >= threshold and failed:
                            ids = ", ".join(failed)
                            reason = (f"必选项未达到通过阈值（{ids}）。" if zh else
                                      f"Required criteria below threshold ({ids}).")
                    else:
                        ids = ", ".join(scores)
                        reason = f"没有可计分的评估项（{ids}）。" if zh else f"No verified criteria ({ids})."
                result.update(
                    scores=assessment["scores"],
                    reason=reason,
                    evaluator_trace_path=str(attempt / "evaluator-trace.json"),
                )
        return self._save_test_result(state, result, attempt)

    def _interrupted_test(self, state, execution, result, attempt, presentation, error, stage):
        if not self.local_replay or execution.get("test_request") or (
            isinstance(error, ModelStatusError) and error.status_code in {401, 403}
        ):
            raise error
        from .worker import failure_details

        result.update(
            reason=presentation.get("interrupted") or "We couldn't finish checking the Recipe.",
            error=failure_details(error, stage),
        )
        return self._save_test_result(state, result, attempt)

    def _save_test_result(self, state, result, attempt):
        if attempt is not None:
            atomic_json(attempt / "result.json", result)
        if "trial" in state or state.get("confirmation"):
            # Diagnostic variants must not change the Recipe catalogue or become the latest version.
            with self.store.transaction() as conn:
                execution = self.store.guard(conn, self.execution_id, self.owner, self.fence, state["input_revision"])
                collection = "confirmation_tests" if state.get("confirmation") else "rule_trials"
                execution.setdefault(collection, {})[result["id"]] = result
                self.store.save(conn, execution)
        else:
            self.store.save_test(
                self.execution_id, self.owner, self.fence, state["input_revision"], result
            )
        return {"test": result}

    @staticmethod
    def objective_checks(workspace, checks):
        results = []
        for check in checks:
            if set(check) - {"kind", "path", "value"}:
                raise ValueError("unsupported objective check fields")
            path = (workspace / check["path"]).resolve()
            if (
                not path.is_relative_to(workspace.resolve())
                or path == workspace.resolve()
            ):
                raise ValueError("check path escaped workspace")
            kind = check["kind"]
            if kind == "exists":
                passed = path.is_file()
            elif kind in {"text_equals", "text_contains", "sha256"}:
                if not path.is_file():
                    passed = False
                else:
                    content = path.read_bytes()
                    actual = (
                        digest(content) if kind == "sha256" else content.decode("utf-8")
                    )
                    passed = (
                        check["value"] in actual
                        if kind == "text_contains"
                        else actual == check["value"]
                    )
            else:
                raise ValueError("unsupported objective check kind")
            results.append({**check, "passed": passed})
        return results

    def _diagnose_regression(self, state, plan, full, base, existing):
        diagnose = getattr(self.runtime, "diagnose", None)
        if (not diagnose or len(plan["rules"]) < 2 or not experience.regressed(full, base)
                or not experience.trial_indices(plan, existing, base)):
            return []
        key = state["version_id"]
        if "drop_rule_ids" in plan:
            return plan["drop_rule_ids"]

        def summary(test):
            # Read only the recorded action names. Never give the diagnosis tools,
            # raw arguments, tool output, the answer key, or historical Memory.
            trace = Path(test["trace_path"])
            if not trace.is_absolute():
                trace = self.store.root / trace
            expected = Path(test["workspace"]).parent / "executor-trace.json"
            root = (self.store.root / "executions" / self.execution_id).resolve()
            if trace.resolve() != (self.store.root / expected).resolve() or not trace.resolve().is_relative_to(root):
                raise ValueError("Unexpected regression trace location")
            messages = json.loads(trace.read_text(encoding="utf-8")).get("messages", [])
            actions = [
                call["function"]["name"][:64] for message in messages if message["role"] == "assistant"
                for call in message.get("tool_calls") or []
            ]
            return {
                "status": test["status"], "score": test["score"], "actions": actions[-32:],
                "checks": [{"kind": c["kind"], "passed": c["passed"]} for c in test["checks"][:32]],
                "scores": [{"criterion_id": s["criterion_id"][:100], "score": s["score"],
                            "evidence": (s.get("evidence") or "")[:180]} for s in test["scores"][:32]],
            }

        rules = [{k: r[k] for k in ("id", "when", "do_not_apply_when", "instruction")} for r in plan["rules"]]
        response = diagnose(
            {"rules": rules, "incumbent": summary(base), "candidate": summary(full)},
            self.directory(state) / f"diagnose-{state['round']}.json",
        )
        ids = experience.RegressionDiagnosis.model_validate(response).drop_rule_ids
        if len(set(ids)) != len(ids) or not set(ids) <= {r["id"] for r in rules}:
            raise ModelOutputError("Regression diagnosis must name unique candidate rules")
        # Persist only the choice with the private plan so retries cannot change the experiment.
        with self.store.transaction() as conn:
            execution = self.store.guard(conn, self.execution_id, self.owner, self.fence, state["input_revision"])
            execution["learning_plans"][key]["drop_rule_ids"] = ids
            self.store.save(conn, execution)
        return ids

    def evaluate_candidates(self, state):
        execution = self.guard(state["input_revision"])
        if execution.get("test_request"):
            return self.test(state)
        if state.get("learning_decision") == "no_action":
            return {"test": {"status": "unverifiable", "score": None}, "learning_events": []}

        plan = execution["learning_plans"][state["version_id"]]
        full = self.test(state)["test"]
        if clarifications_block_publication(execution) or full["status"] == "unverifiable":
            return {"test": full, "learning_decision": "keep", "learning_events": []}
        base_id = experience.incumbent(execution)
        base = self.test({**state, "version_id": base_id})["test"] if base_id else None
        if base and base["status"] == "unverifiable":
            return {"test": full, "learning_decision": "keep", "learning_events": []}
        version = self.store.version(state["recipe_id"], state["version_id"])
        existing = self.store.version(state["recipe_id"], base_id)["content"]["instructions"] if base_id else ""
        trials = {}
        selected = full
        rescue = None
        blamed = self._diagnose_regression(state, plan, full, base, existing)
        for omitted in experience.candidate_subsets(plan, existing, full, base, blamed):
            remaining = [rule for i, rule in enumerate(plan["rules"]) if i not in omitted]
            key = f"ablation:{version['id']}:" + ",".join(map(str, omitted))
            trial = {
                **version, "id": "version_" + digest(key.encode())[:32],
                "content": experience.render_subset(
                    version["content"], plan["instructions"], remaining, plan["environment_constraints"],
                ),
            }
            reduced = self.test({
                **state, "version_id": trial["id"], "trial": trial, "trial_base": version,
            })["test"]
            # Group removal can rescue a proposal, but cannot establish individual causality.
            removed = plan["rules"][omitted[0]]["id"] if len(omitted) == 1 else None
            if removed is not None:
                trials[removed] = reduced
            if (remaining and not experience.wins(full, base) and experience.wins(reduced, base)
                    and experience.wins(reduced, selected)):
                selected, rescue = reduced, (trial, key, remaining, removed)
                break

        promote = experience.wins(selected, base)
        comparison = base or (full if rescue else None)
        confirmed_removal = None
        if promote and comparison and not experience.objective_gain(selected, comparison):
            # Separate IDs keep fresh replays private and resumable without reusing the first scores.
            winner_state = {**state, "version_id": selected["version_id"], "confirmation": True}
            if rescue:
                winner_state.update(trial=rescue[0], trial_base=version)
            winner_again = self.test(winner_state)["test"]
            other_again = self.test({
                **state, "version_id": comparison["version_id"], "confirmation": True,
            })["test"]
            promote = experience.wins(winner_again, other_again)
            if not promote:
                selected, rescue = full, None
            elif rescue and comparison is full:
                confirmed_removal = rescue[3]

        if rescue:
            trial, key, remaining, _ = rescue
            self.store.publish_candidate(
                self.execution_id, self.owner, self.fence, state["input_revision"],
                content=trial["content"], version_id=trial["id"], recipe_id=state["recipe_id"],
                base_id=version["id"], operation_key=key, learning_plan={**plan, "rules": remaining},
            )
            if not self.package_recipes:
                stage_recipe_package_files(self._recipe_version_directory(trial), self._recipe_resources(version))
            self.store.save_test(self.execution_id, self.owner, self.fence, state["input_revision"], selected)
        return {
            "test": selected, "version_id": selected["version_id"],
            "learning_decision": "promote" if promote else "keep",
            "learning_events": experience.events(
                state, plan, promote, full, selected, trials, execution.get("episode_uuids"),
                confirmed_removal=confirmed_removal,
            ),
        }

    def finalize(self, state):
        items = state.get("learning_events")
        if not items:
            return self.commit(state)
        revision = state["input_revision"]
        execution = self.guard(revision)
        store = self.experience_store(execution)
        if state["learning_decision"] != "promote":
            experience.write_batch(store, items)
            return self.commit(state)

        with self.store.connect() as conn:
            check_learning_incumbent(self.store, conn, execution, state["recipe_id"])
        experience.write_batch(store, items, validate_only=True)
        self.commit(state)
        return self._deliver_feedback(revision)

    def _deliver_feedback(self, revision):
        # Activation persisted the exact batch. Recovery must also work if the
        # model checkpoint vanished after publication.
        with self.store.transaction() as conn:
            execution = self.store.guard(conn, self.execution_id, self.owner, self.fence, revision)
            recipe = self.store.get_in(conn, execution["recipe_id"], "recipe")
            if not feedback_for_active_version(execution, recipe):
                raise Conflict("Unconfirmed publication for experience feedback")
        experience.write_batch(self.experience_store(execution), execution["feedback_batch"])
        self.store.finish_feedback(
            self.execution_id, self.owner, self.fence, revision, execution["pending_feedback"],
        )
        return {}

    def commit(self, state):
        self.store.complete(
            self.execution_id, self.owner, self.fence, state,
            freeze_task_artifact=not self.package_recipes,
            include_score=self.local_replay,
        )
        return {}

    def run(self):
        execution = self.guard()
        if execution.get("pending_feedback"):
            return self._deliver_feedback(execution["input_revision"])

        from langgraph.checkpoint.sqlite import SqliteSaver
        from langgraph.graph import END, START, StateGraph
        from langsmith import tracing_context

        # Separate checkpoint DB avoids long checkpoint writes contending with queue leases.
        path = (
            self.client.data_dir
            / "executions"
            / self.execution_id
            / f"checkpoints-{self.fence}.sqlite3"
        )
        path.parent.mkdir(parents=True, exist_ok=True, mode=0o700)
        if not path.exists():
            # Each lease writes its own checkpoint DB. An expired worker finishing
            # a model call can never overwrite the replacement worker's state.
            previous = [
                p
                for p in path.parent.glob("checkpoints-*.sqlite3")
                if int(p.stem.split("-")[-1]) < self.fence
            ]
            if previous:
                import sqlite3

                latest = max(previous, key=lambda p: int(p.stem.split("-")[-1]))
                with sqlite3.connect(latest) as source, sqlite3.connect(path) as target:
                    source.backup(target)
        with SqliteSaver.from_conn_string(str(path)) as saver:
            builder = StateGraph(State)
            builder.add_node("analyze", self.analyze)
            builder.add_node("generate", self.generate)
            builder.add_node("test", self.evaluate_candidates)
            builder.add_node("commit", self.finalize)
            builder.add_edge(START, "analyze")
            builder.add_edge("analyze", "generate")
            builder.add_edge("generate", "test")
            builder.add_edge("test", "commit")
            builder.add_edge("commit", END)
            graph = builder.compile(checkpointer=saver)
            config = {
                "configurable": {"thread_id": self.execution_id},
                "recursion_limit": 100,
            }
            while True:
                execution = self.guard()
                revision = execution["input_revision"]
                snapshot = graph.get_state(config)
                start = (
                    None
                    if snapshot.values.get("input_revision") == revision
                    and snapshot.next
                    else {
                        "execution_id": self.execution_id,
                        "input_revision": revision,
                        "round": 0,
                        "analysis": {},
                        "recipe_id": execution.get("recipe_id"),
                        "version_id": None,
                        "test": None,
                        "learning_decision": None,
                        "learning_events": [],
                    }
                )
                try:
                    # Do not inherit host-enabled remote LangSmith tracing.
                    with tracing_context(enabled=False):
                        graph.invoke(start, config)
                    return
                except InputChanged:
                    # An accepted answer or new Material arrived during an LLM/tool call.
                    # Supersede that revision; never commit or activate its stale output.
                    continue
