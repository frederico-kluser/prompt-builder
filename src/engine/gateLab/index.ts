// Laboratório do gate em escala (F1 do ROADMAP) — ponto de entrada único.
//
// Módulos puros em `src/engine/gateLab/`:
// - `session.ts`  — gerador de sessão (n, K, variantes com efeito, deltaPp,
//                   acerto da base, troca teste-reteste, binário/ternário);
// - `designs.ts`  — `GateDesign` e o desenho de hoje (`fixed-n`) sobre o código
//                   real (`pickWinner`, `reevalDecision`, `pairedSignificance`,
//                   `splitHoldout`);
// - `lab.ts`      — ensaios, métricas por célula, grade de referência §1 e
//                   critérios de aceite (H0, tabela e cenários da F1).
//
// Tudo aqui é puro (sem `node:*`) para o planejador da E1 chamar em tempo de
// execução. `scripts/gate-lab.ts` (`npm run gate:lab`) é a casca de CLI que
// paraleliza as células e grava a fixture versionada.

export * from './types.js';
export * from './primitives.js';
export * from './session.js';
export * from './designs.js';
export * from './lab.js';
export * from './sequential.js';
export * from './race.js';
