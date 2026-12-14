// J3 — definição versionada do juiz de decisão: barrel puro (sem Node, sem
// disco, sem rede). É o que o shim `web/src/engine/judgeSpec.ts` re-exporta.

export * from './types.js';
export * from './builtin.js';
export * from './hash.js';
export * from './templates.js';
export * from './validate.js';
export * from './derive.js';
export * from './policies.js';
