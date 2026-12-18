import { parseTurn, type Turn } from './turn-boundary.js';

export type Region = 'CN' | 'CN-dev' | 'US' | 'US-dev';
export interface CoSensOptions {
  region?: Region;
  virtualUserId?: string;
  memory?: boolean;
  recipes?: boolean;
  learning?: boolean;
  beforeLearn?: unknown;
}
export const COSENS_SCOPE = Symbol.for('cosens.scope');
export interface Scope extends Required<Omit<CoSensOptions, 'virtualUserId' | 'beforeLearn'>> {
  virtualUserId?: string;
  beforeLearn?: unknown;
  execute(create: (...args: any[]) => any, args: any[], turn: Turn): any;
}

export function cosens<T extends object>(client: T, options: CoSensOptions = {}): T {
  if ((client as any)[COSENS_SCOPE]) throw new TypeError('client is already wrapped by CoSens');
  const region = options.region ?? process.env.COSENS_REGION;
  if (!['CN', 'CN-dev', 'US', 'US-dev'].includes(region ?? ''))
    throw new TypeError('region must be CN, CN-dev, US or US-dev');
  const virtualUserId = options.virtualUserId;
  if (virtualUserId !== undefined && (typeof virtualUserId !== 'string' || !virtualUserId || /[\s\x00-\x1f\x7f]/.test(virtualUserId)))
    throw new TypeError('virtualUserId must be a nonempty header value');
  const scope: Scope = {
    region: region as Region, virtualUserId,
    memory: options.memory ?? true, recipes: options.recipes ?? true,
    learning: options.learning ?? true, beforeLearn: options.beforeLearn,
    execute: (create, args) => create(...args),
  };
  const wrap = (target: any, path: string[], activeScope: Scope = scope): any => new Proxy(target, {
    get(obj, key) {
      if (!path.length && key === COSENS_SCOPE) return activeScope;
      const value = Reflect.get(obj, key, obj);
      if (!path.length && key === 'withOptions' && typeof value === 'function')
        return (...args: any[]) => wrap(value.apply(obj, args), [], { ...activeScope });
      const next = [...path, String(key)];
      if (next.join('.') === 'responses' || next.join('.') === 'chat' || next.join('.') === 'chat.completions')
        return value == null ? value : wrap(value, next, activeScope);
      if ((key === 'create' || key === 'stream') && (path.join('.') === 'responses' || path.join('.') === 'chat.completions'))
        return (...args: any[]) => activeScope.execute(value.bind(obj), args, parseTurn(args[0] ?? {}));
      return typeof value === 'function' ? value.bind(obj) : value;
    },
  });
  return wrap(client, []);
}
