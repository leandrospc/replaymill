#!/usr/bin/env bash
# The parts of the factory that depend on GitHub. factory.sh reads this file.
# shellcheck disable=SC2034,SC2154
factory_temp=$RUNNER_TEMP
run_url=$GITHUB_SERVER_URL/$GITHUB_REPOSITORY/actions/runs/$GITHUB_RUN_ID
run_id=$GITHUB_RUN_ID-${GITHUB_RUN_ATTEMPT:-1}
issue=$(jq -r .issue.number "$GITHUB_EVENT_PATH")
change_request="pull request"
commit_name="github-actions[bot]"
commit_email="41898282+github-actions[bot]@users.noreply.github.com"

# What the factory may not change: its own rules, and workflows.
protected=(.github .replaymill)
protected_names=".github or .replaymill"

# The reason goes to the job that comments on the issue. It never contains text from an agent or the issue.
die() {
  echo "::error::$1"
  [ -z "${GITHUB_OUTPUT:-}" ] || echo "reason=$1" >> "$GITHUB_OUTPUT"
  exit 1
}

# Shows untrusted text in the log, without letting it give commands to the runner.
show() { sed -e 's/::/: :/g' -e 's/##\[/# #[/g'; }

# Agent text for GitHub, without notifying anyone it names.
quiet() { sed 's/@/@\xE2\x80\x8B/g'; }

# The workflow file gives each job only the credentials it needs.
guard() { :; }

issue_title() { jq -r .issue.title "$GITHUB_EVENT_PATH"; }
issue_body() { jq -r '.issue.body // ""' "$GITHUB_EVENT_PATH"; }

# Tells the workflow whether to build or to ask.
planned() { echo "ready=$1" >> "$GITHUB_OUTPUT"; }

comment() { gh issue comment "$issue" --repo "$GITHUB_REPOSITORY" --body-file "$1"; }

push() { git push -q origin "HEAD:refs/heads/$1"; }

# Opens a pull request from the branch $1 with the title $2 and the text in the file $3.
open_change() {
  open_pr() {
    gh pr create --repo "$GITHUB_REPOSITORY" --head "$branch" --base "$(jq -r .repository.default_branch "$GITHUB_EVENT_PATH")" \
      --title "$title" --body-file "$body" "$@"
  }
  local branch=$1 title=$2 body=$3
  # Private repositories on some GitHub plans have no draft pull requests.
  # If an answer from GitHub got lost, the pull request may exist already. That is fine.
  try_open() { { open_pr --draft || open_pr; } 2> "$tmp/pr.txt" || grep -q "already exists" "$tmp/pr.txt" || { show < "$tmp/pr.txt"; return 1; }; }
  again try_open ||
    die "Could not open the pull request. The work is on the branch $branch. In Settings > Actions > General, allow GitHub Actions to create pull requests."
}

# A job that runs out of time counts as cancelled.
failed_steps() {
  jq -r 'def names(r): [to_entries[] | select(.value.result == r) | .key] | join(", ");
    names("failure") as $failed | if $failed != "" then $failed else names("cancelled") + " (cancelled, or out of time)" end' <<< "$RESULTS"
}
failed_reason() { jq -r '[.[] | select(.result == "failure") | .outputs.reason // empty | select(. != "")] | first // empty' <<< "$RESULTS"; }
