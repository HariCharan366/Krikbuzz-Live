import fs from 'node:fs/promises';
import path from 'node:path';
import { generateCommentaryBatch } from '../src/ai/commentary.js';
import { defaultLlmClient } from '../src/ai/llm.js';
import { closePool } from '../src/db/pool.js';
import { getAllScripts, scriptDeliveryToBallInput } from '../src/engine/scripts.js';

async function main() {
  const args = process.argv.slice(2);
  const scriptArg = args.find((a) => a.startsWith('--script='))?.split('=')[1] ?? 'script-01';
  const batchesArg = Number(args.find((a) => a.startsWith('--batches='))?.split('=')[1] ?? '1');

  const scripts = getAllScripts().filter((s) => scriptArg === 'all' || s.id === scriptArg);
  if (scripts.length === 0) {
    throw new Error(`No script matched "${scriptArg}"`);
  }

  const outPath = path.resolve(process.cwd(), 'src/ai/seedCommentary.json');
  let existing: Array<{ scriptId: string; ballKey: string; commentary: string }> = [];
  try {
    existing = JSON.parse(await fs.readFile(outPath, 'utf8'));
  } catch {
    existing = [];
  }
  const existingKeys = new Set(existing.map((e) => `${e.scriptId}::${e.ballKey}`));

  let batchesUsed = 0;
  for (const script of scripts) {
    for (let i = 0; i < script.deliveries.length && batchesUsed < batchesArg; i += 25) {
      const slice = script.deliveries
        .slice(i, i + 25)
        .filter((d) => !existingKeys.has(`${script.id}::${d.ballKey}`));
      if (slice.length === 0) continue;

      const inputs = slice.map((d, idx) =>
        scriptDeliveryToBallInput('demo', 1, i + idx + 1, script.id, d),
      );
      const generated = await generateCommentaryBatch(inputs, defaultLlmClient);
      for (const item of generated) {
        existingKeys.add(`${item.scriptId}::${item.ballKey}`);
        existing.push(item);
      }
      batchesUsed += 1;
      console.log(`[pregen] ${script.id} batch ${batchesUsed}: stored ${generated.length} lines`);
    }
  }

  await fs.writeFile(outPath, JSON.stringify(existing, null, 2) + '\n', 'utf8');
  console.log(`[pregen] Saved ${existing.length} total cached commentary lines to ${outPath}`);
  await closePool();
}

main().catch(async (err) => {
  console.error('[pregen] Failed:', err);
  await closePool();
  process.exit(1);
});
