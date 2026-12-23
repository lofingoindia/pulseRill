#!/usr/bin/env bash
# Qualification runner: one owned fixture directory, a hard
# deadline, process-group cleanup, and the child's report.json kept as evidence.
#   scripts/run-qualification.sh <script> <deadline-seconds> <evidence-name>
# Evidence is written to ${PULSERILL_QA_EVIDENCE:-.local/qualification}/<name>.json.
# PULSERILL_QA_KEEP_FAILED=1 keeps the fixture directory of a failed run.
set -euo pipefail
cd "$(dirname "$0")/.."
script="$1" deadline="$2" name="$3"
[[ "$name" =~ ^[a-z0-9][a-z0-9.-]{0,80}$ ]] || { echo "invalid evidence name" >&2; exit 2; }
[[ -f "scripts/$script" ]] || { echo "unknown script $script" >&2; exit 2; }
evidence="${PULSERILL_QA_EVIDENCE:-.local/qualification}"
parent="${PULSERILL_QA_PARENT_DIR:-.local/qualification-fixtures}"
mkdir -p "$evidence" "$parent"
parent="$(realpath "$parent")"
token="$(node -e 'console.log(require("crypto").randomUUID())')"
root="$parent/pulserill-qualification-$token"
mkdir -m 700 "$root" "$root/tmp"
printf '%s\n' "$token" > "$root/.owner"
# The child waits for admission; on Linux the owner is this script's process group.
printf '%s' "$$" > "$root/.admitted"

args=(--import ./scripts/qualification-child.mjs)
[[ "$script" == *.ts ]] && args+=(--import tsx)
started=$(date +%s.%N)
set +e
PULSERILL_QA_ROOT="$root" PULSERILL_QA_PARENT="$parent" PULSERILL_QA_TOKEN="$token" \
  TMPDIR="$root/tmp" timeout --kill-after=10 "$deadline" \
  setsid node "${args[@]}" "scripts/$script" >"$root/stdout.log" 2>"$root/stderr.log"
code=$?
set -e
finished=$(date +%s.%N)
# Nothing the run started may outlive it: every descendant inherits the token.
owned() { { grep -lsz "^PULSERILL_QA_TOKEN=$token\$" /proc/[0-9]*/environ || true; } | cut -d/ -f3; }
orphans=$(owned | wc -l)
owned | xargs -r kill -KILL 2>/dev/null || true
peak=$(du -sb "$root" | cut -f1)
reason=""
[[ $code -eq 124 || $code -eq 137 ]] && reason="external_deadline"
[[ -z "$reason" && $code -ne 0 ]] && reason="qualification_failed"
node -e '
const [root, out, script, code, reason, started, finished, bytes, orphans, commit] = process.argv.slice(1);
const fs = require("fs");
let child = null;
try { child = JSON.parse(fs.readFileSync(root + "/report.json", "utf8")); } catch {}
const tail = (f) => { try { return fs.readFileSync(root + "/" + f, "utf8").slice(-4000); } catch { return ""; } };
fs.writeFileSync(out, JSON.stringify({
  script, commit, node: process.version, exitCode: Number(code), reason: reason || null,
  completed: !reason && Number(code) === 0, ownerSeconds: Number(finished) - Number(started),
  fixtureBytesAtEnd: Number(bytes), orphanCount: Number(orphans),
  stdoutTail: tail("stdout.log"), stderrTail: tail("stderr.log"), childResult: child,
}, null, 2) + "\n");
' "$root" "$evidence/$name.json" "$script" "$code" "$reason" "$started" "$finished" "$peak" "$orphans" "$(git rev-parse HEAD)$(git diff --quiet || echo -dirty)"
[[ $code -eq 0 ]] || tail -n 20 "$root/stderr.log" >&2
# PULSERILL_QA_KEEP_FAILED=1 keeps a failed run's fixture (private logs) for diagnosis.
if [[ $code -ne 0 && "${PULSERILL_QA_KEEP_FAILED:-}" == 1 ]]; then echo "kept failed fixture $root" >&2; else rm -rf "$root"; fi
echo "$evidence/$name.json exit=$code ${reason:-ok}"
exit $code
