import os
from pathlib import Path

import pytest


@pytest.fixture
def isolated_experiences(monkeypatch):
    from cosens import memory
    from learning_fixture import search, upsert

    monkeypatch.setattr(memory, "memory_experience_search", search)
    monkeypatch.setattr(memory, "memory_experience_upsert", upsert)
    tests = Path(__file__).parent
    for path in (tests, tests / "worker_fixture"):
        monkeypatch.syspath_prepend(str(path))
        monkeypatch.setenv("PYTHONPATH", str(path), prepend=os.pathsep)
