/** Learning guidance from visible request events, without a separate model call. */
export const CAPABILITY = 'CoSens 可以在用户明确同意后学习可复用的做法。';
export const REMINDER = '先判断是否已交付且值得复用。用户正在要求修改时，先交付完整修订稿。若要求只输出成品，本轮不要附加说明、记忆回执或学习邀请。用户随后认可修订稿时，若你判断做法值得复用、尚未学习且用户未拒绝，请在该次回复中说明学习内容和提交范围，询问是否开始学习。记住偏好不等于训练 Recipe，不能用“已记住”代替询问。仅在用户明确同意学习后调用 cosens_execution_create。认可交付不等于同意学习。不得承诺跨用户共享或自动套用。';
function text(content: any): string {
  if (typeof content === 'string') return content;
  return Array.isArray(content) ? content.filter(x => x && ['text','input_text','output_text'].includes(x.type) && typeof x.text === 'string').map(x => x.text).join('') : '';
}
export function remind(request: any, _turn: unknown, scope: {learning: boolean}, learningToolAvailable = false): any {
  if (!scope.learning || !learningToolAvailable || (request.tool_choice != null && request.tool_choice !== 'auto')) return request;
  const name = 'messages' in request ? 'messages' : 'input';
  const raw = request[name];
  const items = typeof raw === 'string' ? [{role:'user', content:raw}] : raw;
  if (!Array.isArray(items)) return request;
  let last = -1;
  items.forEach((x, i) => { if (x?.role === 'assistant' && !['in_progress','incomplete','failed'].includes(x.status) && text(x.content)) last = i; });
  const previous = last < 0 ? '' : text(items[last].content);
  const followup = last >= 0 && items.slice(last + 1).some(x => x?.role === 'user' && text(x.content));
  const results = items.filter(x => (x?.role === 'tool' || x?.type === 'function_call_output') && !String(x.tool_call_id ?? x.call_id ?? '').startsWith('cosens_ctx_')).length;
  let guidance = [...(last < 0 ? [CAPABILITY] : []), ...([...previous].length >= 2000 || followup || results >= 3 ? [REMINDER] : [])];
  if (name === 'messages') {
    const existing = items.filter(x => x?.role === 'developer').map(x => x.content);
    guidance = guidance.filter(x => !existing.includes(x));
    return guidance.length ? {...request, messages:[...guidance.map(content => ({role:'developer',content})), ...items]} : request;
  }
  if (request.instructions != null && typeof request.instructions !== 'string') return request;
  guidance = guidance.filter(x => !(request.instructions ?? '').includes(x));
  return guidance.length ? {...request, instructions:[request.instructions, ...guidance].filter(Boolean).join('\n')} : request;
}
