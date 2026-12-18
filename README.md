# ahrena-agents

**Stack de agentes de desenvolvimento da Ahrena** — um squad de agentes que
trabalham dentro do seu pipeline de entrega, cada um assumindo uma etapa do ciclo
de desenvolvimento. Serve a qualquer time que precisa escalar seu pipeline de
desenvolvimento sem escalar o time na mesma proporção: o trabalho que antes
dependia de uma pessoa sênior em cada etapa passa a rodar de forma consistente, em
toda entrega, sem gargalo humano.

O **primeiro agente do squad** é o **Argos**, de code review. Estudos apontam que
times gastam de 3 a 6 horas por semana, por desenvolvedor, em code review: um
estudo de 2024 reporta **3,2 h/semana no Google** e **6,4 h/semana em projetos
open source** ([Automated Code Review In Practice](https://arxiv.org/html/2412.18531v2)),
e a [Codacy](https://blog.codacy.com/10-facts-about-code-reviews-and-quality)
aponta ~5 h.
E, mesmo com essas horas investidas, uma revisão frágil ou inconsistente deixa
passar código que sai caro depois: um estudo de 2022 com 39 bases de produção
mostrou que código de baixa qualidade concentra **15× mais defeitos** e exige
**124% mais tempo** para resolver cada problema
([Tornhill & Borg](https://arxiv.org/pdf/2203.04374)). O Argos assume esse
trabalho: a cada pull request, avalia o código contra um conjunto de regras de
engenharia — por padrão as do
[`ahrena-framework`](https://github.com/ahrenatechnology/ahrena-framework) — e
devolve um parecer com o mesmo critério, aplicado da mesma forma, em toda entrega.

O Argos revisa **como o código foi escrito**: é uma análise de leitura, que não
sobe a aplicação, não builda imagem nem roda testes — isso continua sendo papel do
pipeline, e a review apenas consome esses resultados. Ele opera em **modo
read-only** (lê e julga, nunca altera o código) e herda prompts e regras direto do
framework, mantendo uma única fonte de verdade entre todos os agentes.

### O que o Argos revisa — quatro pilares

As lentes vêm do [`ahrena-framework`](https://github.com/ahrenatechnology/ahrena-framework)
e um roteador seleciona, por PR, só as que os arquivos tocados pedem. Cada achado
cita **arquivo, linha e condição**:

- **Quality** — fundamentos de engenharia (SOLID, KISS, YAGNI, clean code, DDD,
  fronteiras de módulo) e o que é específico da linguagem (TypeScript, Python, Go,
  Rust).
- **Security** — seis disciplinas: segredos, cadeia de suprimentos, input não
  confiável, controle de acesso, dado sensível e uso de modelos/agentes.
- **Reliability** — I/O sem timeout, retry sem backoff ou limite, efeito não
  idempotente em caminho que repete (retry/webhook), erro engolido, vazamento de
  recurso, dependência sem degradação graciosa e migration destrutiva sem reversão.
- **Observability** — falha sem log acionável, operação crítica sem métrica ou
  evento, log sem contexto (o quê/onde) e borda de serviço sem id de correlação —
  e **nunca** sugere logar dado sensível (cruza com a lente de dado sensível).

Orquestração em LangGraph + Claude Agent SDK.

## Pré-requisito: token do Claude

```bash
claude setup-token        # gera um token OAuth de longa duração
```
Guarde o valor em `CLAUDE_CODE_OAUTH_TOKEN` (ou use `ANTHROPIC_API_KEY`).

---

## Três formas de rodar

Todas chamam o mesmo núcleo com os mesmos argumentos:
`--pr <n> --changed <base>...<head>`.

### 1. npx (pacote publicado)

Pacote no GitHub Packages: `@ahrenatechnology/ahrena-agents`. O framework já vai
**baked** no pacote (sem submodule). O GitHub Packages npm exige autenticação para
instalar (mesmo público), então configure o registry do escopo uma vez:

```bash
# ~/.npmrc
@ahrenatechnology:registry=https://npm.pkg.github.com
//npm.pkg.github.com/:_authToken=<github-token-com-read:packages>
```
```bash
export CLAUDE_CODE_OAUTH_TOKEN="<seu-token-claude>"
npx @ahrenatechnology/ahrena-agents --pr 1 --changed "origin/main...HEAD"
```

Ou a partir de um clone (dev), com o framework via submodule:
```bash
git clone --recurse-submodules https://github.com/ahrenatechnology/ahrena-agents
cd ahrena-agents && npm install
npx ahrena-review --pr 1 --changed "origin/main...HEAD"
```

### 2. Nuvem, com Docker (imagem self-contained)

A imagem leva Node, as deps e o framework **baked** (pinado) — o host não precisa
de nada além de Docker.

```bash
# build
docker build -t ghcr.io/ahrenatechnology/ahrena-agents:v1 .

# rodar contra um checkout (montado em /repo)
docker run --rm \
  -e CLAUDE_CODE_OAUTH_TOKEN="$CLAUDE_CODE_OAUTH_TOKEN" \
  -v "$PWD:/repo" -w /repo \
  ghcr.io/ahrenatechnology/ahrena-agents:v1 \
  --pr 1 --changed "origin/main...HEAD"

# publicar (para rodar como job/function na nuvem: Cloud Run Job, ECS, Lambda-container…)
docker push ghcr.io/ahrenatechnology/ahrena-agents:v1
```

Na nuvem, é um **job run-to-completion**: recebe o token por env e os SHAs por
argumento, revisa e sai.

### 3. Pipeline, com GitHub Action

No repositório do cliente, um workflow de 3 linhas úteis:

```yaml
name: Code Review
on: pull_request
jobs:
  review:
    runs-on: ubuntu-latest
    permissions:
      contents: read
      pull-requests: write
      checks: read # o resultado do CI, que o Argos lê antes de revisar
      statuses: read
    steps:
      - uses: actions/checkout@v4
        with:
          fetch-depth: 0 # precisa de base e head para o diff
      - uses: ahrenatechnology/ahrena-agents@v1
        with:
          claude-token: ${{ secrets.CLAUDE_CODE_OAUTH_TOKEN }}
```

A Action ([`action.yml`](action.yml)) é um wrapper Docker que roda a imagem
publicada e deriva `--pr`/`--changed` do contexto do PR. O cliente só precisa do
secret `CLAUDE_CODE_OAUTH_TOKEN`.

> A Action aponta para `ghcr.io/ahrenatechnology/ahrena-agents:v1` — **a imagem
> precisa estar publicada** (passo 2) e o pacote acessível para o cliente puxar.

---

## Configuração

### Credenciais (obrigatórias)

| Variável | Onde | O quê |
|---|---|---|
| `CLAUDE_CODE_OAUTH_TOKEN` | env / Action `claude-token` | token do Claude Code (ou `ANTHROPIC_API_KEY`). **Sempre.** |
| `CLOUDFLARE_ACCOUNT_ID` | env / Action `cloudflare-account-id` | account id da Cloudflare — **para o Decisor (Clef)** |
| `CLOUDFLARE_API_TOKEN` | env / Action `cloudflare-api-token` | API token da Cloudflare, escopo **Workers AI** — para o Decisor |
| `GH_TOKEN` | no CI (automático na Action) | token do GitHub, usado pelo `gh` |

> Sem as credenciais da Cloudflare o Argos ainda revisa, e o Decisor responde
> `hold_for_human`. Desde a #19 isso é só informação: o Decisor não segura o merge.

### Parâmetros ajustáveis

Todo valor/intervalo tem **default da plataforma** (o valor que a gente já
testou) e pode ser **sobrescrito** pelo cliente. **Precedência:** flag de CLI →
variável de ambiente → default. Na GitHub Action, cada um é um `input`.

| Flag (CLI/npx) | Env (CI/Docker) | Action input | Default | O que controla |
|---|---|---|---|---|
| `--model` | `ARGOS_MODEL` | `argos-model` | `claude-opus-4-8` | modelo do **Argos** (quem revisa) |
| `--decisor-provider` | `DECISOR_PROVIDER` | `decisor-provider` | `cloudflare` | onde o **Decisor** roda: `cloudflare` (Clef nativo) ou `bedrock` (AWS) |
| `--clef-model` | `CLEF_MODEL` | `clef-model` | `clef-2` | modelo do Decisor **no Cloudflare**; `clef` volta ao modelo anterior |
| `--clef-shadow-model` | `CLEF_SHADOW_MODEL` | `clef-shadow-model` | — | modelo **em sombra** (provider `cloudflare`): recebe as mesmas perguntas sobre o mesmo dossiê, só registra; nunca decide |
| `--bedrock-model` | `BEDROCK_MODEL` | `bedrock-model` | — | id do modelo **no Bedrock** (quando `decisor-provider=bedrock`) |
| `--auto-merge-min` | `DECISOR_AUTO_MERGE_MIN` | `auto-merge-min` | `0.85` | prob. **mínima** de `auto_merge` p/ fechar sozinho (0–1) |
| `--regression-max` | `DECISOR_REGRESSION_MAX` | `regression-max` | `0.15` | prob. **máxima** de regressão tolerada (0–1) |
| `--checks` | `ARGOS_CHECKS_FILE` | `checks-file` | — | arquivo JSON com o resultado das **checagens determinísticas** (um array de `{name, conclusion}`, ou o `toJSON(needs)` de um workflow). Dado, vence a leitura pela API |
| `--checks-wait` | `ARGOS_CHECKS_WAIT` | `checks-wait` | `900` no Actions, `0` fora | segundos que o Argos **espera as outras checagens** do commit terminarem antes de revisar |
| `--checks-exclude` | `ARGOS_CHECKS_EXCLUDE` | `checks-exclude` | — | regex dos nomes de checagens a ignorar (as da própria execução do Argos já saem sozinhas) |
| `--skill-packs` | `ARGOS_SKILL_PACKS` | `skill-packs` | — | **lentes extras** (pastas de skills, separadas por vírgula ou quebra de linha) que rodam além das do router. Falha fechada. Só de fonte confiável: ver [Lentes extras](#lentes-extras-skill-packs) |

Os dois limiares de probabilidade são **presos em [0,1]**; valor vazio ou
inválido cai no default. Eles mudam só o que o Decisor informa no parecer: o
merge não depende dele (#19).

**Exemplos**

```bash
# CLI: afrouxa o gate e volta ao Clef anterior
ahrena-review --pr 12 --changed "origin/main...HEAD" \
  --clef-model clef --auto-merge-min 0.80
```

```yaml
# GitHub Action: só os inputs que você quer mudar; o resto fica no default
- uses: ahrenatechnology/ahrena-agents@v1
  with:
    claude-token: ${{ secrets.CLAUDE_CODE_OAUTH_TOKEN }}
    cloudflare-account-id: ${{ vars.CLOUDFLARE_ACCOUNT_ID }}
    cloudflare-api-token: ${{ secrets.CLOUDFLARE_API_TOKEN }}
    auto-merge-min: "0.90"   # o Decisor informa com um corte mais conservador
```

Forma completa da CLI:

```
ahrena-review --pr <n> [--changed <base>...<head>]
  [--model <id>] [--decisor-provider cloudflare|bedrock]
  [--clef-model <id>] [--clef-shadow-model <id>] [--bedrock-model <id>]
  [--auto-merge-min <0–1>] [--regression-max <0–1>]
  [--skill-packs <caminho>[,<caminho>…]]
```

### Lentes extras (skill packs)

O router escolhe as lentes pelo que mudou. Quem chama o Argos pode somar lentes
próprias (uma regra de processo, um padrão do time) com `--skill-packs`: elas rodam
**todas**, sobre as selecionadas, e não passam pelo router.

**O contrato.** Cada entrada é um caminho para:

- uma **skill**: uma pasta com `SKILL.md`; ou
- uma **pasta de skills**: as subpastas diretas que têm `SKILL.md` são as skills.

O `SKILL.md` começa com frontmatter YAML com `name` e `description`:

```
minha-pasta/
  reviewing-protected-files/
    SKILL.md        # ---\nname: reviewing-protected-files\ndescription: ...\n---\n corpo
    references/...  # opcional; vai junto na cópia
```

O Argos copia as skills (sem seguir link) para um plugin local temporário,
`argos-skill-packs`, e cada lente aparece como `argos-skill-packs:<name>`. Os achados
dela entram na lista com o `rule` igual a esse nome, e um achado bloqueante de uma
lente extra é bloqueante: o verdict acompanha. O Erodos não recebe as lentes extras.

**Falha fechada.** Uma entrada inválida para a execução com `skill-packs: <motivo>` no
stderr e saída 1, antes de qualquer chamada ao modelo. Nunca degrada para `comment`.
O motivo nomeia a entrada. Os casos:

- a entrada não existe, ou não é um diretório;
- nenhuma skill encontrada;
- `SKILL.md` sem frontmatter com `name` e `description`;
- qualquer **link simbólico** dentro de uma skill (ou a entrada, ou uma subpasta da
  pasta de skills, sendo um link): nada é seguido, nem um link para `/proc`;
- dois skills com o mesmo `name`, entre todas as entradas;
- `name` fora de `^[a-z0-9][a-z0-9-]*$`;
- frontmatter com a chave `allowed-tools` ou `hooks` no nível de cima: uma lente extra
  não declara ferramentas nem hooks.

**Segurança: use só skills de uma fonte confiável.** Passe skills lidas da **base do
PR** (a branch de destino), nunca do checkout do head. Uma lente é o que julga o PR:
se ela vem do head, o PR pode reescrever a lente que o julga e se aprovar. Caminho
relativo resolve contra o checkout revisado (`--repo-path`, que é o head), então no CI
use caminhos **absolutos** de uma cópia da base (por exemplo, um `git worktree` ou um
`actions/checkout` da base num diretório à parte).

```bash
# CLI
ahrena-review --pr 12 --changed "origin/main...HEAD" --skill-packs /srv/lentes/base

# Docker: monte as lentes somente leitura e passe o caminho absoluto dentro do contêiner
docker run --rm \
  -e CLAUDE_CODE_OAUTH_TOKEN="$CLAUDE_CODE_OAUTH_TOKEN" \
  -v "$PWD:/repo" -w /repo \
  -v "/caminho/da/base/lentes:/lentes:ro" \
  ghcr.io/ahrenatechnology/ahrena-agents:v1 \
  --pr 12 --changed "origin/main...HEAD" --skill-packs /lentes
```

```yaml
# GitHub Action: o head na raiz (com o histórico), a base do PR numa subpasta
- uses: actions/checkout@v4
  with:
    fetch-depth: 0 # precisa de base e head para o diff
- uses: actions/checkout@v4
  with:
    ref: ${{ github.event.pull_request.base.sha }}
    path: .argos-base
- uses: ahrenatechnology/ahrena-agents@v1
  with:
    claude-token: ${{ secrets.CLAUDE_CODE_OAUTH_TOKEN }}
    # <pasta-das-lentes>: onde as lentes ficam no repositório (as subpastas com SKILL.md)
    skill-packs: /github/workspace/.argos-base/<pasta-das-lentes>
```

A action roda em Docker: dentro do contêiner o workspace é `/github/workspace`, então
`${{ github.workspace }}` (o caminho do runner) não existe lá. Por isso o caminho é
absoluto a partir de `/github/workspace`. O head fica na raiz, como no exemplo da
action acima, e a base numa subpasta; as lentes vêm da base, que o PR não altera.

### Clef 2 e a comparação em sombra

O Decisor pergunta ao `@cf/cloudflare/clef-2` por padrão (`model: "clef-2"` no
corpo). A API é a mesma do `clef`, com as mesmas perguntas, o mesmo formato de
resposta e os mesmos limiares (0,85 / 0,15). A linha de decisão diz qual modelo
respondeu:

```
hold_for_human: modelo=clef-2, risco=low, auto_merge=0.78, regressão=0.08
```

**Voltar ao Clef anterior não pede release:** `CLEF_MODEL=clef` (ou
`--clef-model clef`, ou o input `clef-model: clef`).

**Sombra.** Com `CLEF_SHADOW_MODEL` (ou `--clef-shadow-model`, ou o input
`clef-shadow-model`), por exemplo `clef`, o Decisor pergunta também ao modelo em
sombra, em paralelo, as mesmas perguntas sobre o mesmo dossiê. Só a resposta do
modelo principal vira `decision`. Uma falha da sombra é registrada e não muda a
decisão. A sombra só vale com o provider `cloudflare`.

Cada chamada de modelo escreve **uma linha no stderr**, com o prefixo fixo
`decisor-sample` e um JSON de uma linha:

```
decisor-sample {"role":"primary","model":"clef-2","action":"hold_for_human","p_auto_merge":0.83,"p_regression":0.08,"risk":"low","latency_ms":812,"input_tokens":1700,"output_tokens":40,"pr":123}
```

Na falha, a linha leva campos fechados no lugar das probabilidades: `error_type`
(`envelope_failure`, `missing_credentials`, `timeout`, `connection`, `http` ou
`unknown`), `error_name` (a classe do erro, só `[A-Za-z0-9_]` e até 40 caracteres,
ausente quando não há; nunca a mensagem), `status` (HTTP, quando o erro tem um) e
`cf_error_code` (código numérico do envelope, quando há). O texto do erro do provedor nunca vai ao log nem à decisão
(`hold_for_human: Decisor indisponível (<error_type>)`). Um modelo informado como ARN
(`arn:...`) é registrado só pelo último segmento, para o id da conta AWS não ir ao
log nem ao comentário do PR. A linha nunca leva o
dossiê, URL, token nem account id, então o relatório de
comparação sai de `gh run view --log | grep decisor-sample`.

### Provider do Decisor: Cloudflare ou Bedrock

O Decisor é **multi-provedor** — o produto roda onde o cliente tem infra:

- **`cloudflare`** (default): usa o **Clef** nativo (Workers AI), o modelo de
  decisão calibrado. Mais barato e sem infra própria. Credenciais:
  `CLOUDFLARE_ACCOUNT_ID` + `CLOUDFLARE_API_TOKEN`.
- **`bedrock`**: para quem quer tudo na **AWS** (ex.: um cliente que já usa
  Bedrock). Como o Bedrock **não** tem o Clef nativo, o Decisor usa um **modelo
  on-demand** do Bedrock (Converse API) e pede a decisão em JSON — é o caminho
  **mais barato na AWS** (paga por chamada, sem GPU ligada parada). É uma
  **aproximação** do Clef (não as probabilidades calibradas), adequada a volume
  baixo + calibragem manual. Auth: cadeia padrão da AWS (`AWS_REGION` +
  credenciais por env/role — OIDC no job é o recomendado). `decide()` e o resto
  do fluxo **não mudam**: o adapter devolve a mesma forma de respostas.

```yaml
# Action no Bedrock (credenciais via OIDC/configure-aws-credentials no job)
- uses: ahrenatechnology/ahrena-agents@v1
  with:
    claude-token: ${{ secrets.CLAUDE_CODE_OAUTH_TOKEN }}
    decisor-provider: "bedrock"
    bedrock-model: "<id-do-modelo-no-bedrock>"
    aws-region: "us-east-1"
```

---

## As checagens determinísticas vêm antes

O Argos revisa **depois** das checagens determinísticas do pipeline (testes, lint, tipos, build), e lê o
resultado delas: o que um script já decidiu não vira opinião.

```
checagens do CI ──► Argos (lê o PR sabendo o que passou e o que quebrou) ──► pré-gate ──► Erodos | Decisor
```

- **De onde vêm.** Dentro do GitHub Actions, o runtime lê sozinho, pela API, os *check runs* e os
  *commit statuses* do commit do PR: qualquer CI que publique no GitHub, sem saber o nome de nenhum job.
  Espera elas terminarem até `checks-wait`. Fora do GitHub, ou para escolher o que entra, passe um
  arquivo com `--checks`.
- **No Argos.** Entram no prompt como fatos: uma checagem vermelha vira um achado `blocking` com o nome
  dela, o Argos não contradiz nem repete o que uma checagem decidiu, e julga os testes sabendo o que elas
  provaram.
- **No pré-gate.** Com uma checagem vermelha, o parecer nunca libera: o Erodos corrige o que é mecânico, e o
  PR fica segurado, seja qual for o parecer.
- **No Clef.** O dossiê leva a contagem (quantas verdes, quais vermelhas).
- **No comentário.** Uma linha com o resultado, e cada vermelha (ou sem terminar no prazo) com o link.

Sem checagens (nenhuma publicada, sem token, erro na leitura), o Argos revisa como antes, e o comentário
diz que o parecer não considera o CI.

A Action precisa ler os checks do repositório: dê ao job `checks: read` (e `statuses: read`, quando o CI
reporta por status).

## A sequência do orquestrador

O runtime conduz a review na ordem do orquestrador do plugin `code-review` (`ahrena-engineering-code-review:argos`,
chamado pelo nome qualificado, para não carregar o `argos` do plugin `quality`):

```
router (script) ──► Argos (lentes + síntese) ──► pré-gate ──► Decisor (só informa) ──► parecer
                                                     └──────► Erodos (correção) ──► commit ──► CI de novo ──► Argos
```

1. **Router, por script.** O nó `router` roda o `route-review.py` do framework sobre `base...head`: as lentes
   que rodam são as que a tabela de rotas selecionou, as mesmas em toda execução sobre o mesmo diff. O Argos
   recebe a seleção e diz quais lentes não foram selecionadas. Se o router não roda, o Argos roteia lendo, e o
   comentário diz isso.
2. **Detectores, por script.** Para cada rota que liga um detector (`python-structure`, `python-comments`,
   `backstage-language`), o nó roda o detector report-only sobre os arquivos que dispararam a rota. O que eles
   levantam é candidato: o Argos passa cada um pelo limite da regra e lista os que ficam.
3. **Execução restrita.** As condições que precisam rodar algo só rodam com os comandos que o projeto declara
   em `exec-commands` (ex.: `make test-unit;make test-contract`), e só num PR do mesmo repositório: num fork,
   rodar o build seria rodar o código do autor. O agente recebe uma permissão por comando, por prefixo, e nenhum
   shell aberto. Sem comando declarado, ou num fork, cada condição dessas vira um achado `unchecked`.
4. **Síntese e veredito**, pelo Argos, como antes.
5. **Correção.** Com `fix: true`, o Erodos (`ahrena-engineering-quality:erodos`) aplica os achados mecânicos
   (`kind: como`) no head do PR, e o runtime grava um commit com o trailer `Ahrena-Fix-Round: N` e o empurra
   para a branch do PR. A nova revisão é a do CI desse commit: as checagens rodam de novo e o Argos revisa o que
   o Erodos escreveu, nunca a própria edição. O trailer conta as rodadas. Dois caminhos chegam aqui:
   - **um `approve` sem bloqueante, com warnings:** uma rodada só. Depois dela, ou quando não há nada mecânico,
     o head andou, é um fork ou não há push token, o parecer segue `approve`, os warnings que sobraram ficam
     nele (quem chama os abre como follow-ups), e a linha `**Erodos:**` do comentário diz por quê;
   - **um bloqueante, uma checagem vermelha ou `request_changes`:** até `max-rounds` (default 2), e o parecer
     sai `request_changes`. No limite, fica para uma pessoa.
6. **Decisão de merge**, pelo parecer: um `approve` sem bloqueante e com uma decisão que não começa com
   `fixed:` libera, e quem chama liga o auto-merge. Um `fixed:` quer dizer que o Erodos empurrou um commit: esse
   parecer não libera nada, e quem decide é a revisão do commit novo. A resposta do Decisor (o Clef) vai no
   comentário como informação e não segura o merge (#19).

Para o loop fechar, o commit do Erodos precisa disparar o CI: um push com o `GITHUB_TOKEN` não dispara workflows.
O Erodos só empurra com o `push-token`, o token de um GitHub App com escrita no conteúdo, e nunca cai para o
`GITHUB_TOKEN`. Quem chama não deve cancelar o run em andamento quando o push é do app: com `cancel-in-progress`,
o run que fez o commit seria cancelado.

O commit e o push do Erodos rodam sem hooks e sem a configuração global do git, e nada é empurrado quando o
`.git/config` mudou durante a correção. Nenhum agente pode escrever em `.git` nem na configuração global, e o
Erodos não tem `git` no shell.

## Estrutura (por processo)

```
src/
├── cli.ts                 # entrada; cospe prévias por etapa
├── shared/                # genérico, cross-processo
│   ├── progress.ts        # spinner
│   └── paths.ts           # caminhos do framework
└── code-review/           # o processo
    ├── graph.ts           # router → argos → (decisor|erodos|fim); erodos → (decisor|fim)
    ├── state.ts · verdict.ts · preview.ts · agent.ts · comment.ts
    ├── routing.ts         # o router e os detectores do framework
    ├── execution.ts       # se o review pode executar, e o quê
    ├── checks.ts          # as checagens determinísticas do commit
    └── nodes/             # um nó por arquivo
        └── router · argos · erodos · decisor
```

Processo novo = pasta nova em `src/`.

## Framework: submodule no dev, baked na distribuição

Em desenvolvimento, o `ahrena-framework` entra como **submodule** pinado em
`ahrena/ahrena-framework` (fonte única dos prompts/skills; nada é copiado para o
`src/`). Na **distribuição** (Docker), o conteúdo do framework é **copiado para
dentro da imagem** no build — o cliente não lida com submodule.

## Estado atual

- ✅ Argos segue a sequência do orquestrador do `code-review`: o router e os detectores rodam por script; a
  execução fica restrita aos comandos que o projeto declara, num PR do mesmo repositório.
- ✅ Prévias por etapa + spinner.
- ✅ Verdict publicado no PR como `argos[bot]`.
- ✅ Decisor (Clef/Workers AI) só informa: um `approve` sem bloqueante libera o merge, e os pesos do Clef vão
  no comentário (#19).
- ✅ Erodos aplica os achados mecânicos num commit da rodada (opt-in, `fix`); o loop fecha no CI do commit novo,
  com uma rodada para os warnings de um `approve` e `max-rounds` para um PR segurado.
