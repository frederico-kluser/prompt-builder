// SHIM (D3): sidecar de runs grandes — fonte única em `src/engine/runSidecar.ts`
// (formato `run-responses@1`, strip/reidratação, hashes e validação). O seam de
// armazenamento fica em `web/src/engine/storage.ts` (IndexedDB v5, store
// `runResponses`), espelho do arquivo append-only de `src/storage.ts`.
// Classificado em test/engine-sync.test.ts.
export * from '../../../src/engine/runSidecar.js';
