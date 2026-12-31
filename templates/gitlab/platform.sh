#!/usr/bin/env bash
# The parts of the factory that depend on GitLab. factory.sh reads this file.
# shellcheck disable=SC2034,SC2154,SC2016
# This folder is inside the checkout, because GitLab passes on files and shares folders with Docker only from there.
factory_temp=$CI_PROJECT_DIR/.factory-temp
run_url=$CI_PIPELINE_URL
run_id=$CI_PIPELINE_ID-$CI_JOB_ID
issue=${FACTORY_ISSUE:-}
issue_file=$factory_temp/factory/issue/issue.json
change_request="merge request"
commit_name="Software factory"
commit_email="software-factory@noreply.$CI_SERVER_HOST"
platform_steps="start issue report"

# What the factory may not change: its own rules, and pipelines.
protected=(.gitlab .gitlab-ci.yml .replaymill)
protected_names="{{protected}}"

# GitLab gives these to every job. The factory does not need them, so its agents never get them.
unset CI_JOB_TOKEN CI_BUILD_TOKEN CI_REGISTRY_PASSWORD CI_REPOSITORY_URL CI_DEPENDENCY_PROXY_PASSWORD CI_DEPLOY_PASSWORD

die() { echo "ERROR: $1"; exit 1; }

# Shows untrusted text in the log, without control characters that could hide or fold lines.
show() { tr -d '\000-\010\013-\037\177'; }

# Agent text for GitLab, without notifying anyone it names. A line that starts with / would be a command, such as /merge.
quiet() { tr -d '\r' | sed -e 's/@/@\xE2\x80\x8B/g' -e 's/^\([[:space:]]*\)\//\1\\\//'; }

# Stops if the variables are not limited to their environments, so that no job has more than it needs.
guard() {
  local claude=${ANTHROPIC_API_KEY:-}${CLAUDE_CODE_OAUTH_TOKEN:-}
  case "$1" in
    plan | build | review) [ -z "${FACTORY_GITLAB_TOKEN:-}" ] || die "This job can see FACTORY_GITLAB_TOKEN. Limit that variable to the environment factory/repository." ;;
    check) [ -z "${FACTORY_GITLAB_TOKEN:-}$claude" ] || die "This job can see the factory's variables. Limit each one to its environment. See README.md in the factory folder." ;;
    *)
      [ -z "$claude" ] || die "This job can see the Claude credential. Limit that variable to the environment factory/agent."
      [ -n "${FACTORY_GITLAB_TOKEN:-}" ] || die "Add the variable FACTORY_GITLAB_TOKEN. It must have the environment factory/repository, and the default branch must be protected." ;;
  esac
}

# Calls GitLab: api METHOD PATH [curl options]. The token stays out of the process list.
api() {
  local method=$1 path=$2 code=0 retry=()
  shift 2
  # Only reading is always safe to repeat. A repeated POST could, for example, start the factory twice.
  [ "$method" != GET ] || retry=(--retry 3 --retry-delay 2 --retry-connrefused)
  rm -f "$tmp/response"
  curl -sS --fail-with-body --max-time 60 "${retry[@]}" -o "$tmp/response" -X "$method" -H @<(printf 'PRIVATE-TOKEN: %s\n' "$FACTORY_GITLAB_TOKEN") \
    -H "Content-Type: application/json" "$CI_API_V4_URL/projects/$CI_PROJECT_ID$path" "$@" || code=$?
  [ ! -f "$tmp/response" ] || cat "$tmp/response"
  return "$code"
}

issue_title() { jq -r .title "$issue_file"; }
issue_body() { jq -r '.description // ""' "$issue_file"; }

# Runs for every issue event. Starts the factory only when the event added the label.
start() {
  local number
  number=$(jq -r 'def has_label: map(.title) | index("factory") != null;
    select(.object_kind == "issue" and .object_attributes.state == "opened")
    | select((.changes.labels.current // [] | has_label) and (.changes.labels.previous // [] | has_label | not))
    | .object_attributes.iid | numbers' "$TRIGGER_PAYLOAD")
  if [ -z "$number" ]; then
    echo "This event did not add the label factory, so there is nothing to do."
    return
  fi
  jq -n --arg ref "$CI_COMMIT_REF_NAME" --arg issue "$number" '{ref: $ref, inputs: {run: "factory", issue: $issue}}' |
    api POST /pipeline --data-binary @- > "$tmp/pipeline.json" || { show < "$tmp/pipeline.json"; die "Could not start the factory."; }
  echo "Started the factory for issue #$number: $(jq -r .web_url "$tmp/pipeline.json")"
}

# Reads the issue, and checks that someone who may change the code asked for it.
issue() {
  [[ $issue =~ ^[1-9][0-9]*$ ]] || die "Enter the number of an issue."
  [ "${CI_COMMIT_BRANCH:-}" = "$CI_DEFAULT_BRANCH" ] || die "The factory runs only on the default branch."
  mkdir -p "$out/issue"
  api GET "/issues/$issue" > "$tmp/issue.json" || die "Could not read issue #$issue."
  jq -e '.state == "opened"' "$tmp/issue.json" > /dev/null || die "Issue #$issue is closed."
  # The result would show what a confidential issue says.
  jq -e '.confidential == false' "$tmp/issue.json" > /dev/null || die "Issue #$issue is confidential."
  jq -e '.labels | index("factory") != null' "$tmp/issue.json" > /dev/null || die "Issue #$issue does not have the label factory."

  # On GitLab, guests can put labels on an issue that they create.
  local page=1 user level
  : > "$tmp/events.json"
  while :; do
    api GET "/issues/$issue/resource_label_events?per_page=100&page=$page" > "$tmp/page.json" || die "Could not read who added the label."
    cat "$tmp/page.json" >> "$tmp/events.json"
    [ "$(jq length "$tmp/page.json")" = 100 ] || break
    page=$((page + 1))
  done
  user=$(jq -rs 'add | map(select(.action == "add" and .label.name == "factory")) | max_by(.id) | .user.id // empty' "$tmp/events.json")
  level=0
  [ -z "$user" ] || level=$(api GET "/members/all/$user" 2> /dev/null | jq -r 'select(.state == "active") | .access_level // 0') || level=0
  [ "${level:-0}" -ge 30 ] || die "Someone with at least the Developer role must add the label factory."
  jq '{iid, title, description}' "$tmp/issue.json" > "$issue_file"
}

# A request that is not ready stops the pipeline here. The job "report" then asks the questions.
planned() { [ "$1" = true ] || die "The request is not ready. The questions are on the issue."; }

report() {
  if [ -f "$out/plan/plan.json" ] && jq -e '.ready == false' "$out/plan/plan.json" > /dev/null; then ask; else failed; fi
}

failed_steps() {
  local names
  names=$(api GET "/pipelines/$CI_PIPELINE_ID/jobs?scope[]=failed&per_page=100" -g | jq -r '[.[].name] | unique | join(", ")') || names=
  echo "${names:-unknown}"
}

# The job's log has the reason. Jobs cannot pass it on here.
failed_reason() { :; }

comment() {
  jq -Rs '{body: .}' "$1" | api POST "/issues/$issue/notes" --data-binary @- > "$tmp/note.json" ||
    { show < "$tmp/note.json"; return 1; }
}

# Pushes without starting a branch pipeline, because nobody has read the change yet.
push() {
  printf '#!/bin/sh\nprintf "%%s\\n" "$FACTORY_GITLAB_TOKEN"\n' > "$tmp/askpass"
  chmod 700 "$tmp/askpass"
  GIT_ASKPASS=$tmp/askpass GIT_TERMINAL_PROMPT=0 git -c credential.helper= -c core.hooksPath=/dev/null push -q -o ci.skip \
    "${CI_PROJECT_URL/:\/\//:\/\/oauth2@}.git" "HEAD:refs/heads/$1"
}

# Opens a draft merge request from the branch $1 with the title $2 and the text in the file $3.
open_change() {
  try_open() {
    api POST /merge_requests --data-binary "@$tmp/new.json" > "$tmp/merge.json" && return
    show < "$tmp/merge.json"
    # If an answer from GitLab got lost, the merge request may exist already. That is fine.
    grep -q "already exists" "$tmp/merge.json"
  }
  jq -n --arg branch "$1" --arg target "$CI_DEFAULT_BRANCH" --arg title "Draft: $2" --rawfile text "$3" \
    '{source_branch: $branch, target_branch: $target, title: $title, description: $text, remove_source_branch: true}' > "$tmp/new.json"
  again try_open || die "Could not open the merge request. The work is on the branch $1."
  echo "Opened $(jq -r '.web_url // "the merge request"' "$tmp/merge.json")"
}
