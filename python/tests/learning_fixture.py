"""Structured generation and Memory boundary for deterministic replay tests."""


def proposal(catalog):
    source = next(f for f in catalog if f["role"] != "recipe")
    return {
        "no_action": False,
        "patterns": [{
            "id": "format", "kind": "success_pattern", "situation": "Producing an artifact",
            "root_cause": "Validation prevents format mistakes", "action": "Verify the deliverable",
            "evidence_locators": [source["locator"]],
        }],
        "rules": [{"id": "validate", "when": "saving output", "instruction": "Verify the deliverable",
                   "source_pattern_ids": ["format"]}],
    }


async def search(*, query, limit, **kwargs):
    assert query and limit == 8
    return {"items": []}


async def upsert(*, experience_id, pattern, **kwargs):
    assert pattern["event_id"]
    return {"experience_id": experience_id, "revision": pattern["expected_revision"] + 1}
