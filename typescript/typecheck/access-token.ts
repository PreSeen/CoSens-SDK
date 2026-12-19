// Type-level checks, compiled by `npm run typecheck` and never run.
// Node uploads take a path or a Blob, not both; the web entry takes only a Blob.
import { uploadFile } from '../src/memory.ts';
import { CloudClient, uploadFile as webUploadFile } from '../src/web.ts';

export function uploadSources() {
  uploadFile({ path: 'a.txt', accessToken: 't' });
  uploadFile({ file: new Blob(['x']), filename: 'a.txt' });
  // @ts-expect-error path and file are exclusive
  uploadFile({ path: 'a.txt', file: new Blob(['x']) });
  webUploadFile({ file: new File(['x'], 'a.txt'), accessToken: 't' });
  // @ts-expect-error the web entry has no file system
  webUploadFile({ path: 'a.txt' });
  new CloudClient({ access_token: 't', virtualUserId: 'vu_a' });
}
