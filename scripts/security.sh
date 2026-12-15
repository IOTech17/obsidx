#!/bin/sh
# Local security scan (npm run security):
#   - gitleaks:    secrets in the working tree and in the git history (.gitleaks.toml);
#   - osv-scanner: known vulnerabilities in package-lock.json (OSV database);
#   - semgrep:     static analysis with the Semgrep registry rulesets;
#   - zizmor:      security audit of the GitHub Actions workflows and Dependabot config.
# Tools are taken from $OBSIDX_QA_HOME (default ~/.local/share/obsidx-qa: bin/gitleaks, bin/osv-scanner,
# venv/bin/semgrep, venv/bin/zizmor), then from PATH. A missing tool is skipped with install instructions;
# any finding makes the script exit with status 1.
set -u

cd "$(dirname "$0")/.." || exit 1
QA_HOME="${OBSIDX_QA_HOME:-$HOME/.local/share/obsidx-qa}"
failed=0
skipped=""

# Prints the tool's path ($2 if executable, else `command -v $1`), or nothing.
find_tool() {
	if [ -x "$2" ]; then
		printf '%s\n' "$2"
	else
		command -v "$1" 2>/dev/null || true
	fi
}

# Runs a check and records a failure; usage: check LABEL COMMAND [ARGS...]
check() {
	label=$1
	shift
	printf '\n== %s\n' "$label"
	if "$@"; then
		printf '== %s: OK\n' "$label"
	else
		printf '== %s: FAILED\n' "$label"
		failed=1
	fi
}

missing() {
	skipped="$skipped $1"
	printf '\n== %s: not installed, skipped. To install:\n%s\n' "$1" "$2"
}

gitleaks=$(find_tool gitleaks "$QA_HOME/bin/gitleaks")
if [ -n "$gitleaks" ]; then
	check "gitleaks (working tree)" "$gitleaks" dir --redact --no-banner .
	if [ -d .git ]; then
		check "gitleaks (git history)" "$gitleaks" git --redact --no-banner .
	fi
else
	missing gitleaks "  download the linux_x64 archive from https://github.com/gitleaks/gitleaks/releases
  and extract the gitleaks binary to $QA_HOME/bin/gitleaks"
fi

osv=$(find_tool osv-scanner "$QA_HOME/bin/osv-scanner")
if [ -n "$osv" ]; then
	check "osv-scanner (package-lock.json)" "$osv" scan source --lockfile package-lock.json
else
	missing osv-scanner "  download osv-scanner_linux_amd64 from https://github.com/google/osv-scanner/releases
  to $QA_HOME/bin/osv-scanner and make it executable (chmod +x)"
fi

semgrep=$(find_tool semgrep "$QA_HOME/venv/bin/semgrep")
if [ -n "$semgrep" ]; then
	# EIO_BACKEND=posix: semgrep-core's default io_uring backend fails where locked memory is limited
	# (containers, some desktop sessions). --no-git-ignore also scans files not committed yet.
	check "semgrep (src, scripts, configs)" env EIO_BACKEND=posix "$semgrep" scan \
		--config p/typescript --config p/javascript --config p/secrets --config p/security-audit \
		--metrics=off --error --quiet --no-git-ignore \
		src scripts esbuild.config.mjs eslint.config.mjs vitest.config.ts
else
	missing semgrep "  python3 -m venv $QA_HOME/venv && $QA_HOME/venv/bin/pip install semgrep"
fi

zizmor=$(find_tool zizmor "$QA_HOME/venv/bin/zizmor")
if [ -n "$zizmor" ]; then
	# Offline: no GitHub token needed (the online audits, e.g. impostor commits, need GH_TOKEN).
	check "zizmor (.github)" "$zizmor" --offline --persona=pedantic .github
else
	missing zizmor "  python3 -m venv $QA_HOME/venv && $QA_HOME/venv/bin/pip install zizmor"
fi

printf '\n'
if [ -n "$skipped" ]; then
	printf 'security: skipped (not installed):%s\n' "$skipped"
fi
if [ "$failed" -ne 0 ]; then
	printf 'security: FAILED\n'
	exit 1
fi
printf 'security: OK\n'
