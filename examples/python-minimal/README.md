# CoSens SDK minimal Python example

Requires Python 3.10+ and a CoSens API key.

```bash
python -m venv .venv
source .venv/bin/activate
pip install --upgrade cosens
export COSENS_API_KEY="..."
printf 'Check the weekly report.\n' > context.txt
python main.py
```

The example submits one execution and prints its id and status. It does not put the API key in source code.
