import { memoryRecall } from '../src/index.js';
export async function recalledRecipeVersion(): Promise<string | undefined> {
  const result = await memoryRecall({ query: 'example' });
  return result.experiences?.[0]?.recipes?.[0]?.version_id;
}
