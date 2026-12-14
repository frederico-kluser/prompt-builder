// Regenera os JSONs das fixtures H1–H9, os `params/*.json` e o manifest a
// partir das receitas de `hypotheses.ts` (J4). Rode com:
//   npx tsx test/fixtures/judge-specs/regenerate.ts
// Os testes comparam os arquivos com as receitas — este script só evita editar
// JSON à mão. Não toca rede/LLM.

import { mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { validateJudgeSpec } from '../../../src/engine/judgeSpec/index.js';
import { FIXTURES_DIR, HYPOTHESES, buildManifest, type HypothesisKey } from './hypotheses.js';

for (const h of HYPOTHESES) {
  const built = h.build();
  const v = validateJudgeSpec(built.spec);
  if (!v.ok) throw new Error(`${h.key} (${h.file}): ${v.error}`);
  writeFileSync(path.join(FIXTURES_DIR, h.file), `${JSON.stringify(v.spec, null, 2)}\n`);
  console.log(`${h.key} → ${h.file} (${built.spec.verdict.form})`);
}
writeFileSync(path.join(FIXTURES_DIR, 'manifest.json'), `${JSON.stringify(buildManifest(), null, 2)}\n`);

// Params prontos para `judge spec derive --params` (o banco da H8 é relativo ao
// diretório do arquivo de params, por isso `../h8-bank`).
const PARAMS_FILES: Partial<Record<HypothesisKey, string>> = {
  H1: 'params/h1.json',
  H3: 'params/h3.json',
  H4: 'params/h4.json',
  H7: 'params/h7.json',
  H8: 'params/h8.json',
};
mkdirSync(path.join(FIXTURES_DIR, 'params'), { recursive: true });
for (const h of HYPOTHESES) {
  const file = PARAMS_FILES[h.key];
  if (!file) continue;
  const payload =
    h.key === 'H8'
      ? { add_examples: { perSlot: 1, seed: 1, bank: '../h8-bank' } }
      : JSON.parse(JSON.stringify(h.params));
  writeFileSync(path.join(FIXTURES_DIR, file), `${JSON.stringify(payload, null, 2)}\n`);
  console.log(`${h.key} → ${file}`);
}
console.log('manifest.json e params/*.json atualizados');
