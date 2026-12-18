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


async def drive(request, create, dispatch, enabled, validate=None, *, include_ids=False):
    """Run pure batches; report all completed calls on failure or host handoff."""
    completed, state = [], {'unknown_call_id': None}
    try:
        return await _drive(request, create, dispatch, enabled, validate, completed, state, include_ids)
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


async def _drive(request, create, dispatch, enabled, validate, completed, state, include_ids):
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
        else:
            output = _get(response, 'output', []) or []
            calls = [x for x in output if _get(x, 'type') == 'function_call']
            parsed = [(_get(c, 'call_id'), _get(c, 'name'), _get(c, 'arguments')) for c in calls]
        if any(id in used_ids for id, _, _ in parsed):
            raise ValueError('duplicate tool call ID across turns')
        if ((chat and any(_get(c, 'type') != 'function' for c in calls)) or
                (not chat and any(_get(x, 'type') not in ('function_call', 'reasoning', 'message') for x in output))):
            return handoff(response)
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
        arguments = [json.loads(raw) for _, _, raw in parsed]
        if any(not isinstance(arg, dict) for arg in arguments):
            raise ValueError('tool arguments must be JSON objects')
        if validate is not None:
            for (_, name, _), arg in zip(parsed, arguments):
                validate(name, arg)
        if any(name == 'cosens_recipe_get' for _, name, _ in parsed) and any(name == 'cosens_execution_create' and 'recipe_id' in arg for (_, name, _), arg in zip(parsed, arguments)):
            raise ValueError('Recipe read and baseline learning cannot occur in the same tool batch')
        used_ids.update(id for id, _, _ in parsed)
        results = []
        for (id, name, _), arg in zip(parsed, arguments):
            state['unknown_call_id'] = id
            result = await dispatch(name, arg, _get(response, 'id'), id) if include_ids else await dispatch(name, arg)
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


def definitions(memory, recipes, learning=False, document_upload=False):
    result = []
    if memory:
        result.append({'name': 'cosens_memory_recall', 'description': 'Search memories relevant to a focused query.', 'parameters': {'type': 'object', 'properties': {'query': {'type': 'string'}}, 'required': ['query'], 'additionalProperties': False}})
        result.extend([
            {'name': 'cosens_memory_write', 'description': 'Save durable memory when appropriate.', 'parameters': {'type':'object','properties':{'data':{'type':'string'},'created_at':{'type':'string'}},'required':['data'],'additionalProperties':False}},
            {'name': 'cosens_memory_delete', 'description': 'Only on explicit user request, delete the known UUID. Episode deletes the memory source; document deletes the file but derived memories remain. Entity and edge repair the graph and do not forget their source.', 'parameters': {'type':'object','properties':{'uuid':{'type':'string'},'target_type':{'type':'string','enum':['episode','entity','edge','document']}},'required':['uuid','target_type'],'additionalProperties':False}},
        ])
    if memory and document_upload:
        result.append({'name':'cosens_document_upload','description':'Upload a document only after the user explicitly asks. Provide the opaque reference supplied by the host; never provide a filesystem path. Accepted processing is not necessarily searchable; check recall_ready.', 'parameters':{'type':'object','properties':{'file_ref':{'type':'string','description':'Opaque host-authorized file reference'}},'required':['file_ref'],'additionalProperties':False}})
    if recipes:
        result.append({'name': 'cosens_recipe_get', 'description': 'Read the active version of a recipe by ID.', 'parameters': {'type': 'object', 'properties': {'recipe_id': {'type': 'string'}}, 'required': ['recipe_id'], 'additionalProperties': False}})
    if learning:
        status_guidance = ('Report the exact status in the receipt. queued means only accepted; running means learning is still in progress. For queued or running, do not claim learning is completed or published. Do not promise automatic adoption. Do not promise proactive notification or automatic tracking. completed does not mean published. Future use depends on the Agent. Query the execution when needed for the current task or when asked about its status.')
        for name, description, properties, required in [
            ('create', 'Only after the user explicitly approves learning, submit the minimal evidence. Do not include secrets or entire conversations. Specify recipe_id only if actually followed after reading it.', {'task_summary': {'type':'string'}, 'input_text': {'type':'string'}, 'artifact': {'type':'string'}, 'feedback': {'type':'string'}, 'recipe_id': {'type':'string'}}, ['task_summary','input_text','artifact']),
            ('get', 'Get the actual learning execution status.', {'execution_id': {'type':'string'}}, ['execution_id']),
            ('cancel', 'Cancel an execution on explicit user request.', {'execution_id': {'type':'string'}}, ['execution_id']),
            ('clarification_answer', 'Submit the user answer to a learning clarification.', {'execution_id': {'type':'string'}, 'question_id': {'type':'string'}, 'question_revision': {'type':'integer'}, 'answer': {'type':'string'}}, ['execution_id','question_id','question_revision','answer']),
        ]:
            result.append({'name': 'cosens_execution_' + name, 'description': description + ' ' + status_guidance if name in ('create', 'get') else description, 'parameters': {'type':'object', 'properties':properties, 'required':required, 'additionalProperties':False}})
    return result


def _document_result(result, key, path):
    # The service response is untrusted: expose only documented processing fields.
    def clean(value):
        if isinstance(value, str):
            for secret in (key, str(path)):
                if secret:
                    value = value.replace(secret, '[redacted]')
            return value
        if isinstance(value, (bool, int, float)) or value is None:
            return value
        return None
    def item(value):
        if not isinstance(value, dict):
            return {}
        out = {k: clean(value[k]) for k in ('position', 'file_id', 'status', 'source_status', 'recall_ready') if k in value}
        if isinstance(value.get('error'), dict):
            out['error'] = {k: clean(value['error'][k]) for k in ('code', 'retryable') if k in value['error']}
        return out
    if not isinstance(result, dict):
        raise ValueError('invalid document upload response')
    out = {k: clean(result[k]) for k in ('batch_id', 'status', 'ok') if k in result}
    for k in ('files', 'rejected'):
        if isinstance(result.get(k), list):
            out[k] = [item(v) for v in result[k]]
    return out


async def dispatch(name, args, scope, response_id=None, call_id=None):
    import os
    import httpx
    from urllib.parse import quote
    from .memory import memory_recall
    from .rsi.cloud import _region_gateway
    key = getattr(scope, '_tool_api_key', None)
    if key is None:
        key = os.environ.get('COSENS_API_KEY', '')
    gateway = _region_gateway(scope.region)
    if name.startswith('cosens_execution_') and scope.learning:
        from .rsi.cloud import CloudRSIClient
        from .learning import submit, run_blocking
        from functools import partial
        validate(name, args)
        if not key or any(c.isspace() or ord(c) < 32 or ord(c) == 127 for c in key):
            raise ValueError('Set COSENS_API_KEY to the bare CoSens API key')
        client = CloudRSIClient(api_key=key, region=scope.region, virtual_user_id=scope.virtual_user_id)
        try:
            if name == 'cosens_execution_create':
                recipe = getattr(scope, '_read_recipe', None) if args.get('recipe_id') else None
                async def verify_recipe():
                    if getattr(scope, '_read_recipe_expires', 0) <= scope._recipe_store.clock():
                        raise ValueError('Recipe read has expired; read it again before learning')
                    headers = {'Authorization': f'Bearer {key}', 'X-Auth-Type': 'api_key', 'X-CoSens-Auth-Type': 'api_key'}
                    if scope.virtual_user_id is not None:
                        headers['X-Virtual-User-Id'] = scope.virtual_user_id
                    async with httpx.AsyncClient(headers=headers, follow_redirects=False) as verify_client:
                        active = await verify_client.get(gateway + '/api/rsi/recipes/' + quote(args['recipe_id'], safe=''), params={'version': 'active'})
                        active.raise_for_status()
                        current = active.json()
                    if scope._read_recipe_expires <= scope._recipe_store.clock():
                        raise ValueError('Recipe read has expired; read it again before learning')
                    if (current.get('id') != recipe['id'] or not recipe.get('version_id') or
                            current.get('active_version_id') != recipe['version_id'] or
                            (current.get('selected_version') or {}).get('id') != recipe['version_id']):
                        raise ValueError('Recipe active version changed; read it again before learning')
                identity = scope._context_scope(key).identity
                return await submit(args, identity, getattr(scope, '_response_id', None), getattr(scope, '_call_id', None), client, scope.before_learn, api_key=key, recipe=recipe, verify_recipe=verify_recipe if args.get('recipe_id') and recipe and recipe.get('id') == args['recipe_id'] else None)
            operation = {'cosens_execution_get': client.execution_get, 'cosens_execution_cancel': client.execution_cancel, 'cosens_execution_clarification_answer': client.execution_clarification_answer}[name]
            params = dict(args)
            execution_id = params.pop('execution_id')
            return await run_blocking(partial(operation, execution_id, **params))
        finally:
            client.close()
    if name == 'cosens_document_upload' and scope.memory and scope.resolve_document is not None:
        import inspect
        from .memory import document_upload
        validate(name, args)
        try:
            path = scope.resolve_document(args['file_ref'])
            if inspect.isawaitable(path):
                path = await path
        except Exception:
            raise ValueError('document reference could not be resolved') from None
        if not isinstance(path, (str, os.PathLike)) or not path:
            raise ValueError('document reference is not authorized')
        result = await document_upload(path=path, file_base_url=scope.file_base_url, virtual_user_id=scope.virtual_user_id, base_url=gateway + '/api/memory', api_key=key)
        return _document_result(result, key, path)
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
            recipe = response.json()
            selected = recipe.get('selected_version') or {}
            if recipe.get('id') == args['recipe_id'] and selected.get('id') and selected.get('id') == recipe.get('active_version_id') and selected.get('content'):
                from .rsi.recipe_file import render_recipe_markdown
                scope._pending_recipe = {'id': args['recipe_id'], 'version_id': selected['id'], 'text': render_recipe_markdown(selected['content'])}
            else:
                scope._pending_recipe = None
            return recipe
    raise ValueError('unknown or disabled CoSens tool')


def validate(name, args):
    if not isinstance(args, dict):
        raise ValueError('tool arguments must be objects')
    allowed = {'cosens_memory_recall': {'query'}, 'cosens_recipe_get': {'recipe_id'}, 'cosens_memory_write': {'data', 'created_at'}, 'cosens_memory_delete': {'uuid', 'target_type'}}
    allowed['cosens_document_upload'] = {'file_ref'}
    allowed.update({'cosens_execution_create': {'task_summary','input_text','artifact','feedback','recipe_id'}, 'cosens_execution_get': {'execution_id'}, 'cosens_execution_cancel': {'execution_id'}, 'cosens_execution_clarification_answer': {'execution_id','question_id','question_revision','answer'}})
    required = {'cosens_memory_recall': {'query'}, 'cosens_recipe_get': {'recipe_id'}, 'cosens_memory_write': {'data'}, 'cosens_memory_delete': {'uuid', 'target_type'}}
    required['cosens_document_upload'] = {'file_ref'}
    required.update({'cosens_execution_create': {'task_summary','input_text','artifact'}, 'cosens_execution_get': {'execution_id'}, 'cosens_execution_cancel': {'execution_id'}, 'cosens_execution_clarification_answer': {'execution_id','question_id','question_revision','answer'}})
    if name not in allowed or not set(args) <= allowed[name] or not required[name] <= set(args):
        raise ValueError('invalid tool arguments')
    if any((not isinstance(value, int) or isinstance(value, bool) or value < 1) if key == 'question_revision' else (not isinstance(value, str) or not value.strip()) for key, value in args.items()):
        raise ValueError('tool arguments must be nonempty strings')
    if name == 'cosens_memory_delete' and args['target_type'] not in ('episode', 'document', 'entity', 'edge'):
        raise ValueError('invalid target_type')
    if name == 'cosens_memory_write' and len(args['data'].encode('utf-8')) > 30000:
        raise ValueError('data exceeds 30000 UTF-8 bytes')
    if name == 'cosens_recipe_get' and args['recipe_id'] in ('.', '..'):
        raise ValueError('invalid recipe ID')
