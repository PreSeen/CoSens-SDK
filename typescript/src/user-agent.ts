import { createRequire } from 'node:module';
import { setSdkUserAgent } from './sdk-user-agent.js';

function userAgent(): string {
  try {
    const pkg = createRequire(import.meta.url)('../package.json') as {
      name?: string;
      version?: string;
    };
    if (pkg.name === 'cosens-sdk' && pkg.version)
      return `cosens-typescript/${pkg.version}`;
  } catch {
    // Bundled without package.json.
  }
  return 'cosens-typescript/source';
}

export const USER_AGENT = userAgent();
setSdkUserAgent(USER_AGENT);
