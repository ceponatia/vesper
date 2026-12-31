#!/usr/bin/env bash
# Wait for the required CI aggregate on one immutable PR head.
#
#   wait-ci.sh <pr> [--timeout-min N] [--interval-sec N] [--max-errors N]
#
# Exit: 0 current-head required CI/verify succeeded; 1 verify failed/cancelled/
# skipped; 2 timed out; 3 draft; 4 conflicting; 5 repeated/API-invalid errors;
# 6 PR is no longer open.
set -euo pipefail

REPO=ceponatia/vesper
PR="${1:?usage: wait-ci.sh <pr> [--timeout-min N] [--interval-sec N] [--max-errors N]}"
shift
TIMEOUT=25
INTERVAL=30
MAX_ERRORS=3

need_value() {
  [ "$#" -ge 2 ] || { echo "$1 requires a value" >&2; exit 64; }
}

while [ $# -gt 0 ]; do
  case "$1" in
    --timeout-min) need_value "$@"; TIMEOUT="$2"; shift 2 ;;
    --interval-sec) need_value "$@"; INTERVAL="$2"; shift 2 ;;
    --max-errors) need_value "$@"; MAX_ERRORS="$2"; shift 2 ;;
    *) echo "unknown flag $1" >&2; exit 64 ;;
  esac
done
[[ "$TIMEOUT" =~ ^[0-9]+$ ]] || { echo "--timeout-min must be a non-negative integer" >&2; exit 64; }
[[ "$INTERVAL" =~ ^[1-9][0-9]*$ ]] || { echo "--interval-sec must be a positive integer" >&2; exit 64; }
[[ "$MAX_ERRORS" =~ ^[1-9][0-9]*$ ]] || { echo "--max-errors must be a positive integer" >&2; exit 64; }

view_pr() {
  gh pr view "$PR" --repo "$REPO" --json state,isDraft,mergeable,headRefOid,headRefName,headRepository,number,url
}

check_pr_state() {
  local data=$1
  local state draft mergeable
  state=$(jq -r .state <<<"$data")
  draft=$(jq -r .isDraft <<<"$data")
  mergeable=$(jq -r .mergeable <<<"$data")
  [ "$state" = OPEN ] || { echo "PR is $state — required CI was not verified"; exit 6; }
  [ "$draft" != true ] || { echo "draft PRs run no substantive CI gates — mark it ready when authorized before waiting"; exit 3; }
  [ "$mergeable" != CONFLICTING ] || { echo "CONFLICTING — no merge ref, so CI never triggers; merge main into the branch first"; exit 4; }
}

# A required check list can still carry an older Verify snapshot while a
# replacement run for the same SHA is queued (or a new attempt is in flight).
# Consult the exact workflow, head repository, branch, PR and SHA before
# accepting or failing on its aggregate. GitHub can omit pull_requests even
# for same-repo runs; CI is filtered to PRs against main, so matching the
# exact head repository/branch/SHA still identifies their current run.
latest_ci_run() {
  local pr_data=$1
  local branch head_repo pr_number runs
  branch=$(jq -er '.headRefName | strings | select(length > 0)' <<<"$pr_data") || return 1
  head_repo=$(jq -er '.headRepository.nameWithOwner | strings | select(length > 0)' <<<"$pr_data") || return 1
  pr_number=$(jq -er '.number | numbers | select(. > 0)' <<<"$pr_data") || return 1
  runs=$(gh api --method GET "repos/$REPO/actions/workflows/ci.yml/runs" \
    -f event=pull_request -f head_sha="$head" -f branch="$branch" -F per_page=100) || return 1
  jq -ce --arg head "$head" --arg repo "$head_repo" --arg branch "$branch" --argjson pr "$pr_number" '
    if (.workflow_runs | type) != "array" or (.total_count | type) != "number"
      or .total_count > (.workflow_runs | length)
      then error("incomplete CI runs response") else
      [.workflow_runs[] |
        select(.head_sha == $head and .head_branch == $branch and .head_repository.full_name == $repo
          and .event == "pull_request" and (.pull_requests | type) == "array"
          and ((.pull_requests | length) == 0 or any(.pull_requests[]; .number == $pr)))]
      | if length == 0 then {} else max_by(.run_number) end
      | if . == {} or ((.id | type) == "number" and (.run_attempt | type) == "number"
          and (.status | type) == "string") then . else error("invalid CI run identity") end
    end' <<<"$runs"
}

current_verify() {
  local run_id=$1 attempt=$2 jobs
  jobs=$(gh api "repos/$REPO/actions/runs/$run_id/attempts/$attempt/jobs?per_page=100") || return 1
  jq -ce --arg head "$head" --argjson run "$run_id" --argjson attempt "$attempt" '
    if (.jobs | type) != "array" or (.total_count | type) != "number" or .total_count > (.jobs | length)
      then error("incomplete CI jobs response") else
      [.jobs[] | select(.name == "verify" and .head_sha == $head and .run_id == $run and .run_attempt == $attempt)]
      | if length == 1 and (.[0].html_url | type) == "string" then .[0]
        else error("could not identify the current Verify job") end
    end' <<<"$jobs"
}

if ! initial=$(view_pr); then
  echo "could not read PR #$PR" >&2
  exit 5
fi
check_pr_state "$initial"
head=$(jq -r .headRefOid <<<"$initial")
[[ "$head" =~ ^[0-9a-fA-F]{40}$ ]] || { echo "invalid PR head SHA: $head" >&2; exit 5; }
echo "PR #$PR $(jq -r .url <<<"$initial")  head=$head mergeable=$(jq -r .mergeable <<<"$initial")"

deadline=$(( $(date +%s) + TIMEOUT * 60 ))
errfile=$(mktemp)
trap 'rm -f "$errfile"' EXIT
errors=0

while :; do
  : >"$errfile"
  set +e
  checks=$(gh pr checks "$PR" --repo "$REPO" --required \
    --json name,bucket,state,workflow,event,link 2>"$errfile")
  checks_rc=$?
  set -e
  checks_err=$(cat "$errfile")

  # gh deliberately returns 8 while checks are pending and 1 when they fail.
  # Both can carry complete JSON and must be parsed rather than discarded.
  valid=0
  if [ "$checks_rc" -eq 0 ] || [ "$checks_rc" -eq 1 ] || [ "$checks_rc" -eq 8 ]; then
    if jq -e 'type == "array"' <<<"$checks" >/dev/null 2>&1; then valid=1; fi
  fi
  if grep -qiE 'no (required )?checks reported' <<<"$checks_err$checks"; then
    checks='[]'
    valid=1
  fi

  if ! current=$(view_pr); then
    errors=$((errors + 1))
    echo "$(date +%H:%M:%S)  could not re-read PR head ($errors/$MAX_ERRORS)" >&2
  else
    check_pr_state "$current"
    current_head=$(jq -r .headRefOid <<<"$current")
    if [ "$current_head" != "$head" ]; then
      echo "new push: head $head -> $current_head; discarded checks read for the previous head"
      head=$current_head
      errors=0
    elif [ "$valid" -eq 0 ]; then
      errors=$((errors + 1))
      detail=${checks_err:-${checks:-empty result}}
      echo "$(date +%H:%M:%S)  gh pr checks rc=$checks_rc: $detail ($errors/$MAX_ERRORS)" >&2
    elif [ "$checks" = "[]" ]; then
      errors=0
      echo "$(date +%H:%M:%S)  no required checks registered for head $head — waiting"
    else
      # Native required checks still own merge eligibility. Override only
      # the stale CI/verify observation, never an unrelated required check.
      other=$(jq -c '[.[] | select(.name != "verify" or .workflow != "CI" or .event != "pull_request")]' <<<"$checks")
      verify_count=$(jq 'length' <<<"$checks")
      other_count=$(jq 'length' <<<"$other")
      if jq -e 'any(.[]; .bucket == "fail" or .bucket == "cancel" or .bucket == "skipping")' <<<"$other" >/dev/null; then
        echo "FAILED for head $head:"
        jq -r '.[] | select(.bucket == "fail" or .bucket == "cancel" or .bucket == "skipping") | "  \(.state)\t\(.workflow)/\(.name)"' <<<"$other"
        exit 1
      elif [ "$verify_count" -eq "$other_count" ]; then
        echo "$(date +%H:%M:%S)  required checks exist, but CI/verify is absent for head $head — waiting"
      elif ! run=$(latest_ci_run "$current"); then
        errors=$((errors + 1))
        echo "$(date +%H:%M:%S)  could not identify the latest CI run for head $head ($errors/$MAX_ERRORS)" >&2
      elif [ "$run" = '{}' ]; then
        errors=0
        echo "$(date +%H:%M:%S)  no CI run reported for head $head — waiting"
      else
        run_id=$(jq -r '.id' <<<"$run")
        attempt=$(jq -r '.run_attempt' <<<"$run")
        status=$(jq -r '.status' <<<"$run")
        conclusion=$(jq -r '.conclusion' <<<"$run")
        if [ "$status" != completed ]; then
          errors=0
          echo "$(date +%H:%M:%S)  CI run $run_id attempt $attempt is $status for head $head — waiting"
        elif [ "$conclusion" = cancelled ]; then
          echo "CANCELLED for head $head: CI run $run_id attempt $attempt ended cancelled"
          exit 1
        elif [ "$conclusion" != success ]; then
          echo "FAILED for head $head: CI run $run_id attempt $attempt ended $conclusion"
          echo "diagnose with ci-failure.sh $PR (from logs, never a local gate run)"
          exit 1
        elif ! verify=$(current_verify "$run_id" "$attempt"); then
          errors=$((errors + 1))
          echo "$(date +%H:%M:%S)  could not read CI/verify for run $run_id attempt $attempt ($errors/$MAX_ERRORS)" >&2
        elif ! jq -e '.status == "completed" and .conclusion == "success"' <<<"$verify" >/dev/null; then
          echo "FAILED for head $head: current CI/verify ended $(jq -r '.status + "/" + (.conclusion // "none")' <<<"$verify")"
          exit 1
        elif jq -e 'all(.[]; .bucket == "pass" and .state == "SUCCESS")' <<<"$other" >/dev/null &&
          jq -e --arg link "$(jq -r .html_url <<<"$verify")" '
            any(.[]; .name == "verify" and .workflow == "CI" and .event == "pull_request"
              and .link == $link and .bucket == "pass" and .state == "SUCCESS")' <<<"$checks" >/dev/null; then
          if ! final=$(view_pr); then
            errors=$((errors + 1))
            echo "$(date +%H:%M:%S)  could not confirm PR head ($errors/$MAX_ERRORS)" >&2
          else
            errors=0
            check_pr_state "$final"
            final_head=$(jq -r .headRefOid <<<"$final")
            if [ "$final_head" != "$head" ]; then
              echo "new push: head $head -> $final_head; discarded checks read for the previous head"
              head=$final_head
            else
              echo "GREEN: required CI/verify succeeded for head $head (run $run_id attempt $attempt)"
              echo "  $(jq -r .html_url <<<"$verify")"
              exit 0
            fi
          fi
        else
          errors=0
          echo "$(date +%H:%M:%S)  required checks do not yet confirm CI run $run_id attempt $attempt for head $head — waiting"
        fi
      fi
    fi
  fi

  [ "$errors" -lt "$MAX_ERRORS" ] || { echo "aborting after $MAX_ERRORS consecutive GitHub/API errors" >&2; exit 5; }
  [ "$(date +%s)" -lt "$deadline" ] || { echo "timed out after $TIMEOUT min waiting for head $head"; exit 2; }
  sleep "$INTERVAL"
done
