import { CloudClient, RSIClient } from '../src/rsi/index.ts';

export function cloudRegionOptions() {
  new CloudClient({ region: 'US' });
  new CloudClient({ region: 'CN-dev' });
  new RSIClient({ mode: 'cloud', region: 'CN' });
  new RSIClient({ mode: 'cloud', region: 'CN-dev' });
  new RSIClient({ data_dir: 'test', region: 'US' });
  new RSIClient({
    data_dir: 'test', region: 'CN-dev', model_id: 'model', api_key: 'key', base_url: 'https://model.example',
  });

  // @ts-expect-error Cloud options use region for gateway selection.
  new CloudClient({ base_url: 'https://gateway.example' });
  // @ts-expect-error RSIClient selects the cloud gateway with region.
  new RSIClient({ mode: 'cloud', base_url: 'https://gateway.example' });
  // @ts-expect-error Only configured regions are accepted.
  new RSIClient({ mode: 'cloud', region: 'EU' });
  // @ts-expect-error Region names are case-sensitive.
  new CloudClient({ region: 'cn-dev' });
  // @ts-expect-error Local clients use the same case-sensitive regions.
  new RSIClient({ data_dir: 'test', region: 'cn-dev' });
}
