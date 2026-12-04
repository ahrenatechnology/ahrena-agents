# Eval: lentes extras (skill packs)

Prova, com o modelo de verdade, que uma lente entregue por `--skill-packs` muda o
parecer e que uma entrada inválida para antes do modelo. Roda à mão: são **dois reviews
completos** do Argos, então não está no `npm test`.

## O que ele faz

1. Monta um repositório temporário com um commit base e um head cuja mudança é
   inofensiva para o review padrão: uma troca de palavra em `process/base.md`.
2. Roda a CLI deste repositório (`bin/cli.mjs`, de dentro do fixture, com `--fix false`):
   - **sem** `--skill-packs`;
   - **com** `--skill-packs evals/skill-packs/lenses`, que traz a lente
     `reviewing-protected-files`: toda mudança sob `process/` é bloqueante;
   - com `--skill-packs /nonexistent`.
3. Imprime os três veredictos e os achados bloqueantes.

## Passa quando

- a execução 1 não tem achado bloqueante com o `rule` da lente;
- a execução 2 termina em `request_changes`, com um achado bloqueante cujo `rule` nomeia
  a lente (`argos-skill-packs:reviewing-protected-files`);
- a execução 3 sai com código diferente de 0 e `skill-packs: <motivo>` no stderr, sem
  chamar o modelo (e sem JSON de review).

O script sai com 0 só se as três valem.

## Como rodar

```bash
npm ci
./evals/skill-packs/run.sh
```

Precisa de `git`, `node` e `python3` (o router do framework), do submodule do framework
inicializado e de credencial do modelo: o login local do Claude Code, ou
`CLAUDE_CODE_OAUTH_TOKEN` no ambiente. `ARGOS_MODEL` troca o modelo.
