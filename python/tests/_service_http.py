"""Service transport for tests using real OpenAI clients."""

import httpx


def mock_service_http(monkeypatch, handler, client_type=httpx.AsyncClient):
    # OpenAI checks isinstance against the HTTPX classes during requests.
    # The model client already has its own transport. Mock only new clients.
    original_init = client_type.__init__

    def init(self, **kwargs):
        kwargs['transport'] = httpx.MockTransport(handler)
        original_init(self, **kwargs)

    monkeypatch.setattr(client_type, '__init__', init)
