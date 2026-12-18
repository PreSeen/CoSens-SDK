import {createHash} from 'node:crypto';
import {mkdtemp, writeFile, rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';

export async function submit(evidence: any, identity: string, responseId: string, callId: string, client: {execution_create: (request: any, signal?: AbortSignal) => any}, beforeLearn?: (evidence: any) => unknown, apiKey = '', recipe?: {id: string; text: string}, signal?: AbortSignal, verifyRecipe?: () => Promise<void>): Promise<any> {
  const checkAbort = () => { if (signal?.aborted) throw new DOMException('CoSens request aborted', 'AbortError'); };
  checkAbort();
  const allowed = ['task_summary', 'input_text', 'artifact', 'feedback', 'recipe_id'];
  if (!evidence || typeof evidence !== 'object' || Array.isArray(evidence) || Object.keys(evidence).some(k => !allowed.includes(k)) || ['task_summary','input_text','artifact'].some(k => !(k in evidence)) || Object.values(evidence).some(v => typeof v !== 'string' || !v.trim())) throw new Error('invalid learning evidence');
  if (![identity,responseId,callId].every(v => typeof v === 'string' && v)) throw new Error('learning requires identity, response ID and tool call ID');
  if (evidence.recipe_id && (!recipe || recipe.id !== evidence.recipe_id)) throw new Error('recipe must be read before learning');
  const safe: any = Object.fromEntries(Object.entries(evidence).map(([k,v]) => [k, apiKey ? (v as string).split(apiKey).join('[REDACTED]') : v]));
  if (!beforeLearn) throw new Error("learning requires host approval");
  if (await beforeLearn({...safe}) !== true) throw new Error('learning denied by host');
  checkAbort();
  const key = createHash('sha256').update(JSON.stringify([identity,responseId,callId])).digest('hex');
  const dir = await mkdtemp(join(tmpdir(), 'cosens-learning-'));
  try {
    const context = join(dir, 'context.txt');
    await writeFile(context, safe.task_summary);
    const files = [];
    for (const role of ['artifact','feedback']) if (safe[role]) {
      const path = join(dir, role + '.txt'); await writeFile(path, safe[role]); files.push({path,role});
    }
    const request: any = {evidence:{context_path:context, input_text:safe.input_text, files}, idempotency_key:key};
    if (recipe) {const path = join(dir, 'RECIPE.md'); await writeFile(path, apiKey ? recipe.text.split(apiKey).join('[REDACTED]') : recipe.text); request.recipe_reference = {path, recipe_id:recipe.id};}
    checkAbort();
    if (verifyRecipe) await verifyRecipe();
    checkAbort();
    return await client.execution_create(request, signal);
  } finally {await rm(dir, {recursive:true, force:true});}
}
