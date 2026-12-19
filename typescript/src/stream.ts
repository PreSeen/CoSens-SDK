import { validateBatch, ToolBatchError, ToolCancelled, ToolHandoff, type ToolReceipt } from './tools.js';

type Call = {id?: string; itemId?: string; name: string; arguments: string; type?: string};
type NativeStream = AsyncIterable<any> & {controller?: AbortController};

class HandoffObserver {
  private id?: string;
  private response: any;
  private terminalType?: string;
  private finish?: string;
  private invalid = false;
  private calls = new Map<number, {id?:string; type?:string; name:string; arguments:string}>();
  constructor(private chat:boolean, private register: (response:any) => void, private used:Set<string>) {}
  observe(event:any) {
    if (!this.chat) {
      if (event.type === 'response.created') { if (this.id && this.id !== event.response?.id) this.invalid = true; this.id = event.response?.id; }
      if (['response.completed','response.failed','response.incomplete'].includes(event.type)) {
        this.terminalType = event.type;
        this.response = event.response;
        if (this.id && this.id !== event.response?.id) this.invalid = true;
        this.id = event.response?.id;
      }
      return;
    }
    if (this.id && event.id && this.id !== event.id) this.invalid = true;
    this.id = event.id || this.id;
    if ((event.choices?.length ?? 0) > 1) this.invalid = true;
    for (const choice of event.choices ?? []) {
      if (choice.index !== 0) this.invalid = true;
      if (choice.finish_reason) {
        if (this.finish && this.finish !== choice.finish_reason) this.invalid = true;
        this.finish = choice.finish_reason;
      }
      for (const call of choice.delta?.tool_calls ?? []) {
        if (!Number.isInteger(call.index) || call.index < 0) { this.invalid = true; continue; }
        const entry = this.calls.get(call.index) ?? {name:'', arguments:''};
        if ((entry.id && call.id && entry.id !== call.id) || (entry.type && call.type && entry.type !== call.type)) this.invalid = true;
        entry.id = call.id || entry.id; entry.type = call.type || entry.type;
        entry.name += call.function?.name || ''; entry.arguments += call.function?.arguments || '';
        this.calls.set(call.index, entry);
      }
    }
  }
  complete() {
    if (this.invalid || !this.id) return;
    if (!this.chat) { if (this.terminalType === 'response.completed' && this.response?.status === 'completed' && !(this.response.output ?? []).some((c:any) => c.type === 'function_call' && ((c.status != null && c.status !== 'completed') || this.used.has(c.call_id)))) this.register(this.response); return; }
    const calls = [...this.calls.entries()].sort((a,b) => a[0]-b[0]).map(([,c]) => c);
    if (this.finish !== 'tool_calls' || !calls.length || calls.some(c => c.type !== 'function' || (c.id && this.used.has(c.id)))) return;
    this.register({id:this.id, choices:[{finish_reason:'tool_calls',message:{tool_calls:calls.map(c => ({id:c.id,function:{name:c.name,arguments:c.arguments}}))}}]});
  }
}

/** Preserve native events while consuming only complete, exclusively CoSens tool rounds. */
export function wrapStream(first: NativeStream, request: any, create: (request: any) => PromiseLike<NativeStream>, dispatch: (name: string, args: any, responseId: string, callId: string) => PromiseLike<any>, enabled: Set<string>, validate: (name: string, args: any) => void, remember: (response: any) => void, signal?: AbortSignal, registerHandoff?: (response:any) => void, onError?: (error:ToolHandoff | ToolBatchError | ToolCancelled) => void): NativeStream {
  let currentStream = first;
  let transferred = false;
  let finished = false;
  let reportedError = false;
  const run = async function* () {
    let current = {...request};
    const chat = 'messages' in current;
    const completed: ToolReceipt[] = [];
    const used = new Set<string>();
    const handoff = registerHandoff ? new HandoffObserver(chat, registerHandoff, used) : undefined;
    let unknownCallId: string | undefined;
    try {
      for (let turn = 0; turn <= 4; turn++) {
        const events: any[] = [];
        const calls = new Map<number, Call>();
        const choiceCalls = new Map<number, Map<number, string>>();
        const choiceFinishes = new Map<number, string | undefined>();
        let invalidChoice = false;
        let response: any, responseId: string | undefined, finish: string | undefined, host = chat && current.n != null && current.n !== 1;
        const iterator = currentStream[Symbol.asyncIterator]();
        const snapshot = () => chat ? {id:responseId, choices:[...choiceCalls.values()].map(ids => ({message:{tool_calls:[...ids.values()].map(id => ({id}))}}))} : response;
        const validTerminal = () => (chat ? !invalidChoice && choiceFinishes.size === (current.n ?? 1) && [...choiceFinishes.values()].every(value => value === 'stop' || value === 'tool_calls') : finish === 'completed') && !signal?.aborted && !currentStream.controller?.signal.aborted;
        const observeChat = (event: any) => {
          responseId = event.id || responseId;
          for (const choice of event.choices ?? []) {
            if (!Number.isInteger(choice.index) || choice.index < 0) { invalidChoice = true; continue; }
            if (!choiceFinishes.has(choice.index) || choice.finish_reason) choiceFinishes.set(choice.index, choice.finish_reason || undefined);
            for (const call of choice.delta?.tool_calls ?? []) {
              if (Number.isInteger(call.index) && call.id) {
                const ids = choiceCalls.get(choice.index) ?? new Map<number, string>();
                ids.set(call.index, call.id); choiceCalls.set(choice.index, ids);
              }
            }
          }
        };
        const observeHandoff = (event: any) => {
          if (chat) {
            observeChat(event);
          } else if (['response.completed','response.failed','response.incomplete'].includes(event.type)) {
            response = event.response; responseId = response?.id || responseId; finish = response?.status;
          }
        };
        const chain = (buffer: any[]): NativeStream => ({
          controller: currentStream.controller,
          async *[Symbol.asyncIterator]() {
            let complete = false;
            try {
              for (const event of buffer) { observeHandoff(event); handoff?.observe(event); yield event; }
              while (true) { const next = await iterator.next(); if (next.done) { complete = true; break; } observeHandoff(next.value); handoff?.observe(next.value); yield next.value; }
            } finally {
              if (complete && validTerminal()) { remember(snapshot()); handoff?.complete(); }
              await iterator.return?.();
            }
          },
        });
        while (true) {
          const next = await iterator.next();
          if (next.done) break;
          const event = next.value;
          if (chat) observeChat(event);
          if (host) {
            if (chat) {
              responseId = event.id || responseId;
              for (const choice of event.choices ?? []) {
                finish = choice.finish_reason || finish;
                for (const call of choice.delta?.tool_calls ?? []) if (Number.isInteger(call.index) && call.id) {
                  const entry = calls.get(call.index) ?? {name:'', arguments:''}; entry.id = call.id; calls.set(call.index, entry);
                }
              }
            } else if (['response.completed','response.failed','response.incomplete'].includes(event.type)) { response = event.response; responseId = response?.id || responseId; finish = response?.status; }
            const hasTool = chat ? (event.choices ?? []).some((c: any) => c.delta?.tool_calls?.length) : event.type === 'response.output_item.added' && event.item?.type === 'function_call';
            if (completed.length && hasTool) { transferred = true; throw new ToolHandoff(chain([event]), current, [...completed]); }
            handoff?.observe(event);
            yield event;
            continue;
          }
          events.push(event);
          if (chat) {
            responseId = event.id || responseId;
            const choices = event.choices ?? [];
            if (choices.length > 1 || (choices.length && choices[0].index !== 0)) host = true;
            else if (choices.length) {
              const choice = choices[0], delta = choice.delta ?? {};
              if (delta.content || delta.refusal) host = true;
              for (const call of delta.tool_calls ?? []) {
                if (!Number.isInteger(call.index)) { host = true; continue; }
                const entry = calls.get(call.index) ?? {name:'', arguments:''};
                if (entry.id && call.id && entry.id !== call.id) host = true;
                entry.id = call.id || entry.id; entry.type = call.type || entry.type;
                entry.name += call.function?.name || ''; entry.arguments += call.function?.arguments || '';
                calls.set(call.index, entry);
              }
              finish = choice.finish_reason || finish;
            }
          } else {
            const kind = event.type;
            if (['response.output_text.delta','response.refusal.delta'].includes(kind) && event.delta) host = true;
            if (kind === 'response.created') responseId = event.response?.id;
            if (kind === 'response.output_item.added' || kind === 'response.output_item.done') {
              const item = event.item, index = event.output_index;
              if (item?.type === 'function_call' && Number.isInteger(index)) {
                const entry = calls.get(index) ?? {name:'', arguments:''};
                if ((entry.itemId && entry.itemId !== item.id) || (entry.id && entry.id !== item.call_id)) host = true;
                entry.itemId = item.id; entry.id = item.call_id; entry.name = item.name || entry.name;
                if (kind.endsWith('.done') && item.arguments !== entry.arguments) host = true;
                calls.set(index, entry);
              } else if (!['reasoning','message'].includes(item?.type)) host = true;
            }
            if (kind === 'response.function_call_arguments.delta' || kind === 'response.function_call_arguments.done') {
              const entry = calls.get(event.output_index);
              if (!entry || entry.itemId !== event.item_id) host = true;
              else if (kind.endsWith('.delta')) entry.arguments += event.delta || '';
              else if (entry.arguments !== event.arguments) host = true;
            }
            if (['response.completed','response.failed','response.incomplete'].includes(kind)) { response = event.response; responseId = response?.id || responseId; finish = response?.status; }
          }
          if (host) {
            const hasTool = chat ? (event.choices ?? []).some((c: any) => c.delta?.tool_calls?.length) : event.type === 'response.output_item.added' && event.item?.type === 'function_call';
            if (completed.length && hasTool) { transferred = true; throw new ToolHandoff(chain(events), current, [...completed]); }
            for (const buffered of events) { handoff?.observe(buffered); yield buffered; } events.length = 0;
          }
        }
        if (host) {
          if (completed.length && finish !== (chat ? 'stop' : 'completed')) { transferred = true; throw new ToolHandoff(chain([]), current, [...completed]); }
          if (validTerminal()) { remember(snapshot()); handoff?.complete(); } finished = true; return;
        }
        const ordered = [...calls.entries()].sort((a,b) => a[0]-b[0]);
        let internal = ordered.length > 0 && ordered.every(([,c]) => c.id && enabled.has(c.name) && (!chat || c.type === 'function'));
        if (!chat && internal) {
          const output = response?.output ?? [];
          internal = JSON.stringify(output.filter((x: any) => x.type === 'function_call').map((x: any) => x.call_id)) === JSON.stringify(ordered.map(([,c]) => c.id)) && ordered.every(([i,c]) => output[i]?.type === 'function_call' && output[i].id === c.itemId && output[i].call_id === c.id && output[i].name === c.name && output[i].arguments === c.arguments);
        }
        if (!internal || finish !== (chat ? 'tool_calls' : 'completed') || (current.tool_choice != null && current.tool_choice !== 'auto')) {
          if (completed.length && (ordered.length || finish !== (chat ? 'stop' : 'completed'))) { transferred = true; throw new ToolHandoff(chain(events), current, [...completed]); }
          if (validTerminal()) remember(snapshot());
          for (const buffered of events) { handoff?.observe(buffered); yield buffered; }
          if (validTerminal()) handoff?.complete();
          finished = true; return;
        }
        if (turn === 4) throw new Error('CoSens tool limit exceeded: 4 turns');
        const ids = ordered.map(([,c]) => c.id!);
        if (new Set(ids).size !== ids.length || ids.some(id => used.has(id))) throw new Error('invalid or duplicate tool call ID');
        const args = ordered.map(([,c]) => JSON.parse(c.arguments));
        if (args.some(a => !a || typeof a !== 'object' || Array.isArray(a))) throw new Error('tool arguments must be JSON objects');
        const rejected = validateBatch(validate, ordered.map(([,c]) => c.name), args);
        if (ordered.some(([,c]) => c.name === 'cosens_recipe_get') && ordered.some(([,c],i) => c.name === 'cosens_execution_create' && 'recipe_id' in args[i])) throw new Error('Recipe read and baseline learning cannot occur in the same tool batch');
        ids.forEach(id => used.add(id));
        const outputs: string[] = [];
        for (let i = 0; i < ordered.length; i++) {
          if (signal?.aborted) throw new DOMException('CoSens request aborted', 'AbortError');
          const c = ordered[i][1]; unknownCallId = c.id;
          const result = rejected?.[i] ?? await dispatch(c.name,args[i],responseId!,c.id!);
          unknownCallId = undefined;
          const receipt: ToolReceipt = {call_id:c.id!, result}; completed.push(receipt);
          const encoded = JSON.stringify(result);
          if (encoded === undefined) throw new Error('tool result is not JSON serializable');
          delete receipt.result; receipt.output = encoded; outputs.push(encoded);
        }
        if (chat) {
          const message = {role:'assistant',content:null,tool_calls:ordered.map(([,c]) => ({id:c.id,type:'function',function:{name:c.name,arguments:c.arguments}}))};
          current = {...current,messages:[...current.messages,message,...ordered.map(([,c],i) => ({role:'tool',tool_call_id:c.id,content:outputs[i]}))]};
        } else {
          const prior = typeof current.input === 'string' ? [{role:'user',content:current.input}] : (current.input ?? []);
          current = {...current,input:[...prior,...response.output,...ordered.map(([,c],i) => ({type:'function_call_output',call_id:c.id,output:outputs[i]}))]};
        }
        currentStream = await create(current);
      }
    } catch (error) {
      const reported = error instanceof ToolHandoff ? error : (completed.length || unknownCallId !== undefined) && error instanceof Error && (error.name === 'AbortError' || signal?.aborted) ? new ToolCancelled([...completed],unknownCallId,error) : (completed.length || unknownCallId !== undefined) ? new ToolBatchError([...completed],unknownCallId,error) : error;
      if (reported instanceof ToolHandoff || reported instanceof ToolBatchError || reported instanceof ToolCancelled) { reportedError = true; onError?.(reported); }
      throw reported;
    } finally {
      if (!transferred && !finished) {
        if (!reportedError && completed.length) onError?.(new ToolBatchError([...completed], unknownCallId, new Error('stream consumer stopped before completion')));
        currentStream.controller?.abort();
      }
    }
  };
  // Construct the same native Stream class so tee() and toReadableStream() operate
  // on the wrapped iterator. Its controller follows whichever round is active.
  const controller = first.controller;
  if (controller) controller.signal.addEventListener('abort', () => currentStream.controller?.abort(), {once:true});
  const Native = (first as any).iterator && (first as any).constructor;
  return Native ? new Native(run, controller) : {get controller() { return currentStream.controller; }, [Symbol.asyncIterator]: run};
}
