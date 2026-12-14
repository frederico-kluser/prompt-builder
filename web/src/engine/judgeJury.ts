// SHIM: fonte única em `src/engine/judgeJury.ts` — J6 (júri de modelos de
// decisão: contrato do painel/agregação, filtro LGPD dos membros, perfis de
// limite de perguntas e `aggregateJury`). O MESMO módulo puro roda no Node e na
// SPA. Classificado em test/engine-sync.test.ts. NÃO edite uma cópia.
export * from '../../../src/engine/judgeJury.js';
