"""Synchronous, hook-friendly SDK facade over an embedded core and local adapter."""

from __future__ import annotations

import importlib.util
import os
import shutil
import subprocess
import sys
import time

from . import task
from .materials import (
    authorized_test_files,
    digest,
    drop_unchanged_context,
    latest_context,
    snapshot,
)
from .model_headers import is_header_binding
from .models import (
    ClarificationMode,
    TERMINAL,
    Conflict,
    ExecutionPolicy,
    InvalidState,
    LocalConfig,
    NotFound,
)
from .progress import restart_execution
from .recipe_identity import journal_entry, recipe_id_for, recipe_object_relation, version_id_for
from .recipe_list import read_recipe_list
from .store import Store, feedback_for_active_version, uid


class RSIClient:
    def __init__(
        self,
        *,
        data_dir,
        config: LocalConfig | dict | None = None,
        auto_start=True,
        model_header_binding=None,
    ):
        self.store = Store(data_dir)
        self._supplied_config = (
            LocalConfig.model_validate(config) if config is not None else None
        )
        self.auto_start = auto_start
        self._model_header_binding = model_header_binding

    @property
    def config(self):
        if self._supplied_config is None:
            raise InvalidState("config is required to create work")
        return self._supplied_config

    @property
    def data_dir(self):
        return self.store.root

    def material_create(self, *, manifest, idempotency_key=None):
        request = {"manifest": manifest}
        with self.store.transaction() as conn:
            previous = self.store.replay(
                conn, "material_create", idempotency_key, request
            )
            if previous:
                return self.store.get_in(conn, previous["id"], "material")
        data = snapshot(self.data_dir, manifest, self.config)
        try:
            with self.store.transaction() as conn:
                previous = self.store.replay(
                    conn, "material_create", idempotency_key, request
                )
                if previous:
                    shutil.rmtree(self.data_dir / "materials" / data["id"])
                    return self.store.get_in(conn, previous["id"], "material")
                obj = self.store.insert(conn, "material", data)
                self.store.remember(
                    conn, "material_create", idempotency_key, request, {"id": obj["id"]}
                )
                return obj
        except BaseException:
            shutil.rmtree(self.data_dir / "materials" / data["id"], ignore_errors=True)
            raise

    def material_get(self, material_id):
        return self.store.get(material_id, "material")

    def material_list(self, **pagination):
        return self.store.list("material", **pagination)

    def _update(
        self,
        object_id,
        kind,
        *,
        name=None,
        description=None,
        archived=None,
        expected_revision=None,
    ):
        with self.store.transaction() as conn:
            obj = self.store.get_in(conn, object_id, kind)
            if expected_revision is not None and obj["revision"] != expected_revision:
                raise Conflict("object revision changed")
            if name is not None:
                obj["name"] = name
            if description is not None:
                obj["description"] = description
            if archived is not None:
                obj["archived_at"] = (
                    (obj["archived_at"] or time.time()) if archived else None
                )
            return self.store.save(conn, obj)

    def material_update(self, material_id, **metadata):
        """Update metadata or archive; evidence and manifest remain immutable."""
        return self._update(material_id, "material", **metadata)

    def _get_versioned(
        self,
        kind,
        object_id,
        version_id=None,
        version_selector=None,
        include_content=True,
    ):
        if version_id and version_selector:
            raise ValueError("version_id and version_selector are mutually exclusive")
        if version_selector not in {None, "active", "latest"} or (
            kind == "rubrics" and version_selector == "active"
        ):
            raise ValueError("invalid version selector")
        with self.store.connect() as conn:
            conn.execute("BEGIN")
            obj = self.store.get_in(conn, object_id, kind)
            selected = version_id or obj.get(
                "active_version_id"
                if kind == "recipe" and version_selector != "latest"
                else "latest_version_id"
            )
            version = (
                self.store.version_in(conn, object_id, selected) if selected else None
            )
            if version is not None and kind == "recipe":
                qualified_id = obj.get("latest_qualified_version_id")
                qualified = (
                    self.store.version_in(conn, object_id, qualified_id)
                    if qualified_id
                    else None
                )
                version["archived"] = bool(
                    qualified
                    and version["number"] <= qualified["number"]
                    and version["id"] != obj.get("active_version_id")
                )
            if version is not None and not include_content:
                version = {k: v for k, v in version.items() if k != "content"}
            return {**obj, "selected_version": version}

    def rubrics_get(self, rubrics_id, *, version_id=None, include_content=True):
        return self._get_versioned(
            "rubrics", rubrics_id, version_id, include_content=include_content
        )

    def rubrics_for_recipe(self, recipe_id, version_id):
        """Return the immutable Rubrics version associated with the Recipe version."""
        if not version_id:
            raise ValueError("recipe version ID is required")
        with self.store.connect() as conn:
            conn.execute("BEGIN")
            recipe = self.store.get_in(conn, recipe_id, "recipe")
            version = self.store.version_in(conn, recipe["id"], version_id)
            selected = self.store.recipe_rubrics_version(conn, version)
            if selected is None:
                raise NotFound("Recipe version has no associated Rubrics")
            rubric = self.store.get_in(conn, selected["object_id"], "rubrics")
            return {**rubric, "selected_version": selected}

    def recipe_insert(self, content, markdown):
        with self.store.transaction() as conn:
            recipe = self.store.create_recipe(conn, name=content["name"])
            version = self.store.append_version(
                conn,
                recipe,
                content,
                provenance={"source": "external"},
                recipe_markdown=markdown,
            )
            self.store.publish_recipe_version(conn, recipe["id"], version["id"])
        return self.recipe_get(recipe["id"], version_id=version["id"])

    def recipe_get(
        self, recipe_id, *, version_id=None, version_selector=None, include_content=True
    ):
        return self._get_versioned(
            "recipe", recipe_id, version_id, version_selector, include_content
        )

    def rubrics_list(self, **pagination):
        return self.store.list("rubrics", **pagination)

    def recipe_list(
        self, *, q=None, active_only=False, archived=False, limit=50, offset=0
    ):
        """Return Recipe and learning entries with their current status."""
        if not 1 <= limit <= 200 or offset < 0:
            raise ValueError("invalid pagination")
        with self.store.connect() as conn:
            return read_recipe_list(
                conn,
                q=q,
                active_only=active_only,
                archived=archived,
                limit=limit,
                offset=offset,
            )

    def recipe_list_all(self, *, recipe_ids=None):
        with self.store.connect() as conn:
            conn.execute("BEGIN")
            if recipe_ids is not None:
                recipe_ids = list(dict.fromkeys(recipe_id_for(conn, value) for value in recipe_ids))
            return read_recipe_list(
                conn,
                q=None,
                active_only=False,
                archived=False,
                limit=-1,
                offset=0,
                recipe_ids=recipe_ids,
            )

    def _execution_insert(self, conn, request, *, config=None):
        materials = [
            self.store.get_in(conn, material_id, "material")
            for material_id in request["material_ids"]
        ]
        for material in materials:
            if material["archived_at"]:
                raise InvalidState("archived materials cannot be attached")
        authorized_test_files(
            [file for material in materials for file in material["files"]],
            request["policy"].get("test_task"),
        )
        base_id = version_id_for(conn, request.get("base_recipe_version_id"))
        if base_id:
            if request["base_recipe_version_id"] != base_id:
                request = {**request, "base_recipe_version_id": base_id}
            row = conn.execute(
                "SELECT object_id FROM versions WHERE id=?", (base_id,)
            ).fetchone()
            if row is None:
                raise NotFound("base_recipe_version_id not found")
            recipe = self.store.get_in(conn, row["object_id"], "recipe")
            if recipe["archived_at"]:
                raise InvalidState("archived recipe cannot be used")
        if request.get("base_execution_id"):
            parent = self.store.get_in(conn, request["base_execution_id"], "execution")
            if parent["status"] not in TERMINAL:
                raise InvalidState(
                    "continue an active execution with execution_append_evidence"
                )
        return self.store.insert(
            conn,
            "execution",
            {
                **request,
                "base_execution_id": request.get("base_execution_id"),
                "rubrics_version_id": None,
                "runtime_config": (config or self.config).model_dump(),
                "status": "queued",
                "stage": "queued",
                "progress_percent": 0,
                "input_revision": request.get("input_revision", 1),
                "questions": [],
                "answers": request.get("answers", {}),
                "recipe_id": request.get("recipe_id"),
                "recipe_version_id": None,
                "test_results": [],
                "result": None,
                "error": None,
            },
        )

    def execution_create(
        self,
        *,
        material_ids,
        policy,
        base_recipe_version_id=None,
        base_execution_id=None,
        idempotency_key=None,
    ):
        policy = ExecutionPolicy.model_validate(policy).model_dump()
        if policy["clarification_mode"] == "required":
            del policy["clarification_mode"]  # Preserve existing idempotency fingerprints.
        test_task = policy["test_task"]
        if test_task is not None:
            # Preserve idempotency hashes for older requests that lack these fields.
            for field in (
                "input_locators",
                "shared_reference_locators",
                "replay_current_case",
            ):
                if test_task[field] is None:
                    del test_task[field]
        material_ids = list(dict.fromkeys(material_ids))
        if not material_ids:
            raise ValueError("at least one Material is required")
        if self.auto_start:
            self._check_runtime()
        request = {
            "material_ids": material_ids,
            "policy": policy,
            "base_recipe_version_id": base_recipe_version_id,
            "base_execution_id": base_execution_id,
        }
        with self.store.transaction() as conn:
            previous = self.store.replay(
                conn, "execution_create", idempotency_key, request
            )
            if previous:
                obj = self.store.get_in(conn, previous["id"], "execution")
            else:
                obj = self._execution_insert(conn, request)
                task.write_task_recipe(self.store, conn, obj)
                self.store.remember(
                    conn,
                    "execution_create",
                    idempotency_key,
                    request,
                    {"id": obj["id"]},
                )
        if self.auto_start:
            self.recover()
        return obj

    def _write_execution_evidence(self, evidence, config, write, *, input_bytes=None):
        data = snapshot(self.data_dir, evidence, config, input_bytes=input_bytes)
        attached = False
        try:
            with self.store.transaction() as conn:
                execution, stored = write(conn, data)
            attached = stored
            return execution
        finally:
            if not attached:
                shutil.rmtree(self.data_dir / "materials" / data["id"])

    def _bind_recipe_on_replay(self, conn, execution_id):
        execution = self.store.get_in(conn, execution_id, "execution")
        if not execution["recipe_id"]:
            recipe_id = (execution.get("test_request") or {}).get("recipe_id")
            if not recipe_id and execution.get("base_recipe_version_id"):
                base = conn.execute(
                    "SELECT recipe_id FROM versions WHERE id=?",
                    (execution["base_recipe_version_id"],),
                ).fetchone()
                if base is None:
                    raise NotFound("base recipe version not found")
                recipe_id = base["recipe_id"]
            if not recipe_id:
                recipe_id = self.store.create_recipe(conn, name=execution.get("name"))[
                    "id"
                ]
            execution = self.store.save(conn, {**execution, "recipe_id": recipe_id})
            task.write_task_recipe(self.store, conn, execution)
        return {
            **execution,
            "name": self.store.execution_recipe_name(conn, execution) or "首次学习",
        }

    def execution_create_with_evidence(
        self, *, evidence, confirmation_ref, idempotency_key, base, resolve_base=None,
        input_text=None, clarification_mode: ClarificationMode = "required",
        memory_region=None, episode_uuids=None,
    ):
        request = {
            "evidence": evidence,
            "confirmation_ref": confirmation_ref,
            "base": base,
        }
        if episode_uuids:
            request["episode_uuids"] = episode_uuids
        if clarification_mode != "required":
            request["clarification_mode"] = clarification_mode
        # Keep the existing call signature for the cloud service's evidence writer.
        snapshot_options = {}
        if input_text is not None:
            input_bytes = input_text.encode("utf-8")
            request["input_text_sha256"] = digest(input_bytes)
            snapshot_options["input_bytes"] = input_bytes
        scope = "execution_create"
        with self.store.connect() as conn:
            previous = self.store.replay(conn, scope, idempotency_key, request)
        pinned = None

        def create(conn, data):
            existing = self.store.replay(conn, scope, idempotency_key, request)
            if existing:
                return self._bind_recipe_on_replay(conn, existing["id"]), False
            recipe = (
                self.store.get_in(conn, base["id"], "recipe")
                if base is not None
                else None
            )
            if recipe and (
                recipe["archived_at"] is not None or (not pinned and not recipe["active_version_id"])
            ):
                raise InvalidState("base Recipe has no available version")
            pinned_id = self.store.version_in(conn, recipe["id"], pinned["version_id"])["id"] if pinned else None
            material = self.store.insert(conn, "material", data)
            learning_paths = {
                file["path"] for file in data["files"] if file["role"] != "input"
            }
            inputs = [file for file in data["files"] if file["role"] == "input"]
            if any(file["path"] in learning_paths for file in inputs):
                raise ValueError(
                    "current case inputs cannot also have a learning-only role"
                )
            policy = ExecutionPolicy.model_validate(
                {
                    "artifact_confirmed": True,
                    "confirmation_ref": confirmation_ref,
                    "clarification_mode": clarification_mode,
                    "test_task": {
                        "instruction": (
                            "Repeat the current task using the Recipe and the supplied current "
                            "inputs. Produce the expected deliverables from scratch."
                        ),
                        "replay_current_case": True,
                        "input_locators": [file["locator"] for file in inputs],
                    },
                }
            ).model_dump()
            execution = self._execution_insert(
                conn,
                {
                    **({"memory_region": memory_region} if memory_region else {}),
                    **({"episode_uuids": episode_uuids} if episode_uuids else {}),
                    "material_ids": [material["id"]],
                    "recipe_id": recipe["id"]
                    if recipe
                    else self.store.create_recipe(conn)["id"],
                    "name": recipe["name"] if recipe else None,
                    "base_recipe_version_id": pinned_id,
                    "publication_base_version_id": pinned_id or (recipe["active_version_id"] if recipe else None),
                    "policy": policy,
                },
            )
            task.write_task_recipe(self.store, conn, execution)
            self.store.remember(
                conn, scope, idempotency_key, request, {"id": execution["id"]}
            )
            return execution, True

        if previous:
            with self.store.transaction() as conn:
                execution = self._bind_recipe_on_replay(conn, previous["id"])
        else:
            if self.auto_start:
                self._check_runtime()
            if base is not None and resolve_base is not None:
                pinned = resolve_base(base)
            snapshot_evidence = evidence
            if pinned:
                snapshot_evidence = {
                    **evidence,
                    "files": [
                        {**file, "path": pinned["path"]} if file["role"] == "recipe" else file
                        for file in evidence["files"]
                    ],
                }
            execution = self._write_execution_evidence(
                snapshot_evidence, self.config, create, **snapshot_options
            )
        if self.auto_start:
            self.recover()
        return execution

    def execution_append_evidence(self, execution_id, evidence):
        current = self.store.get(execution_id, "execution")

        def validate(execution):
            if execution["status"] in TERMINAL:
                raise InvalidState(
                    "terminal inputs are immutable; create a child execution"
                )

        validate(current)

        def append(conn, data):
            execution = self.store.get_in(conn, execution_id, "execution")
            validate(execution)
            attached = [
                self.store.get_in(conn, material_id, "material")["files"]
                for material_id in execution["material_ids"]
            ]
            data = drop_unchanged_context(data, [file for files in attached for file in files])
            if not data["files"]:
                return execution, False
            if latest_context(data["files"]) is None:
                # A context change is always new; otherwise skip files that are already attached.
                incoming = [(file["path"], file["role"], file["sha256"], file.get("verify_json_as")) for file in data["files"]]
                if any(
                    incoming == [
                        (file["path"], file["role"], file["sha256"], file.get("verify_json_as"))
                        for file in files
                        if file["role"] != "context"
                    ]
                    for files in attached
                ):
                    return execution, False
            material = self.store.insert(conn, "material", data)
            execution["material_ids"].append(material["id"])
            restart_execution(execution)
            return self.store.save(conn, execution), True

        config = LocalConfig.model_validate(current["runtime_config"])
        result = self._write_execution_evidence(evidence, config, append)
        if self.auto_start:
            self.recover()
        return result

    def execution_evidence(self, execution):
        with self.store.connect() as conn:
            return [
                file
                for material_id in execution["material_ids"]
                for file in self.store.get_in(conn, material_id, "material")["files"]
            ]

    def execution_get(self, execution_id):
        with self.store.connect() as conn:
            conn.execute("BEGIN")
            execution = self.store.get_in(conn, execution_id, "execution")
            execution["name"] = (
                self.store.execution_recipe_name(conn, execution) or "首次学习"
            )
            return execution

    def execution_list(self, **pagination):
        return self.store.list("execution", **pagination)

    def execution_list_all(self, *, execution_ids=None):
        return self.store.list_executions(execution_ids=execution_ids)

    def task_restart(self, task_id, *, idempotency_key, evidence=None):
        request = {"task_id": task_id, "evidence": evidence}
        scope = "task_restart"

        def restart(conn, data=None):
            prior = self.store.replay(conn, scope, idempotency_key, request)
            if prior:
                root = self.store.get_in(conn, task_id, "execution")
                successor = self.store.get_in(conn, prior["execution_id"], "execution")
                return task.summary(self.store, conn, [root, successor]), False

            chain = task.task_chain(self.store, conn, task_id)
            root, current = chain[0], chain[-1]
            if task.is_approved(current):
                raise InvalidState("Task already has a final Recipe; create a new Task to update it")
            if current["archived_at"] is not None or root["archived_at"] is not None:
                raise InvalidState("Task is archived")
            config = self._task_restart_config(conn, current)
            if self.auto_start:
                self._check_runtime(config)
            material_ids = list(current["material_ids"])
            policy = current["policy"]
            if data is not None:
                attached = [
                    file
                    for material_id in material_ids
                    for file in self.store.get_in(conn, material_id, "material")["files"]
                ]
                data = drop_unchanged_context(data, attached)
            if data is not None and data["files"]:
                files = attached + data["files"]
                learning_paths = {file["path"] for file in files if file["role"] != "input"}
                if any(file["role"] == "input" and file["path"] in learning_paths for file in files):
                    raise ValueError("current case inputs cannot also have a learning-only role")
                material_ids.append(self.store.insert(conn, "material", data)["id"])
                test_task = policy.get("test_task")
                if test_task and test_task.get("replay_current_case"):
                    policy = {
                        **policy,
                        "test_task": {
                            **test_task,
                            "input_locators": [file["locator"] for file in files if file["role"] == "input"],
                        },
                    }
            if current["status"] not in TERMINAL:
                current = self._cancel_execution(conn, current)
            successor = self._execution_insert(
                conn,
                {
                    "material_ids": material_ids,
                    "policy": policy,
                    "name": current.get("name"),
                    "base_execution_id": current["id"],
                    **({"memory_region": current["memory_region"]} if current.get("memory_region") else {}),
                    **({"episode_uuids": current["episode_uuids"]} if current.get("episode_uuids") else {}),
                    "recipe_id": current["recipe_id"],
                    "base_recipe_version_id": root.get("base_recipe_version_id"),
                    "publication_base_version_id": root.get("publication_base_version_id"),
                    "input_revision": current["input_revision"] + 1,
                    "answers": current["answers"],
                },
                config=config,
            )
            self.store.save(conn, {**current, "continuation_execution_id": successor["id"]})
            task.write_task_recipe(self.store, conn, successor)
            self.store.remember(conn, scope, idempotency_key, request, {"execution_id": successor["id"]})
            return task.summary(self.store, conn, [root, successor]), bool(data and data["files"])

        if evidence is None:
            with self.store.transaction() as conn:
                result, _ = restart(conn)
        else:
            with self.store.connect() as conn:
                prior = self.store.replay(conn, scope, idempotency_key, request)
                if prior:
                    result, _ = restart(conn)
                else:
                    current = task.task_chain(self.store, conn, task_id)[-1]
                    config = self._task_restart_config(conn, current)
            if not prior:
                result = self._write_execution_evidence(evidence, config, restart)
        if self.auto_start:
            self.recover()
        return result

    def _task_restart_config(self, conn, execution):
        config = LocalConfig.model_validate(execution.get("recovery_config") or execution["runtime_config"])
        if is_header_binding(config.model.api_key_env):
            return self._clarification_model_config(
                conn, config, execution["recipe_id"], execution.get("base_recipe_version_id")
            )
        return self._supplied_config or config

    def execution_update(
        self, execution_id, *, material_ids=None, archived=None, expected_revision=None
    ):
        """Append explicit evidence to active runs, or archive/restore metadata."""
        with self.store.transaction() as conn:
            obj = self.store.get_in(conn, execution_id, "execution")
            if expected_revision is not None and obj["revision"] != expected_revision:
                raise Conflict("execution revision changed")
            if material_ids is not None:
                if obj["status"] in TERMINAL:
                    raise InvalidState(
                        "terminal execution inputs are immutable; create a child execution"
                    )
                for material_id in material_ids:
                    if self.store.get_in(conn, material_id, "material")["archived_at"]:
                        raise InvalidState("archived material cannot be attached")
                updated = list(dict.fromkeys(obj["material_ids"] + list(material_ids)))
                if updated != obj["material_ids"]:
                    obj["material_ids"] = updated
                    restart_execution(obj)
            if archived is not None:
                obj["archived_at"] = (
                    (obj["archived_at"] or time.time()) if archived else None
                )
            result = self.store.save(conn, obj)
        if self.auto_start and result["status"] not in TERMINAL:
            self.recover()
        return result

    def execution_cancel(self, execution_id):
        with self.store.transaction() as conn:
            obj = self.store.get_in(conn, execution_id, "execution")
            if obj["status"] == "completed":
                raise InvalidState("completed execution cannot be cancelled")
            if obj["status"] in {"failed", "cancelled"}:
                return obj
            return self._cancel_execution(conn, obj)

    def _cancel_execution(self, conn, execution):
        execution.pop("recovery_config", None)
        result = self.store.save(
            conn, {**execution, "status": "cancelled", "stage": "cancelled"}
        )
        conn.execute(
            "UPDATE executions SET fence=fence+1,owner=NULL,lease_until=NULL WHERE id=?",
            (execution["id"],),
        )
        return result

    def _clarification_model_config(self, conn, config, recipe_id, base_version_id):
        model = config.model
        if self._model_header_binding is None or not is_header_binding(
            model.api_key_env
        ):
            return config
        current = self.config.model
        if (
            not model.credential_scope
            or model.credential_scope != current.credential_scope
            or model.model != current.model
            or (model.base_url or "").rstrip("/")
            != (current.base_url or "").rstrip("/")
            or model.api_key_env == current.api_key_env
            or not recipe_id
        ):
            return config
        valid_recipe = conn.execute(
            f"""SELECT 1 FROM {recipe_object_relation(conn)} r WHERE id=? AND archived_at IS NULL AND (? IS NULL OR EXISTS (
                   SELECT 1 FROM versions WHERE recipe_id=r.id AND id=?
               ))""",
            (recipe_id, base_version_id, base_version_id),
        ).fetchone()
        if valid_recipe is None:
            return config
        return config.model_copy(
            update={
                "model": model.model_copy(update={"api_key_env": current.api_key_env})
            }
        )

    def _repair_queued_clarification(self, conn, parent_id, child_id):
        if self._model_header_binding is None or not child_id:
            return
        parent = self.store.get_in(conn, parent_id, "execution")
        child = self.store.get_in(conn, child_id, "execution")
        base_version_id = parent["recipe_version_id"] or parent.get(
            "base_recipe_version_id"
        )
        if (
            child["status"] != "queued"
            or child["base_execution_id"] != parent_id
            or child["recipe_id"] != parent["recipe_id"]
            or child.get("base_recipe_version_id") != base_version_id
        ):
            return
        config = LocalConfig.model_validate(
            child.get("recovery_config") or child["runtime_config"]
        )
        parent_config = LocalConfig.model_validate(
            parent.get("recovery_config") or parent["runtime_config"]
        )
        if config.model.credential_scope != parent_config.model.credential_scope:
            return
        updated = self._clarification_model_config(
            conn, config, parent["recipe_id"], base_version_id
        )
        if updated is not config:
            child.pop("recovery_config", None)
            self.store.save(conn, {**child, "runtime_config": updated.model_dump()})

    def execution_clarification_answer(
        self,
        execution_id,
        *,
        question_id,
        question_revision,
        selected_option_ids,
        text=None,
        idempotency_key=None,
    ):
        result = self._clarification_answer(
            execution_id,
            question_id=question_id,
            question_revision=question_revision,
            selected_option_ids=selected_option_ids,
            text=text,
            idempotency_key=idempotency_key,
        )
        target_id = result["continuation_execution_id"]
        if (
            self.auto_start
            and target_id
            and self.execution_get(target_id)["status"] not in TERMINAL
        ):
            # A replay must also repair a failed dispatch after the durable answer.
            self.recover()
        return result

    def _clarification_answer(
        self,
        execution_id,
        *,
        question_id,
        question_revision,
        selected_option_ids,
        text=None,
        idempotency_key=None,
    ):
        request = {
            "execution_id": execution_id,
            "question_id": question_id,
            "question_revision": question_revision,
            "selected_option_ids": sorted(set(selected_option_ids)),
            "text": text,
        }
        with self.store.transaction() as conn:
            previous = self.store.replay(
                conn, "clarification", idempotency_key, request
            )
            if previous:
                self._repair_queued_clarification(
                    conn, execution_id, previous["continuation_execution_id"]
                )
                return previous
            obj = self.store.get_in(conn, execution_id, "execution")
            question = next(
                (q for q in obj["questions"] if q["id"] == question_id), None
            )
            if question is None or question["revision"] != question_revision:
                raise Conflict("question revision is stale or question does not exist")
            if not request["selected_option_ids"] and not text:
                raise ValueError("a selected option or free text is required")
            if set(request["selected_option_ids"]) - {
                option["id"] for option in question["options"]
            }:
                raise ValueError("unknown option")
            key = f"{question_id}:{question_revision}"
            answer = {
                "selected_option_ids": request["selected_option_ids"],
                "question": question["question"],
                "question_revision": question_revision,
                "selected_options": [
                    option
                    for option in question["options"]
                    if option["id"] in request["selected_option_ids"]
                ],
                "text": text,
            }
            previous_answer = obj["answers"].get(key)
            if previous_answer:
                recorded = dict(previous_answer)
                continuation_id = recorded.pop("continuation_execution_id", None)
                if recorded != answer:
                    raise Conflict(
                        "answer already accepted; submit correction as new feedback Material"
                    )
                self._repair_queued_clarification(conn, execution_id, continuation_id)
                return {
                    "execution_id": execution_id,
                    "continuation_execution_id": continuation_id,
                }
            if task.continuation_ids(obj):
                raise Conflict("Execution was superseded; answer the current Task question")
            if question_revision != obj["input_revision"]:
                raise Conflict("question revision is stale or question does not exist")
            answers = {**obj["answers"], key: answer}
            child_id = None
            active = obj["status"] not in TERMINAL
            all_answered = all(
                f"{q['id']}:{q['revision']}" in answers for q in obj["questions"]
            )
            if all_answered and (active or obj["status"] == "completed"):
                parent_config = LocalConfig.model_validate(
                    obj.get("recovery_config") or obj["runtime_config"]
                )
                parent = self._cancel_execution(conn, obj) if active else obj
                inherited = {
                    "material_ids": parent["material_ids"],
                    "policy": parent["policy"],
                    **({"memory_region": parent["memory_region"]} if parent.get("memory_region") else {}),
                    **({"episode_uuids": parent["episode_uuids"]} if parent.get("episode_uuids") else {}),
                    "base_execution_id": execution_id,
                    "recipe_id": parent["recipe_id"],
                    "publication_base_version_id": (
                        parent["recipe_version_id"]
                        if parent["policy"].get("clarification_mode") == "unattended"
                        and (parent.get("result") or {}).get("published")
                        else parent.get("publication_base_version_id", parent.get("base_recipe_version_id"))
                    ),
                    "base_recipe_version_id": parent["recipe_version_id"]
                    or parent.get("base_recipe_version_id"),
                    # Keep newly generated questions distinct from inherited answers.
                    "input_revision": max(
                        parent["input_revision"],
                        *(answer["question_revision"] for answer in answers.values()),
                    )
                    + 1,
                    "answers": answers,
                }
                name = self.store.execution_recipe_name(conn, parent)
                if name:
                    inherited["name"] = name
                if active and parent.get("test_request"):
                    inherited["test_request"] = parent["test_request"]
                child = self._execution_insert(
                    conn,
                    inherited,
                    config=self._clarification_model_config(
                        conn,
                        parent_config,
                        inherited["recipe_id"],
                        inherited["base_recipe_version_id"],
                    )
                    if is_header_binding(parent_config.model.api_key_env)
                    else self._supplied_config or parent_config,
                )
                child_id = child["id"]
                answers = {
                    **answers,
                    key: {**answer, "continuation_execution_id": child_id},
                }
                obj = {**parent, "continuation_execution_id": child_id}
            self.store.save(conn, {**obj, "answers": answers})
            if child_id:
                task.write_task_recipe(self.store, conn, child)
            result = {
                "execution_id": execution_id,
                "continuation_execution_id": child_id,
            }
            self.store.remember(conn, "clarification", idempotency_key, request, result)
        return result

    def recipe_version_set_archived(self, recipe_id, *, version_id, archived):
        with self.store.transaction() as conn:
            recipe = self.store.get_in(conn, recipe_id, "recipe")
            version = self.store.version_in(conn, recipe_id, version_id)
            recipe_id, version_id = recipe["id"], version["id"]
            latest_id = recipe.get("latest_qualified_version_id")
            latest = (
                self.store.version_in(conn, recipe_id, latest_id) if latest_id else None
            )
            if not latest or version["number"] > latest["number"]:
                raise InvalidState(
                    "version is not eligible for archival or restoration"
                )
            if version_id != latest_id:
                if not archived:
                    raise InvalidState(
                        "only the latest qualified version can be restored"
                    )
            else:
                if not archived and recipe["archived_at"]:
                    raise InvalidState("recipe is archived")
                self.store.set_recipe_version_status(
                    conn, recipe, version_id, "archived" if archived else "available"
                )
            return {
                "recipe_id": recipe_id,
                "version_id": version_id,
                "archived": archived,
            }

    def recipe_set_archived(self, recipe_id, *, archived):
        """Archive a whole Recipe or restore it; its versions and executions are kept."""
        with self.store.transaction() as conn:
            recipe = self.store.get_in(conn, recipe_id, "recipe")
            if bool(recipe["archived_at"]) != archived:
                recipe["archived_at"] = time.time() if archived else None
                self.store.save(conn, recipe)
            return {"recipe_id": recipe["id"], "archived": archived}

    def _retry_runtime(self, execution):
        config = LocalConfig.model_validate(
            execution.get("recovery_config") or execution["runtime_config"]
        )
        model = config.model
        current = self.config.model
        if (
            model.credential_scope != current.credential_scope
            or (
                model.credential_scope is None
                and model.api_key_env != current.api_key_env
            )
            or model.model != current.model
            or (model.base_url or "").rstrip("/")
            != (current.base_url or "").rstrip("/")
        ):
            raise InvalidState(
                "Retry requires the original model endpoint, model and credential scope"
            )
        return config.model_copy(
            update={
                "model": model.model_copy(update={"api_key_env": current.api_key_env})
            }
        )

    def _retry_timed_out_execution(self, recipe_id, retry_key):
        self._check_runtime()
        with self.store.transaction() as conn:
            recipe = self.store.get_in(conn, recipe_id, "recipe")
            recipe_id = recipe["id"]
            request = {"recipe_id": recipe_id}
            if recipe["archived_at"] is not None:
                raise InvalidState("Recipe is archived")
            saved = journal_entry(conn, "recipe_retry", retry_key)
            if saved and recipe_id_for(conn, saved[0]["recipe_id"]) != recipe_id:
                raise Conflict("idempotency key reused with different arguments")
            previous = saved[1] if saved else None
            row = (
                conn.execute(
                    "SELECT id,fence FROM executions WHERE recipe_id=? AND id=?",
                    (recipe_id, previous["execution_id"]),
                ).fetchone()
                if previous
                else conn.execute(
                    "SELECT id,fence FROM executions WHERE recipe_id=? ORDER BY created_at DESC,id DESC LIMIT 1",
                    (recipe_id,),
                ).fetchone()
            )
            if row is None:
                raise InvalidState("Recipe has no matching execution to retry")
            execution = self.store.get_in(conn, row["id"], "execution")
            if execution["archived_at"] is not None:
                raise InvalidState("Recipe has no matching execution to retry")
            config = self._retry_runtime(execution)
            if previous:
                dispatch = (
                    execution["status"] == "queued"
                    and row["fence"] == previous["fence"]
                )
            else:
                error = execution.get("error") or {}
                open_execution = conn.execute(
                    "SELECT 1 FROM executions WHERE recipe_id=? AND status IN ('queued','running') LIMIT 1",
                    (recipe_id,),
                ).fetchone()
                timeout = (
                    not (execution.get("result") or {}).get("published")
                    and error.get("code") == "timeout"
                    and error.get("upstream_status") is None
                )
                feedback = (
                    error.get("code") == "memory_request_failed"
                    and feedback_for_active_version(execution, recipe)
                )
                if execution["status"] != "failed" or not (timeout or feedback) or open_execution:
                    raise InvalidState(
                        "Only the latest timed-out execution or pending feedback for the active version can be retried"
                    )
                dispatch = True
                execution.update(status="queued", stage=error["stage"], error=None)
                self.store.remember(
                    conn,
                    "recipe_retry",
                    retry_key,
                    request,
                    {"execution_id": execution["id"], "fence": row["fence"]},
                )
            if dispatch:
                runtime = config.model_dump()
                if (
                    not previous
                    or runtime != execution["runtime_config"]
                    or "recovery_config" in execution
                ):
                    execution.pop("recovery_config", None)
                    self.store.save(conn, {**execution, "runtime_config": runtime})
        receipt = {"started": 0}
        if dispatch:
            receipt = self.recover(
                recipe_id=recipe_id,
                execution_id=execution["id"],
                retry_fence=row["fence"],
            )
        return {**receipt, "recipe_id": recipe_id, "execution_id": execution["id"]}

    def recipe_test(
        self,
        *,
        execution_id,
        recipe_id,
        version_id,
        rubrics_version_id,
        material_ids=None,
    ):
        """Queue a real test within an active Execution, not a separate Execution."""
        with self.store.transaction() as conn:
            obj = self.store.get_in(conn, execution_id, "execution")
            if obj["status"] in TERMINAL:
                raise InvalidState(
                    "test within an active execution; create a child for a terminal run"
                )
            recipe_id = self.store.get_in(conn, recipe_id, "recipe")["id"]
            version_id = self.store.version_in(conn, recipe_id, version_id)["id"]
            rubric_row = conn.execute(
                "SELECT object_id FROM versions WHERE id=?", (rubrics_version_id,)
            ).fetchone()
            if rubric_row is None:
                raise NotFound("rubrics version not found")
            self.store.get_in(conn, rubric_row[0], "rubrics")
            if material_ids is not None and set(material_ids) != set(
                obj["material_ids"]
            ):
                raise Conflict(
                    "test materials must match the execution snapshot; update execution first"
                )
            request = {
                "recipe_id": recipe_id,
                "version_id": version_id,
                "rubrics_version_id": rubrics_version_id,
            }
            if obj.get("test_request") != request:
                if obj["recipe_id"] and obj["recipe_id"] != recipe_id:
                    timestamp = time.time()
                    recipe_objects = recipe_object_relation(conn)
                    conn.execute(
                        f"""UPDATE {recipe_objects} SET archived_at=?, updated_at=?
                           WHERE id=? AND archived_at IS NULL
                             AND NOT EXISTS (
                               SELECT 1 FROM versions WHERE recipe_id={recipe_objects}.id
                             )
                             AND NOT EXISTS (
                               SELECT 1 FROM executions WHERE recipe_id={recipe_objects}.id AND id<>?
                             )""",
                        (timestamp, timestamp, obj["recipe_id"], execution_id),
                    )
                    obj["recipe_id"] = recipe_id
                obj["test_request"] = request
                restart_execution(obj)
                self.store.save(conn, obj)
                task.write_task_recipe(self.store, conn, obj)
            result = {"execution_id": execution_id, "status": "queued", **request}
        if self.auto_start:
            self.recover()
        return result

    def credential_names(self):
        if self._model_header_binding is not None:
            return [self._model_header_binding[0]]
        name = (
            self._supplied_config.model.api_key_env if self._supplied_config else None
        )
        if name and is_header_binding(name):
            return [name] if os.environ.get(name) else []
        return [
            name
            for name, value in os.environ.items()
            if value and not is_header_binding(name)
        ]

    def _check_runtime(self, config=None):
        if not importlib.util.find_spec("langgraph"):
            raise InvalidState(
                "install cosens[local-rsi] in the Hook Python environment"
            )
        if (config or self.config).model.api_key_env not in self.credential_names():
            raise InvalidState("Model headers are unavailable for this execution")

    def recover(
        self,
        *,
        recipe_id=None,
        previous_headers=None,
        retry_key=None,
        refresh=False,
        execution_id=None,
        retry_fence=None,
    ):
        """Dispatch workers for pending work, optionally limited to one Recipe."""
        if retry_key is not None:
            if recipe_id is None or previous_headers is not None:
                raise InvalidState(
                    "retry_key requires recipe_id and cannot be used with previous_headers"
                )
            return self._retry_timed_out_execution(recipe_id, retry_key)
        if recipe_id is not None:
            with self.store.connect() as conn:
                recipe_id = recipe_id_for(conn, recipe_id)
        if refresh and self._model_header_binding is not None:
            self.store.prepare_recovery(
                self.config.model_dump(),
                recipe_id=recipe_id,
                previous_headers=previous_headers,
            )
        elif previous_headers is not None:
            raise InvalidState("Model configuration is required to replace headers")
        credentials = self.credential_names()
        pending = self.store.pending_execution(
            credentials,
            recipe_id=recipe_id,
            execution_id=execution_id,
            retry_fence=retry_fence,
        )
        if not pending:
            return {"started": 0}
        config = LocalConfig.model_validate_json(pending["config"])
        self._check_runtime(config)

        def launch(owner, slot, *, deferred=False):
            env = dict(os.environ)
            if self._model_header_binding is not None:
                name, value = self._model_header_binding
                env[name] = value
            # Editable installs and host launchers must reach the same package.
            env["PYTHONPATH"] = os.pathsep.join(str(p) for p in sys.path if p)
            command = [
                sys.executable,
                "-m",
                "cosens.rsi.worker",
                "--data-dir",
                str(self.data_dir),
                "--owner",
                owner,
                "--slot",
                slot,
                "--execution-id",
                pending["id"],
            ]
            if recipe_id is not None:
                command.extend(("--recipe-id", recipe_id))
            if retry_fence is not None:
                command.extend(("--retry-fence", str(retry_fence)))
            if deferred:
                command.append("--wait-for-slot")
            try:
                subprocess.Popen(
                    command,
                    env=env,
                    stdin=subprocess.DEVNULL,
                    stdout=subprocess.DEVNULL,
                    stderr=subprocess.DEVNULL,
                    close_fds=True,
                    start_new_session=True,
                )
            except BaseException:
                self.store.release(slot)
                raise

        if retry_fence is not None:
            owner = uid("worker")
            # Hold the dispatch slot until the exact Worker has drained.
            kind = f"recovery:retry:{execution_id}:{retry_fence}:{config.model.api_key_env}"
            slot = self.store.reserve(
                kind,
                owner,
                1,
                config.lease_seconds,
                retry_target=(execution_id, retry_fence, config.model.api_key_env),
            )
            if not slot:
                return {"started": 0}
            launch(owner, slot, deferred=True)
            return {"started": 0, "scheduled": True}

        workers = config.max_executions
        if self._model_header_binding or recipe_id is not None:
            workers = min(
                workers,
                self.store.pending_count(credentials, recipe_id=recipe_id),
            )
        started = 0
        for _ in range(workers):
            owner = uid("worker")
            slot = self.store.reserve(
                "worker", owner, config.max_executions, config.lease_seconds
            )
            if not slot:
                break
            launch(owner, slot)
            started += 1
        if started:
            return {"started": started}

        owner = uid("worker")
        kind = (
            f"recovery:{self._model_header_binding[0]}"
            if self._model_header_binding
            else "recovery"
        )
        if recipe_id is not None:
            kind = f"{kind}:recipe:{recipe_id}"
        if not self.store.has_pending(credentials, recipe_id=recipe_id):
            return {"started": 0}
        deferred = self.store.reserve(kind, owner, 1, config.lease_seconds)
        if not deferred:
            return {"started": 0}
        launch(owner, deferred, deferred=True)
        return {"started": 0, "scheduled": True}

    def run_pending(self, *, runtime=None):
        """Foreground worker for embedding/tests; same queue, graph and lease limits."""
        from .worker import drain

        if self._supplied_config:
            return drain(self, runtime=runtime)
        pending = self.store.pending_execution()
        if not pending:
            return {"processed": 0}
        client = RSIClient(
            data_dir=self.data_dir,
            config=LocalConfig.model_validate_json(pending["config"]),
            auto_start=False,
        )
        return drain(client, runtime=runtime)

    def wait(self, execution_id, *, timeout=300, poll_interval=0.2):
        deadline = time.monotonic() + timeout
        while True:
            result = self.execution_get(execution_id)
            if result["status"] in TERMINAL:
                return result
            if time.monotonic() >= deadline:
                raise TimeoutError(
                    "execution is still pending; its background work has not been cancelled"
                )
            time.sleep(poll_interval)
