// SHIM do juiz de decisão (modelo de decisão como juiz): fonte única em
// `src/decisionJudge.ts` — o mesmo mapping de células, bandas e cascata roda no
// Node e na SPA (o endpoint de decisões tem CORS aberto). Classificado em
// test/engine-sync.test.ts.
export * from '../../../src/decisionJudge.js';
