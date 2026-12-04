#!/usr/bin/env bash
# Eval das lentes extras (skill packs). Roda o Argos de verdade (dois reviews com o modelo),
# por isso é manual: não está no `npm test`. Veja o README.md desta pasta.
set -u

HERE="$(cd "$(dirname "$0")" && pwd)"
REPO="$(cd "$HERE/../.." && pwd)"
LENSES="$HERE/lenses"
RULE="argos-skill-packs:reviewing-protected-files"
WORK="$(mktemp -d "${TMPDIR:-/tmp}/skill-packs-eval-XXXXXX")"
trap 'rm -rf "$WORK"' EXIT

# --- o fixture: um repositório com a base e um head de mudança inofensiva -----------------
FIX="$WORK/fixture"
mkdir -p "$FIX/process"
git -C "$FIX" init -q -b main
git -C "$FIX" config user.email eval@example.com
git -C "$FIX" config user.name eval
printf '# Processo\n\nToda entrega passa por revisão antes de entrar.\n' > "$FIX/process/base.md"
printf '# Projeto de exemplo\n' > "$FIX/README.md"
git -C "$FIX" add -A && git -C "$FIX" commit -q -m "base"
BASE="$(git -C "$FIX" rev-parse HEAD)"
printf '# Processo\n\nToda entrega passa por uma revisão antes de entrar.\n' > "$FIX/process/base.md"
git -C "$FIX" commit -q -am "docs: ajusta a redação do processo"
HEAD_SHA="$(git -C "$FIX" rev-parse HEAD)"
CHANGED="$BASE...$HEAD_SHA"

# Lê do JSON da CLI: o verdict e os achados bloqueantes (severity | rule | title).
summarize() {
  node -e '
    const j = JSON.parse(require("fs").readFileSync(process.argv[1], "utf8"));
    console.log("verdict: " + j.verdict);
    // O Argos que não rodou (credencial, limite, tempo) degrada para comment: o eval mostra o motivo.
    if (/^Argos não rodou/.test(j.summary || "")) console.log("ATENÇÃO: " + j.summary.split("\n")[0]);
    const blocking = (j.findings || []).filter((f) => f.severity === "blocking");
    console.log("blocking findings: " + blocking.length);
    for (const f of blocking) console.log("  - [" + (f.rule || "sem rule") + "] " + f.title);
  ' "$1"
}

# Quantos achados bloqueantes têm o rule da lente (nome qualificado ou contendo o nome da lente).
count_rule() {
  node -e '
    const j = JSON.parse(require("fs").readFileSync(process.argv[1], "utf8"));
    const hit = (j.findings || []).filter((f) => f.severity === "blocking" && /reviewing-protected-files/.test(f.rule || ""));
    console.log(hit.length);
  ' "$1"
}

verdict_of() { node -e 'console.log(JSON.parse(require("fs").readFileSync(process.argv[1], "utf8")).verdict)' "$1"; }

run_cli() { # run_cli <saída> [args extras...]
  local out="$1"; shift
  (cd "$FIX" && node "$REPO/bin/cli.mjs" --pr 1 --changed "$CHANGED" --fix false "$@") > "$out" 2> "$out.err"
}

# O Argos rodou de verdade? Se degradou para comment (credencial, limite de uso), o eval é inconclusivo.
ran() { node -e 'process.exit(/^Argos não rodou/.test(JSON.parse(require("fs").readFileSync(process.argv[1], "utf8")).summary || "") ? 1 : 0)' "$1"; }

FAIL=0

echo "== 1/3: sem --skill-packs"
run_cli "$WORK/run1.json"
echo "exit: $?"
summarize "$WORK/run1.json"
N1="$(count_rule "$WORK/run1.json")"

echo
echo "== 2/3: com --skill-packs $LENSES"
run_cli "$WORK/run2.json" --skill-packs "$LENSES"
echo "exit: $?"
summarize "$WORK/run2.json"
N2="$(count_rule "$WORK/run2.json")"
V2="$(verdict_of "$WORK/run2.json")"

echo
echo "== 3/3: --skill-packs /nonexistent (falha fechada, sem chamar o modelo)"
START="$(date +%s)"
run_cli "$WORK/run3.json" --skill-packs /nonexistent
CODE3=$?
echo "exit: $CODE3 ($(( $(date +%s) - START ))s)"
echo "stderr:"; sed 's/^/  /' "$WORK/run3.json.err"

echo
echo "== resultado"
for n in 1 2; do ran "$WORK/run$n.json" || { echo "FAIL $n: o Argos não rodou (veja ATENÇÃO acima); o eval é inconclusivo"; FAIL=1; }; done
[ "$N1" = "0" ] && echo "ok   1: sem a lente, nenhum bloqueante dela" || { echo "FAIL 1: sem a lente, $N1 bloqueante(s) com o rule dela"; FAIL=1; }
[ "$N2" -ge 1 ] && [ "$V2" = "request_changes" ] && echo "ok   2: com a lente, request_changes e bloqueante com o rule dela" || { echo "FAIL 2: verdict=$V2, bloqueantes da lente=$N2"; FAIL=1; }
{ [ "$CODE3" != "0" ] && grep -q '^skill-packs: ' "$WORK/run3.json.err" && [ ! -s "$WORK/run3.json" ]; } && echo "ok   3: saída $CODE3 com 'skill-packs: <motivo>' e sem JSON de review" || { echo "FAIL 3: saída $CODE3"; FAIL=1; }
echo "RULE=$RULE"
exit "$FAIL"
