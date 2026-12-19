// The User-Agent of the runtime-neutral clients. Importing the Node entry
// points (`user-agent.ts`) replaces it with the versioned package name; the
// web entry point keeps this value, since it cannot read package.json.
let current = 'cosens-typescript/web';

export function sdkUserAgent(): string {
  return current;
}

export function setSdkUserAgent(value: string): void {
  current = value;
}
