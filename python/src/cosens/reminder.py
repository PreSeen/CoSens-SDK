"""Add learning guidance using only events visible in the current request."""

CAPABILITY = "CoSens 可以在用户明确同意后学习可复用的做法。"
REMINDER = "先判断是否已交付且值得复用。用户正在要求修改时，先交付完整修订稿。若要求只输出成品，本轮不要附加说明、记忆回执或学习邀请。用户随后认可修订稿时，若你判断做法值得复用、尚未学习且用户未拒绝，请在该次回复中说明学习内容和提交范围，询问是否开始学习。记住偏好不等于训练 Recipe，不能用“已记住”代替询问。仅在用户明确同意学习后调用 cosens_execution_create。认可交付不等于同意学习。不得承诺跨用户共享或自动套用。"


def _text(content):
    if isinstance(content, str):
        return content
    if isinstance(content, (list, tuple)):
        return ''.join(part.get('text', '') for part in content if isinstance(part, dict) and part.get('type') in ('text', 'input_text', 'output_text') and isinstance(part.get('text'), str))
    return ''


def remind(request, turn, scope, *, learning_tool_available=False):
    if not scope.learning or not learning_tool_available or request.get('tool_choice') not in (None, 'auto'):
        return request
    name = 'messages' if 'messages' in request else 'input'
    items = request.get(name)
    if isinstance(items, str):
        items = [{'role': 'user', 'content': items}]
    if not isinstance(items, (list, tuple)):
        return request
    last = None
    for index, item in enumerate(items):
        if isinstance(item, dict) and item.get('role') == 'assistant' and item.get('status') not in ('in_progress', 'incomplete', 'failed') and _text(item.get('content')):
            last = index
    previous = _text(items[last].get('content')) if last is not None else ''
    followup = last is not None and any(isinstance(x, dict) and x.get('role') == 'user' and _text(x.get('content')) for x in items[last + 1:])
    results = sum(1 for x in items if isinstance(x, dict) and (x.get('role') == 'tool' or x.get('type') == 'function_call_output') and not str(x.get('tool_call_id') or x.get('call_id') or '').startswith('cosens_ctx_'))
    guidance = []
    if last is None:
        guidance.append(CAPABILITY)
    if len(previous) >= 2000 or followup or results >= 3:
        guidance.append(REMINDER)
    if not guidance:
        return request
    if name == 'messages':
        existing = [x.get('content') for x in items if isinstance(x, dict) and x.get('role') == 'developer']
        guidance = [x for x in guidance if x not in existing]
        return {**request, name: [{'role': 'developer', 'content': x} for x in guidance] + list(items)} if guidance else request
    instructions = request.get('instructions')
    if instructions is not None and not isinstance(instructions, str):
        return request
    guidance = [x for x in guidance if x not in (instructions or '')]
    return {**request, 'instructions': '\n'.join(filter(None, [instructions, *guidance]))} if guidance else request
