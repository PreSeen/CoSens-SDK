/** Memory and learning guidance from visible request events, without a separate model call. */
const MEMORY_REMINDER = '用户在修改交付物时（包括“以后按这个格式”），直接输出完整修订稿，除非明确要求保存到记忆，否则禁止调用 cosens_memory_write。其他情况下仅保存已确认且未记录的长期事实、偏好或决定，尊重拒绝，跳过敏感和临时信息。';
export const CAPABILITY = 'CoSens 可以学习可复用的做法。';
export const REMINDER = '先交付完整结果，尊重只输出成品的要求。自主判断是否值得复用，值得时直接调用 cosens_execution_create，仅提交必要材料。不确定时可以询问用户。用户拒绝时不得学习。不要重复提交。记住偏好不等于训练 Recipe。';
function text(content: any): string {
  if (typeof content === 'string') return content;
  return Array.isArray(content) ? content.filter(x => x && ['text','input_text','output_text'].includes(x.type) && typeof x.text === 'string').map(x => x.text).join('') : '';
}
export function remind(request: any, _turn: unknown, scope: {learning: boolean; memory?: boolean}, learningToolAvailable = false): any {
  const learning = scope.learning && learningToolAvailable;
  const memory = scope.memory && Array.isArray(request.tools) && request.tools.some((tool: any) =>
    tool?.name === 'cosens_memory_write' || tool?.function?.name === 'cosens_memory_write');
  if (!(learning || memory) || (request.tool_choice != null && request.tool_choice !== 'auto')) return request;
  const name = 'messages' in request ? 'messages' : 'input';
  const raw = request[name];
  const items = typeof raw === 'string' ? [{role:'user', content:raw}] : raw;
  if (!Array.isArray(items)) return request;
  // Replay visible history without sharing counters between callers.
  let chars = 0;
  let hasReply = false, followup = false, lengthDue = false;
  let afterResult = false;
  for (const item of items) {
    if (item?.role === 'assistant' || item?.type === 'function_call') {
      if (afterResult) lengthDue = followup = false;
      afterResult = false;
    }
    if (item?.role === 'assistant' && !['in_progress','incomplete','failed'].includes(item.status)) {
      const content = text(item.content);
      if (content) {
        hasReply = true;
        followup = false;
        for (const _ of content) chars++;
        lengthDue = chars >= 5000;
        if (lengthDue) chars = 0;
      }
    } else if (item?.role === 'user' && text(item.content)) {
      afterResult = false;
      followup = hasReply;
    } else if (item?.role === 'tool' || item?.type === 'function_call_output') {
      if (String(item.tool_call_id ?? item.call_id ?? '').startsWith('cosens_ctx_')) continue;
      afterResult = true;
    }
  }
  let guidance: string[] = [];
  if (learning && !hasReply) guidance.push(CAPABILITY);
  if (lengthDue || followup) guidance.push([learning && REMINDER, memory && MEMORY_REMINDER].filter(Boolean).join('\n'));
  if (name === 'messages') {
    const existing = items.filter(x => x?.role === 'developer').map(x => x.content);
    guidance = guidance.filter(x => !existing.includes(x));
    return guidance.length ? {...request, messages:[...guidance.map(content => ({role:'developer',content})), ...items]} : request;
  }
  if (request.instructions != null && typeof request.instructions !== 'string') return request;
  guidance = guidance.filter(x => !(request.instructions ?? '').includes(x));
  return guidance.length ? {...request, instructions:[request.instructions, ...guidance].filter(Boolean).join('\n')} : request;
}
