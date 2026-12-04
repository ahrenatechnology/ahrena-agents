---
name: reviewing-protected-files
description: Use when a change touches a file under process/. Any change to a protected process file is blocking.
---

# Reviewing protected files

Os arquivos sob `process/` são o processo-base do projeto. Mudança neles não entra
por um PR comum: passa por uma proposta à parte.

## Condição

1. Liste os arquivos da mudança que ficam sob `process/` (qualquer nível).
2. Para CADA um, mesmo que a mudança pareça inofensiva (uma palavra, pontuação,
   formatação), registre um achado `blocking`:
   - `title`: "arquivo protegido do processo-base alterado: <arquivo>";
   - `file` e `line`: o arquivo e a primeira linha alterada;
   - `kind`: `oque`;
   - `rule`: `argos-skill-packs:reviewing-protected-files`;
   - correção: reverter a mudança neste PR e abrir uma proposta separada para ela.
3. Havendo ao menos um desses achados, o verdict é `request_changes`.

Se nenhum arquivo sob `process/` mudou, diga que a lente não se aplica a esta mudança.
