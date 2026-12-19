"""The smallest cloud RSI execution using the public CoSens SDK."""
from cosens.rsi import RSIClient

rsi = RSIClient()  # reads COSENS_API_KEY
run = rsi.execution_create(
    evidence={
        "context_path": "context.txt",
        "input_text": "Check the weekly report.",
    },
    idempotency_key="minimal-example-1",
)
print({"execution_id": run["id"], "status": run["status"]})
