/**
 * Writes model/files.sha256: every file of the configured model version that will be used, with its
 * hash. Python code that comes with a model is left out, so it can never run.
 */
import { createHash } from 'node:crypto';
import { writeFileSync } from 'node:fs';
import * as path from 'node:path';
import { config } from '../lib/config';

const { repository, revision } = config.model;
const get = async (url: string) => {
  const response = await fetch(`https://huggingface.co/${url}`);
  if (!response.ok) throw new Error(`${url}: ${response.status}`);
  return response;
};

async function main() {
  type File = { rfilename: string; lfs?: { sha256: string } };
  const { siblings } = (await (await get(`api/models/${repository}/revision/${revision}?blobs=true`)).json()) as { siblings: File[] };
  const used = siblings.filter(({ rfilename: name }) => /\.(safetensors|json|jinja|txt|model)$/.test(name));
  const lines = await Promise.all(
    used.map(async ({ rfilename: name, lfs }) => {
      const hash = async () =>
        createHash('sha256').update(Buffer.from(await (await get(`${repository}/resolve/${revision}/${name}`)).arrayBuffer())).digest('hex');
      return `${lfs?.sha256 ?? (await hash())}  ${name}\n`;
    }),
  );
  writeFileSync(path.join(__dirname, '..', 'model', 'files.sha256'), lines.join(''));
  console.log(`Pinned ${lines.length} files of ${repository}`);
}
void main();
