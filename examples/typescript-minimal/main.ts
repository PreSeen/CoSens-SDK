import { RSIClient } from "cosens-sdk/rsi";

const rsi = new RSIClient({ mode: "cloud" }); // reads COSENS_API_KEY
const run = await rsi.execution_create({
  evidence: {
    context_path: "context.txt",
    input_text: "Check the weekly report.",
  },
  idempotency_key: "minimal-example-1",
});
console.log({ execution_id: run.id, status: run.status });
