#!/bin/sh
# PostToolUse hook: lint + format-check the file Claude just edited.
# Exit 2 sends the failure back to Claude so it is fixed immediately.
f=$(jq -r '.tool_response.filePath // .tool_input.file_path // empty')
case "$f" in
	"$CLAUDE_PROJECT_DIR"/node_modules/* | */main.js) exit 0 ;;
	"$CLAUDE_PROJECT_DIR"/*.ts | "$CLAUDE_PROJECT_DIR"/*.mjs | "$CLAUDE_PROJECT_DIR"/*.js) ;;
	*) exit 0 ;;
esac
[ -f "$f" ] || exit 0
cd "$CLAUDE_PROJECT_DIR" || exit 0
out=$( { npx --no-install eslint --cache --max-warnings=0 "$f" && npx --no-install prettier --check "$f"; } 2>&1 ) || {
	printf 'QA failed for %s:\n%s\n' "$f" "$out" >&2
	exit 2
}
exit 0
