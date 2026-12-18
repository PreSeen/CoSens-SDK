"""Transport-independent helpers for native function calling.

The caller supplies the enabled names and dispatcher; unsupported operations are
never inferred from a model-supplied name.
"""
import json
import asyncio


class ToolBatchError(RuntimeError):
    def __init__(self, completed, unknown_call_id=None):
        super().__init__('CoSens tool processing failed; inspect completed and unknown_call_id before retry')
        self.completed = completed
        self.unknown_call_id = unknown_call_id


class ToolCancelled(asyncio.CancelledError):
    def __init__(self, completed, unknown_call_id=None):
        super().__init__('CoSens tool processing cancelled; inspect completed and unknown_call_id')
        self.completed = completed
        self.unknown_call_id = unknown_call_id


class ToolHandoff(RuntimeError):
    def __init__(self, response, request, completed):
        super().__init__('CoSens tool processing requires host handoff')
        self.response = response
        self.request = request
        self.completed = completed


def _get(value, key, default=None):
    return value.get(key, default) if isinstance(value, dict) else getattr(value, key, default)


def _plain(value):
    if hasattr(value, 'model_dump'):
        return value.model_dump(exclude_none=True)
    if isinstance(value, dict):
        return value
    return vars(value)


def register_tools(request, definitions, chat):
    existing = list(request.get('tools') or [])
    names = set()
    for tool in existing:
        fn = tool.get('function', {}) if chat else tool
        names.add(fn.get('name'))
    if any(item['name'] in names for item in definitions):
        raise ValueError('CoSens tool name collision')
    additions = ([{'type': 'function', 'function': item} for item in definitions] if chat else
                 [{'type': 'function', **item} for item in definitions])
    result = {**request, 'tools': [*existing, *additions]}
    if existing and additions:
        result['parallel_tool_calls'] = False
    return result


async def drive(request, create, dispatch, enabled, validate=None):
    """Run pure batches; report all completed calls on failure or host handoff."""
    completed, state = [], {'unknown_call_id': None}
    try:
        return await _drive(request, create, dispatch, enabled, validate, completed, state)
    except ToolHandoff:
        raise
    except asyncio.CancelledError as exc:
        if completed or state['unknown_call_id'] is not None:
            raise ToolCancelled(completed, state['unknown_call_id']) from exc
        raise
    except Exception as exc:
        if completed or state['unknown_call_id'] is not None:
            raise ToolBatchError(completed, state['unknown_call_id']) from exc
        raise


async def _drive(request, create, dispatch, enabled, validate, completed, state):
    current = dict(request)
    chat = 'messages' in current
    used_ids = set()
    def handoff(response):
        if completed:
            raise ToolHandoff(response, current, list(completed))
        return response
    for turn in range(5):
        response = await create(current)
        if chat:
            choices = _get(response, 'choices', []) or []
            if len(choices) != 1:
                return handoff(response)
            message = _get(choices[0], 'message')
            calls = _get(message, 'tool_calls', []) or []
            parsed = [(_get(c, 'id'), _get(_get(c, 'function'), 'name'), _get(_get(c, 'function'), 'arguments')) for c in calls]
            if any(_get(c, 'type') != 'function' for c in calls):
                return handoff(response)
        else:
            output = _get(response, 'output', []) or []
            calls = [x for x in output if _get(x, 'type') == 'function_call']
            if any(_get(x, 'type') not in ('function_call', 'reasoning', 'message') for x in output):
                return handoff(response)
            parsed = [(_get(c, 'call_id'), _get(c, 'name'), _get(c, 'arguments')) for c in calls]
        if not parsed:
            if completed and ((chat and _get(choices[0], 'finish_reason') != 'stop') or (not chat and _get(response, 'status') != 'completed')):
                return handoff(response)
            return response
        if current.get('tool_choice') not in (None, 'auto') or any(name not in enabled for _, name, _ in parsed):
            return handoff(response)
        if (chat and _get(choices[0], 'finish_reason') != 'tool_calls') or (not chat and _get(response, 'status') != 'completed'):
            return handoff(response)
        if turn == 4:
            raise RuntimeError('CoSens tool limit exceeded: 4 turns')
        if any(not isinstance(id, str) or not id for id, _, _ in parsed) or len({x[0] for x in parsed}) != len(parsed):
            raise ValueError('invalid or duplicate tool call ID')
        if any(id in used_ids for id, _, _ in parsed):
            raise ValueError('duplicate tool call ID across turns')
        arguments = [json.loads(raw) for _, _, raw in parsed]
        if any(not isinstance(arg, dict) for arg in arguments):
            raise ValueError('tool arguments must be JSON objects')
        if validate is not None:
            for (_, name, _), arg in zip(parsed, arguments):
                validate(name, arg)
        used_ids.update(id for id, _, _ in parsed)
        results = []
        for (id, name, _), arg in zip(parsed, arguments):
            state['unknown_call_id'] = id
            result = await dispatch(name, arg)
            state['unknown_call_id'] = None
            receipt = {'call_id': id, 'result': result}
            completed.append(receipt)
            encoded = json.dumps(result, ensure_ascii=False)
            receipt.pop('result')
            receipt['output'] = encoded
            results.append(encoded)
        if chat:
            current = {**current, 'messages': [*current['messages'], _plain(message), *[{'role': 'tool', 'tool_call_id': id, 'content': result} for (id, _, _), result in zip(parsed, results)]]}
        else:
            prior = current.get('input', [])
            if isinstance(prior, str):
                prior = [{'role': 'user', 'content': prior}]
            current = {**current, 'input': [*prior, *[_plain(x) for x in output], *[{'type': 'function_call_output', 'call_id': id, 'output': result} for (id, _, _), result in zip(parsed, results)]]}
    raise AssertionError('unreachable')


def definitions(memory, recipes):
    result = []
    if memory:
        result.append({'name': 'cosens_memory_recall', 'description': 'Search memories relevant to a focused query.', 'parameters': {'type': 'object', 'properties': {'query': {'type': 'string'}}, 'required': ['query'], 'additionalProperties': False}})
        result.extend([
            {'name': 'cosens_memory_write', 'description': 'Save durable memory when appropriate.', 'parameters': {'type':'object','properties':{'data':{'type':'string'},'created_at':{'type':'string'}},'required':['data'],'additionalProperties':False}},
            {'name': 'cosens_memory_delete', 'description': 'Only on explicit user request, delete the known UUID. Episode deletes the memory source; document deletes the file but derived memories remain. Entity and edge repair the graph and do not forget their source.', 'parameters': {'type':'object','properties':{'uuid':{'type':'string'},'target_type':{'type':'string','enum':['episode','entity','edge','document']}},'required':['uuid','target_type'],'additionalProperties':False}},
        ])
    if recipes:
        result.append({'name': 'cosens_recipe_get', 'description': 'Read the active version of a recipe by ID.', 'parameters': {'type': 'object', 'properties': {'recipe_id': {'type': 'string'}}, 'required': ['recipe_id'], 'additionalProperties': False}})
    return result


async def dispatch(name, args, scope):
    import os
    import httpx
    from urllib.parse import quote
    from .memory import memory_recall
    from .rsi.cloud import _region_gateway
    key = getattr(scope, '_tool_api_key', None)
    if key is None:
        key = os.environ.get('COSENS_API_KEY', '')
    gateway = _region_gateway(scope.region)
    if name == 'cosens_memory_recall' and scope.memory:
        if set(args) != {'query'} or not isinstance(args['query'], str) or not args['query'].strip():
            raise ValueError('query must be a nonempty string')
        return await memory_recall(query=args['query'], virtual_user_id=scope.virtual_user_id, base_url=gateway + '/api/memory', api_key=key)
    if name in ('cosens_memory_write', 'cosens_memory_delete') and scope.memory:
        from .memory import memory_write, memory_delete
        allowed = {'data', 'created_at'} if name == 'cosens_memory_write' else {'uuid', 'target_type'}
        if not set(args) <= allowed:
            raise ValueError('unknown tool argument')
        fn = memory_write if name == 'cosens_memory_write' else memory_delete
        return await fn(**args, virtual_user_id=scope.virtual_user_id, base_url=gateway + '/api/memory', api_key=key)
    if name == 'cosens_recipe_get' and scope.recipes:
        if set(args) != {'recipe_id'} or not isinstance(args['recipe_id'], str) or not args['recipe_id'] or args['recipe_id'] in ('.', '..'):
            raise ValueError('recipe_id must be a valid ID')
        if not key or any(c.isspace() or ord(c) < 32 or ord(c) == 127 for c in key):
            raise ValueError('Set COSENS_API_KEY to the bare CoSens API key')
        headers = {'Authorization': f'Bearer {key}', 'X-Auth-Type': 'api_key', 'X-CoSens-Auth-Type': 'api_key'}
        if scope.virtual_user_id is not None:
            headers['X-Virtual-User-Id'] = scope.virtual_user_id
        async with httpx.AsyncClient(headers=headers, follow_redirects=False) as client:
            response = await client.get(gateway + '/api/rsi/recipes/' + quote(args['recipe_id'], safe=''), params={'version': 'active'})
            response.raise_for_status()
            return response.json()
    raise ValueError('unknown or disabled CoSens tool')


def validate(name, args):
    if not isinstance(args, dict):
        raise ValueError('tool arguments must be objects')
    allowed = {'cosens_memory_recall': {'query'}, 'cosens_recipe_get': {'recipe_id'}, 'cosens_memory_write': {'data', 'created_at'}, 'cosens_memory_delete': {'uuid', 'target_type'}}
    required = {'cosens_memory_recall': {'query'}, 'cosens_recipe_get': {'recipe_id'}, 'cosens_memory_write': {'data'}, 'cosens_memory_delete': {'uuid', 'target_type'}}
    if name not in allowed or not set(args) <= allowed[name] or not required[name] <= set(args):
        raise ValueError('invalid tool arguments')
    if any(not isinstance(value, str) or not value.strip() for value in args.values()):
        raise ValueError('tool arguments must be nonempty strings')
    if name == 'cosens_memory_delete' and args['target_type'] not in ('episode', 'document', 'entity', 'edge'):
        raise ValueError('invalid target_type')
    if name == 'cosens_memory_write' and len(args['data'].encode('utf-8')) > 30000:
        raise ValueError('data exceeds 30000 UTF-8 bytes')
    if name == 'cosens_recipe_get' and args['recipe_id'] in ('.', '..'):
        raise ValueError('invalid recipe ID')
