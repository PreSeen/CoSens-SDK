import OpenAI from 'openai';
import { zodResponseFormat, zodTextFormat } from 'openai/helpers/zod';
import { z } from 'zod';
import { cosens, ToolBatchError, type CoSensStreamError, type CoSensStreamRunner, type ToolRejection } from '../src/index.js';
const client = cosens(new OpenAI({apiKey:'test'}), {region:'US'});
const schema = z.object({answer:z.string()});
const chat = client.chat.completions.stream({model:'test',messages:[{role:'user',content:'hello'}],response_format:zodResponseFormat(schema,'answer')});
const response = client.responses.stream({model:'test',input:'hello',text:{format:zodTextFormat(schema,'answer')}});
const chatError: CoSensStreamError | undefined = (chat as typeof chat & CoSensStreamRunner).cosens?.error;
const responseError: CoSensStreamError | undefined = (response as typeof response & CoSensStreamRunner).cosens?.error;
if (chatError instanceof ToolBatchError) {
  const rejected: ToolRejection | undefined = chatError.rejected;
  const used: number | undefined = rejected?.details?.used;
  void used;
}
void responseError;
async function verify() {
  const chatAnswer: string | undefined = (await chat.finalChatCompletion()).choices[0]?.message.parsed?.answer;
  const responseAnswer: string | undefined = (await response.finalResponse()).output_parsed?.answer;
  void chatAnswer; void responseAnswer;
}
void verify;
