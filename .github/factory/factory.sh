#!/usr/bin/env bash
# The steps of the software factory. Each one runs in its own job.
# Everything that depends on where the code is hosted is in platform.sh.
# shellcheck disable=SC2154
set -euo pipefail

here=$(cd "$(dirname "$0")" && pwd)
repo=$(cd "$here/../.." && pwd)
# shellcheck source=/dev/null
. "$here/platform.sh"
out=$factory_temp/factory   # passed between jobs
work=$factory_temp/work     # the copy that agents and project code see
tmp=$factory_temp/private
mkdir -p "$out" "$work" "$tmp"

# Git for the working copy. Its data stays in the checkout, where agents and project code cannot change it.
g() {
  GIT_INDEX_FILE=$tmp/index git -c core.hooksPath=/dev/null -c core.excludesFile="$tmp/exclude" --git-dir="$repo/.git" --work-tree="$work" -C "$work" "$@"
}

working_copy() { g read-tree HEAD; g checkout-index -a -f -u; }

snapshot() { g add -A .; g write-tree; }

sandbox() { bash "$here/sandbox.sh" "$1" "$work"; }

# Runs a command up to 3 times. Only for commands that do no harm when they run twice.
again() {
  local wait
  for wait in 5 20 ''; do
    if "$@"; then return 0; fi
    [ -n "$wait" ] || return 1
    echo "That did not work. Trying again in $wait seconds." >&2
    sleep "$wait"
  done
}

# Says why the sandbox stopped with the code $2, when the project's own command $1 did not simply fail.
explain() {
  case "$2" in
    124) echo "The $1 command reached its time limit." ;;
    125) echo "Docker could not start the container for the $1 command." ;;
    137) echo "The $1 command was stopped. It ran out of time or memory." ;;
    *) echo "$3" ;;
  esac
}

# Installs what the project needs. This uses the network, so it gets a second try, from a clean copy.
prepare() {
  local code=0
  sandbox setup > "$tmp/setup.txt" 2>&1 || code=$?
  case "$code" in
    0) return ;;
    124 | 137) ;; # Another try would take as long again.
    *)
      echo "The setup command failed. Trying again in 20 seconds."
      sleep 20
      chmod -R u+w "$work"
      find "$work" -mindepth 1 -delete
      g checkout-index -a -f -u
      code=0
      sandbox setup > "$tmp/setup.txt" 2>&1 || code=$?
      ;;
  esac
  [ "$code" = 0 ] || { tail -n 50 "$tmp/setup.txt" | show; die "$(explain setup "$code" "The setup command failed.")"; }
}

# The build sets this to a command that undoes what a failed try left in the working copy.
undo=:

# Sorts the agent's answer in $tmp/reply.json: ok, budget, credential, temporary or other.
outcome() {
  jq -r 'def text: .result // "" | tostring; (.api_error_status // 0) as $status |
    if .is_error == false then "ok"
    elif .subtype == "error_max_budget_usd" then "budget"
    elif $status == 401 or $status == 403 or (text | test("^(Invalid API key|Please run /login|Failed to authenticate|API Error: 40[13]\\b)")) then "credential"
    elif $status == 429 or ($status >= 500 and $status < 600)
      or (text | test("^API Error(: | \\()(429|5[0-9][0-9]|Repeated 529|Connection error|Request timed out|Unable to connect|Server is temporarily)")) then "temporary"
    else "other" end' "$tmp/reply.json" 2> /dev/null || echo other
}

# Runs Claude Code on the prompt from standard input. Leaves its answer in $tmp/reply.json.
ask_claude() {
  [ -n "${ANTHROPIC_API_KEY:-}" ] || unset ANTHROPIC_API_KEY
  [ -n "${CLAUDE_CODE_OAUTH_TOKEN:-}" ] || unset CLAUDE_CODE_OAUTH_TOKEN
  [ -n "${ANTHROPIC_API_KEY:-}${CLAUDE_CODE_OAUTH_TOKEN:-}" ] ||
    die "Add the secret ANTHROPIC_API_KEY or CLAUDE_CODE_OAUTH_TOKEN. See README.md in the factory folder."
  cat > "$tmp/prompt"
  local wait code kind left=$FACTORY_BUDGET_USD deadline=$((SECONDS + FACTORY_AGENT_MINUTES * 60))
  echo 0 > "$tmp/cost"
  for wait in 30 120 0; do
    code=0
    (cd "$work" && timeout --kill-after=30 "$((deadline - SECONDS))" \
      claude -p --output-format json --setting-sources "" --strict-mcp-config --no-session-persistence \
      --model "$FACTORY_MODEL" --max-budget-usd "$left" "$@") < "$tmp/prompt" > "$tmp/reply.json" || code=$?
    jq -s '.[0] + (.[1].total_cost_usd // 0)' "$tmp/cost" "$tmp/reply.json" > "$tmp/sum" 2> /dev/null && mv "$tmp/sum" "$tmp/cost"
    kind=$(outcome)
    [ "$kind" != ok ] || return 0
    [ "$code" != 124 ] && [ "$code" != 137 ] || die "The agent did not finish in $FACTORY_AGENT_MINUTES minutes. A smaller issue may work."
    (jq -r '.result // .subtype' "$tmp/reply.json" 2> /dev/null || head -c 2000 "$tmp/reply.json") | show
    # All tries share one budget and one time limit. A try with an unknown cost, or too little left, is the last one.
    left=$(jq -n --argjson budget "$FACTORY_BUDGET_USD" --slurpfile spent "$tmp/cost" '$budget - $spent[0]')
    if [ "$kind" != temporary ] || [ "$wait" = 0 ] || [ $((deadline - SECONDS - wait)) -lt 120 ] ||
      ! jq -e '.total_cost_usd | type == "number"' "$tmp/reply.json" > /dev/null ||
      ! jq -en --argjson budget "$FACTORY_BUDGET_USD" --argjson left "$left" '$left >= $budget / 2' > /dev/null; then break; fi
    echo "Claude had a temporary problem. Trying again in $wait seconds."
    sleep "$wait"
    "$undo"
  done
  case "$kind" in
    budget) die "The agent reached its budget of \$$FACTORY_BUDGET_USD. Make the issue smaller, or raise FACTORY_BUDGET_USD." ;;
    credential) die "Claude did not accept the credential. Check ANTHROPIC_API_KEY or CLAUDE_CODE_OAUTH_TOKEN." ;;
    temporary) die "Claude was overloaded, limited or could not be reached. The issue is not the cause, so try again later." ;;
    *) die "The agent did not finish. The log shows its answer." ;;
  esac
}

# Saves the agent's structured answer, if it has the fields that the filter $2 checks.
save_answer() {
  jq -e "(.structured_output // (.result | fromjson)) | select($2)" "$tmp/reply.json" > "$1" 2> /dev/null ||
    die "The agent gave no clear answer."
}

save_cost() { cp "$tmp/cost" "$out/$1/cost"; }

# Nobody should have to notice in a review that the factory changed its own rules.
refuse_protected() {
  if [ -n "$1" ]; then
    printf '%s\n' "$1" | show
    die "The change touches $protected_names, which the factory may not edit."
  fi
}

plan() {
  mkdir -p "$out/plan"
  working_copy
  { issue_title; echo; issue_body; } > "$out/plan/request.md"
  { cat "$here/plan.md"; printf '\n<policy>\n'; cat "$here/policy.md"; printf '</policy>\n\n<request>\n'
    cat "$out/plan/request.md"; printf '</request>\n'; } |
    ask_claude --tools "Read,Glob,Grep" --json-schema '{"type":"object","properties":{"ready":{"type":"boolean"},"reason":{"type":"string"},"questions":{"type":"array","items":{"type":"string"}},"plan":{"type":"string"}},"required":["ready","reason","questions","plan"],"additionalProperties":false}'
  save_answer "$out/plan/plan.json" '(.ready | type) == "boolean" and (.plan | type) == "string" and (.questions | type) == "array"'
  save_cost plan
  planned "$(jq .ready "$out/plan/plan.json")"
}

ask() {
  jq -r '"The factory has not started on this issue.\n\n" + .reason + "\n\n" + ([.questions[] | "- " + .] | join("\n"))
    + "\n\nTo try again, edit the issue, then remove the label `factory` and add it back."' "$out/plan/plan.json" | quiet > "$tmp/comment.md"
  printf '\n**Cost:** $%s, as reported by Claude Code. [See the run](%s).\n' "$(jq '. * 100 | round / 100' "$out/plan/cost")" "$run_url" >> "$tmp/comment.md"
  again comment "$tmp/comment.md" || die "Could not comment on issue #$issue."
}

undo_build() {
  g add -A .
  g read-tree --reset -u "$before"
}

build() {
  mkdir -p "$out/build"
  working_copy
  prepare
  # Leaves out files that setup created, such as installed dependencies.
  g ls-files --others --exclude-standard --directory --no-empty-directory -z |
    tr '\0' '\n' | sed -e 's/[][\\*?!# ]/\\&/g' -e 's/^/\//' > "$tmp/exclude"
  before=$(snapshot)
  undo=undo_build

  printf '#!/bin/sh\nexec bash "%s/sandbox.sh" test "%s"\n' "$here" "$work" > "$factory_temp/run-tests"
  chmod 755 "$factory_temp/run-tests"
  { cat "$out/plan/request.md"; printf '\nA planner suggested this. The request above comes first if they differ:\n\n'
    jq -r .plan "$out/plan/plan.json"; printf '\n'; cat "$here/build.md"
    printf 'To run the tests, use exactly this command: %s\n' "$factory_temp/run-tests"; } |
    ask_claude --tools "Read,Edit,Write,Glob,Grep,Bash" --allowedTools "Bash($factory_temp/run-tests)" --permission-mode acceptEdits
  save_cost build

  after=$(snapshot)
  [ "$before" != "$after" ] || { jq -r .result "$tmp/reply.json" | show; die "The agent changed nothing. Its answer is above."; }
  refuse_protected "$(g diff --no-renames --name-only "$before" "$after" -- "${protected[@]}")"
  g diff --binary --no-ext-diff --no-textconv "$before" "$after" > "$out/build/change.patch"
}

check() {
  working_copy
  g apply --index --whitespace=nowarn "$out/build/change.patch"
  prepare
  if sandbox test > "$tmp/tests.txt" 2>&1; then result=0; else result=$?; fi
  tail -n 200 "$tmp/tests.txt" | show
  [ "$result" = 0 ] || die "$(explain test "$result" "The tests failed.")"
}

review() {
  mkdir -p "$out/review"
  [ "$(wc -c < "$out/build/change.patch")" -le 200000 ] || die "The change is too large to review."
  { cat "$here/review.md"; printf '\n<request>\n'; cat "$out/plan/request.md"; printf '</request>\n\n<change>\n'
    cat "$out/build/change.patch"; printf '</change>\n'; } |
    ask_claude --tools "" --json-schema '{"type":"object","properties":{"withinRequest":{"type":"boolean"},"wouldMerge":{"type":"boolean"},"notes":{"type":"string"}},"required":["withinRequest","wouldMerge","notes"],"additionalProperties":false}'
  save_answer "$out/review/review.json" '(.withinRequest | type) == "boolean" and (.wouldMerge | type) == "boolean"'
  save_cost review
}

publish() {
  cd "$repo"
  git apply --index --whitespace=nowarn "$out/build/change.patch"
  refuse_protected "$(git diff --cached --no-renames --name-only -- "${protected[@]}")"
  branch=factory/issue-$issue-$run_id
  title=$(issue_title)
  git -c user.name="$commit_name" -c user.email="$commit_email" \
    commit -q -m "$title" -m "Written by the software factory for #$issue."
  again push "$branch" || die "Could not push the branch $branch."

  cost=$(cat "$out"/{plan,build,review}/cost | jq -s 'add * 100 | round / 100')
  { echo "Closes #$issue. Written by an AI agent, so please review it as you would any change."
    echo
    jq -r '"**AI review:** " + (if .withinRequest and .wouldMerge then "would merge." elif .withinRequest then "would not merge yet." else "goes beyond the request." end) + " " + .notes' "$out/review/review.json"
    echo
    echo "**Tests:** passed in a clean copy. **Cost:** \$$cost, as reported by Claude Code. [See the run]($run_url)."
    printf '\n<details><summary>Plan</summary>\n\n'; jq -r .plan "$out/plan/plan.json"; printf '\n\n</details>\n'
  } | quiet > "$tmp/body.md"
  open_change "$branch" "$title" "$tmp/body.md"
}

failed() {
  { printf 'The factory stopped at this step: **%s**. No %s was opened. [See the run](%s).\n' "$(failed_steps)" "$change_request" "$run_url"
    failed_reason | sed -e '/./s/^/\n/'
    printf '\nTo try again, remove the label `factory` and add it back.\n'
  } | quiet > "$tmp/comment.md"
  again comment "$tmp/comment.md" || die "Could not comment on issue #$issue."
}

case "${1:-}" in
  plan | ask | build | check | review | publish | failed) ;;
  *) [[ " ${platform_steps:-} " == *" ${1:-none} "* ]] || die "Unknown step: ${1:-}" ;;
esac
guard "$1"
"$1"
