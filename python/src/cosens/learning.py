"""Submit explicitly approved, text-only learning evidence to cloud RSI."""
import asyncio
import hashlib
import inspect
import json
from pathlib import Path
from tempfile import TemporaryDirectory


async def submit(evidence, identity, response_id, call_id, client, before_learn=None, *, api_key='', recipe=None, verify_recipe=None):
    allowed = {'task_summary', 'input_text', 'artifact', 'feedback', 'recipe_id'}
    if (not isinstance(evidence, dict) or not set(evidence) <= allowed or
            not {'task_summary', 'input_text', 'artifact'} <= set(evidence) or
            any(not isinstance(v, str) or not v.strip() for v in evidence.values())):
        raise ValueError('invalid learning evidence')
    if not all(isinstance(v, str) and v for v in (identity, response_id, call_id)):
        raise ValueError('learning requires identity, response ID and tool call ID')
    if 'recipe_id' in evidence and (not recipe or recipe.get('id') != evidence['recipe_id']):
        raise ValueError('recipe must be read before learning')
    safe = {k: v.replace(api_key, '[REDACTED]') if api_key else v for k, v in evidence.items()}
    if before_learn is None:
        raise PermissionError('learning requires host approval')
    approved = before_learn(dict(safe))
    if inspect.isawaitable(approved):
        # gather preserves cancellation even if the host swallows it on Python 3.10.
        approved, = await asyncio.gather(approved)
    if approved is not True:
        raise PermissionError('learning denied by host')
    task = asyncio.current_task()
    if getattr(task, 'cancelling', lambda: 0)():
        raise asyncio.CancelledError
    key = hashlib.sha256(json.dumps([identity, response_id, call_id], ensure_ascii=False, separators=(',', ':')).encode()).hexdigest()
    with TemporaryDirectory(prefix='cosens-learning-') as temp:
        directory = Path(temp)
        context = directory / 'context.txt'
        context.write_text(safe['task_summary'], encoding='utf-8')
        files = []
        for field, role in [('artifact', 'artifact'), ('feedback', 'feedback')]:
            if field in safe:
                path = directory / (field + '.txt')
                path.write_text(safe[field], encoding='utf-8')
                files.append({'path': str(path), 'role': role})
        kwargs = {'evidence': {'context_path': str(context), 'input_text': safe['input_text'], 'files': files}, 'idempotency_key': key}
        if recipe:
            path = directory / 'RECIPE.md'
            path.write_text(recipe['text'].replace(api_key, '[REDACTED]') if api_key else recipe['text'], encoding='utf-8')
            kwargs['recipe_reference'] = {'path': str(path), 'recipe_id': recipe['id']}
        if verify_recipe is not None:
            await asyncio.gather(verify_recipe())
        if getattr(task, 'cancelling', lambda: 0)():
            raise asyncio.CancelledError
        return await run_blocking(client.execution_create, **kwargs)


async def run_blocking(fn, *args, **kwargs):
    task = asyncio.current_task()
    if getattr(task, 'cancelling', lambda: 0)():
        raise asyncio.CancelledError
    worker = asyncio.create_task(asyncio.to_thread(fn, *args, **kwargs))
    try:
        return await asyncio.shield(worker)
    except asyncio.CancelledError:
        # Blocking requests cannot be interrupted: keep the client and any
        # evidence alive until they settle, then report an unknown outcome.
        while not worker.done():
            try:
                await asyncio.shield(worker)
            except asyncio.CancelledError:
                continue
            except Exception:
                break
        if worker.done() and not worker.cancelled():
            worker.exception()
        raise
