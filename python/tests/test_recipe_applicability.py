import json

import pytest

from cosens.rsi import prepare_recipe_execution

RECIPE = {"description": "For working drafts only", "instructions": "Write the method used for working drafts."}


@pytest.mark.parametrize("status", ["applicable", "out_of_scope", "uncertain"])
def test_recipe_is_included_only_after_positive_scope_review(status):
    seen = []

    def review(request):
        seen.append(request)
        return json.dumps({"status": status, "reason": "Based on the requested deliverable"})

    prepared = prepare_recipe_execution(task="Prepare the audited handover.", recipe=RECIPE, review=review)
    assert prepared["status"] == status
    assert prepared["reason"] == "Based on the requested deliverable"
    assert len(seen) == 1
    assert seen[0]["response_format"]["json_schema"]["strict"] is True
    assert RECIPE["instructions"] not in seen[0]["messages"][0]["content"]
    assert json.loads(seen[0]["messages"][1]["content"]) == {"task": "Prepare the audited handover.", "recipe": RECIPE}
    if status == "applicable":
        assert len(prepared["messages"]) == 1
        assert prepared["messages"][0]["role"] == "user"
        assert RECIPE["instructions"] in prepared["messages"][0]["content"]
    else:
        assert prepared["messages"] == []


@pytest.mark.parametrize("output", [
    "true", '{"status":"applicable","reason":" "}', '{"status":"maybe","reason":"unclear"}',
    '{"status":"applicable","reason":"reason","instructions":"surprise"}', None, {"status": "applicable"},
])
def test_recipe_review_rejects_invalid_output(output):
    with pytest.raises(ValueError):
        prepare_recipe_execution(task="Draft", recipe=RECIPE, review=lambda _: output)


def test_missing_description_is_allowed_and_invalid_recipe_is_rejected():
    def review(request):
        assert json.loads(request["messages"][1]["content"])["recipe"]["description"] == ""
        return '{"status":"uncertain","reason":"Scope not established"}'

    prepared = prepare_recipe_execution(task="Draft", recipe={**RECIPE, "description": None}, review=review)
    assert prepared["messages"] == []
    with pytest.raises(ValueError, match="Recipe content"):
        prepare_recipe_execution(task="Draft", recipe=None, review=review)
