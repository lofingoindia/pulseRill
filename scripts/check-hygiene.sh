#!/usr/bin/env bash
# Fails when tracked files contain private references or Windows-only material
# that must not ship: company or private-application names, the project's old
# name, personal local paths, Windows drive paths, personal email addresses,
# PowerShell, cmd or batch code or calls, npm.cmd and a private application's
# environment variables.
#   scripts/check-hygiene.sh
# Paths listed in scripts/hygiene-allowlist.txt (one glob per line, '#' starts
# a comment) are skipped. Extra private patterns (one extended regex per line,
# for example people's names) can be kept outside the repository in
# .local/hygiene-patterns.txt or the file named by PULSERILL_HYGIENE_PATTERNS.
set -euo pipefail
cd "$(dirname "$0")/.."

allowlist=scripts/hygiene-allowlist.txt
globs=()
if [[ -f "$allowlist" ]]; then
  while IFS= read -r line; do
    line="${line%%#*}"; line="${line//[[:space:]]/}"
    [[ -n "$line" ]] && globs+=("$line")
  done < "$allowlist"
fi
allowed() {
  local glob
  for glob in "${globs[@]}"; do [[ "$1" == $glob ]] && return 0; done
  return 1
}

# name|flags|extended regex   (flags: i = ignore case)
rules=(
  'company name|i|lofingo'
  'macOS home path||/Users/[A-Za-z0-9._-]+'
  'Windows home path|i|[A-Za-z]:(\\|/)+Users(\\|/)'
  'Linux home path||/home/[a-z_][a-z0-9_-]*/'
  'Windows drive path||(^|[^A-Za-z0-9_$])[A-Za-z]:(\\|/[A-Za-z])'
  'PowerShell call|i|powershell\.exe|powershell[[:space:]]+-|(^|[^A-Za-z0-9_-])pwsh([^A-Za-z0-9_-]|$)'
  'cmd call|i|(^|[^A-Za-z0-9_-])cmd(\.exe)?[[:space:]]+/[ck]([^A-Za-z0-9_/-]|$)'
  'Windows shell code block|i|```[[:space:]]*(powershell|pwsh|ps1|ps|cmd|bat|batch)([^A-Za-z0-9]|$)'
  'PowerShell Set-Location|i|Set-Location'
  'PowerShell $env:|i|\$env:'
  'npm.cmd|i|npm\.cmd'
  'private app env var||APP_MONITOR_'
  'old project name|i|health[-_ ]?monitor'
  'email address||[A-Za-z0-9._%+-]+@[A-Za-z0-9-]+(\.[A-Za-z0-9-]+)*\.[A-Za-z]{2,}'
)
extra="${PULSERILL_HYGIENE_PATTERNS:-.local/hygiene-patterns.txt}"
if [[ -f "$extra" ]]; then
  while IFS= read -r line; do
    [[ -n "$line" && "$line" != \#* ]] && rules+=("private pattern|i|$line")
  done < "$extra"
fi

# Matches that are not private: documentation domains and the Docker image's
# service-user home.
benign='@(example\.(com|org|net)|[A-Za-z0-9.-]+\.(example|invalid|test|localhost))([^A-Za-z0-9.-]|$)|/home/node/'
# The signed message-proof purpose string is a wire-protocol identifier that
# keeps the old name; changing it would break proofs between SDK versions.
protocol_name='health-monitor-message-v1'
# The public repository's address holds the company name. Only this exact
# repository is allowed, not another one whose name starts the same.
public_url='https://github\.com/lofingoindia/pulseRill(\.git)?([^A-Za-z0-9_.-]|\.?$|\.[^A-Za-z0-9_-])'

hits=0
for rule in "${rules[@]}"; do
  name="${rule%%|*}" rest="${rule#*|}"
  flags="${rest%%|*}" pattern="${rest#*|}"
  case_opt=(); [[ "$flags" == *i* ]] && case_opt=(-i)
  while IFS= read -r -d '' path && IFS= read -r -d '' lineno && IFS= read -r match; do
    allowed "$path" && continue
    # Keep a line only if one of its matches is not benign.
    if [[ "$name" == "email address" || "$name" == "Linux home path" ]]; then
      real=$(grep -o "${case_opt[@]}" -E -- "$pattern" <<<"$match" | grep -viE -- "$benign" || true)
      [[ -z "$real" ]] && continue
    elif [[ "$name" == "old project name" ]]; then
      grep -qiE -- "$pattern" <<<"${match//$protocol_name/}" || continue
    elif [[ "$name" == "company name" ]]; then
      sed -E "s#$public_url##g" <<<"$match" | grep -qiE -- "$pattern" || continue
    fi
    printf '%s:%s: %s: %s\n' "$path" "$lineno" "$name" "$(cut -c1-160 <<<"$match")"
    hits=$((hits + 1))
  done < <(git grep -z -I -n "${case_opt[@]}" -E -e "$pattern" || true)
done

if ((hits)); then
  printf '\nHygiene check failed: %d hit(s). Remove them, or add an allowlist entry with a reason in %s.\n' "$hits" "$allowlist" >&2
  exit 1
fi
echo "Hygiene check passed: 0 hits."
