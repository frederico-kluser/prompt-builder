// SHIM: fonte única em `src/engine/judgeSpec/` — definição versionada do juiz
// (`judge-spec@1`): builtin@1, validação zod PT-BR, hash e derivação do
// veredito. O MESMO módulo puro roda no Node e na SPA. Classificado em
// test/engine-sync.test.ts. NÃO edite uma cópia.
export * from '../../../src/engine/judgeSpec/index.js';
