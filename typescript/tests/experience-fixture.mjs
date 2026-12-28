// Detached workers run in their own Node process. Preload this same test-only
// Memory transport before they import the SDK, leaving local model calls intact.
const account = process.env.RSI_TEST_MEMORY_ACCOUNT;
if (account === 'a') delete process.env.COSENS_API_KEY;
else process.env.COSENS_API_KEY = 'test-memory-key';
const preload = '--import=' + import.meta.url;
if (!process.env.NODE_OPTIONS?.includes(preload))
  process.env.NODE_OPTIONS = [process.env.NODE_OPTIONS, preload].filter(Boolean).join(' ');

export function memoryResponse(url, options) {
  const path = String(url);
  if (account && path.includes('/experiences/')) {
    const headers = new Headers(options.headers);
    const origin = account === 'b' ? 'https://friday-rsi-cn.stardust-ai.com' : 'https://rsi.cosens.ai';
    if (!path.startsWith(origin + '/api/memory/experiences/')
        || headers.get('authorization') !== 'Bearer fixture-upload-' + account
        || headers.get('x-auth-type') !== 'access_token'
        || headers.get('x-cosens-auth-type') !== 'access_token'
        || headers.get('x-virtual-user-id') !== (account === 'c' ? 'vu_fixture' : null)
        || headers.has('x-api-key'))
      return Response.json({}, { status: 401 });
  }
  if (path.endsWith('/experiences/search')) return Response.json({ items: [] });
  if (path.endsWith('/experiences/batch')) {
    const { items } = JSON.parse(options.body);
    return Response.json({ items: items.map(({ experience_id, pattern }) => ({
      experience_id, revision: pattern.expected_revision + 1,
    })) });
  }
  if (path.endsWith('/experiences/upsert')) {
    const { experience_id, pattern } = JSON.parse(options.body);
    return Response.json({ experience_id, revision: pattern.expected_revision + 1 });
  }
}

const originalFetch = globalThis.fetch;
globalThis.fetch = async (url, options) => memoryResponse(url, options) ?? originalFetch(url, options);

export function proposalFields(files) {
  const evidence = files.find((file) => file.role === 'context') ?? files.find((file) => file.role !== 'recipe');
  return {
    no_action: false,
    patterns: [{
      id: 'verify', kind: 'success_pattern', situation: 'Delivering a file',
      action: 'Check the output', root_cause: 'Verification prevents missed requirements',
      evidence_locators: [evidence.locator],
    }],
    rules: [{ id: 'check', when: 'finished', do_not_apply_when: 'only planning', instruction: 'Check the output', source_pattern_ids: ['verify'] }],
  };
}
