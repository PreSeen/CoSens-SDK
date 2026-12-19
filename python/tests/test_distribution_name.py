from cosens import _user_agent


def test_user_agent_reports_version_of_installed_distribution(monkeypatch):
    def version(name):
        assert name == "cosens"
        return "1.2.3"

    monkeypatch.setattr(_user_agent, "_package_version", version)
    assert _user_agent._user_agent() == "cosens-sdk-python/1.2.3"
