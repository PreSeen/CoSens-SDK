import { CloudClient, RSIClient } from '../src/rsi/index.ts';

export function cloudRegionOptions() {
  new CloudClient({ region: 'US' });
  new RSIClient({ mode: 'cloud', region: 'CN' });

  // @ts-expect-error Cloud options use region for gateway selection.
  new CloudClient({ base_url: 'https://gateway.example' });
  // @ts-expect-error RSIClient selects the cloud gateway with region.
  new RSIClient({ mode: 'cloud', base_url: 'https://gateway.example' });
  // @ts-expect-error The gateway mapping supports CN and US.
  new RSIClient({ mode: 'cloud', region: 'EU' });
  // @ts-expect-error Region applies to cloud clients.
  new RSIClient({ data_dir: 'test', region: 'US' });
}
