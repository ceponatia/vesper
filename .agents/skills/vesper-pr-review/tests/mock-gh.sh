#!/usr/bin/env bash
set -u

scenario=${TEST_SCENARIO:?}
state_dir=${TEST_STATE_DIR:?}
head_a=aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa
head_b=bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb
reviewer='chatgpt-codex-connector[bot]'
printf '%s\n' "$*" >>"$state_dir/calls"

next_count() {
  local name=$1 file="$state_dir/$1"
  local count=0
  [ ! -f "$file" ] || read -r count <"$file"
  count=$((count + 1))
  printf '%s\n' "$count" >"$file"
  printf '%s\n' "$count"
}

pr_json() {
  local head=$1
  printf '{"state":"OPEN","isDraft":false,"mergeable":"MERGEABLE","mergeStateStatus":"CLEAN","headRefOid":"%s","headRefName":"fixture","headRepository":{"nameWithOwner":"ceponatia/vesper"},"number":1,"url":"https://example.test/pr/1","title":"fixture","reviewRequests":[],"assignees":[]}\n' "$head"
}

if [ "$1 $2" = "pr view" ]; then
  if [[ " $* " == *" --jq .headRefOid "* ]]; then
    printf '%s\n' "$head_a"
  elif [ "$scenario" = wait-stale ]; then
    count=$(next_count views)
    if [ "$count" -eq 1 ]; then pr_json "$head_a"; else pr_json "$head_b"; fi
  else
    pr_json "$head_a"
  fi
  exit 0
fi

if [ "$1 $2" = "pr checks" ]; then
  case "$scenario" in
    wait-pending)
      count=$(next_count checks)
      if [ "$count" -eq 1 ]; then
        printf '[{"name":"verify","workflow":"CI","bucket":"pending","state":"IN_PROGRESS","event":"pull_request","link":"https://example.test/run/1/job/10"}]\n'
        exit 8
      fi
      printf '[{"name":"verify","workflow":"CI","bucket":"pass","state":"SUCCESS","event":"pull_request","link":"https://example.test/run/1/job/10"}]\n'
      ;;
    wait-failing|wait-stale)
      if [ "$scenario" = wait-stale ] && [ "$(next_count checks)" -eq 1 ]; then
        printf '[{"name":"verify","workflow":"CI","bucket":"pass","state":"SUCCESS","event":"pull_request","link":"https://example.test/run/old"}]\n'
        exit 0
      fi
      printf '[{"name":"verify","workflow":"CI","bucket":"fail","state":"FAILURE","event":"pull_request","link":"https://example.test/run/new"}]\n'
      exit 1
      ;;
    wait-superseded|wait-cancelled|wait-rerun-old-green)
      count=$(next_count checks)
      if [ "$scenario" = wait-rerun-old-green ]; then
        printf '[{"name":"verify","workflow":"CI","bucket":"pass","state":"SUCCESS","event":"pull_request","link":"https://example.test/run/1/job/10"}]\n'
        exit 0
      fi
      old='{"name":"verify","workflow":"CI","bucket":"cancel","state":"CANCELLED","event":"pull_request","link":"https://example.test/run/1/job/10"}'
      if [ "$scenario" = wait-superseded ] && [ "$count" -gt 1 ]; then
        printf '[%s,{"name":"verify","workflow":"CI","bucket":"pass","state":"SUCCESS","event":"pull_request","link":"https://example.test/run/2/job/20"}]\n' "$old"
      else
        printf '[%s]\n' "$old"
      fi
      exit 1
      ;;
    wait-unrelated)
      printf '[{"name":"documentation checks","workflow":"CI","bucket":"pass","state":"SUCCESS","event":"pull_request","link":"https://example.test/run/1/job/10"}]\n'
      ;;
    wait-required-peer-fail)
      printf '[{"name":"verify","workflow":"CI","bucket":"pass","state":"SUCCESS","event":"pull_request","link":"https://example.test/run/1/job/10"},{"name":"security","workflow":"Security","bucket":"fail","state":"FAILURE","event":"pull_request","link":"https://example.test/run/2"}]\n'
      exit 1
      ;;
    wait-no-checks)
      echo 'no checks reported on the branch' >&2
      exit 1
      ;;
    wait-no-required-checks)
      # gh 2.101.0's actual wording for the same transient state — inserts
      # "required" between "no" and "checks", breaking a grep for the older
      # phrasing above.
      echo "no required checks reported on the 'main' branch" >&2
      exit 1
      ;;
    *)
      printf '[{"name":"verify","workflow":"CI","bucket":"pass","state":"SUCCESS"}]\n'
      ;;
  esac
  exit 0
fi

ci_run() {
  printf '{"id":%s,"run_number":%s,"run_attempt":%s,"status":"%s","conclusion":"%s","head_sha":"%s","head_branch":"fixture","head_repository":{"full_name":"ceponatia/vesper"},"event":"pull_request","pull_requests":[]}\n' \
    "$1" "$1" "$2" "$3" "$4" "$head_a"
}

if [ "$1" = api ] && [[ " $* " == *"/actions/workflows/ci.yml/runs "* ]]; then
  case "$scenario" in
    wait-pending)
      if [ "$(cat "$state_dir/checks")" -eq 1 ]; then run=$(ci_run 1 1 in_progress none)
      else run=$(ci_run 1 1 completed success); fi
      ;;
    wait-failing) run=$(ci_run 1 1 completed failure) ;;
    wait-cancelled) run=$(ci_run 1 1 completed cancelled) ;;
    wait-rerun-old-green) run=$(ci_run 1 2 in_progress none) ;;
    wait-superseded)
      if [ "$(cat "$state_dir/checks")" -eq 1 ]; then newer=$(ci_run 2 1 queued none)
      else newer=$(ci_run 2 1 completed success); fi
      # Deliberately place the obsolete run first; source ordering alone is
      # not evidence that a check belongs to the newest run.
      printf '{"total_count":2,"workflow_runs":[%s,%s]}\n' "$(ci_run 1 1 completed cancelled)" "$newer"
      exit 0
      ;;
    *) echo "unexpected CI run fixture: $scenario" >&2; exit 97 ;;
  esac
  printf '{"total_count":1,"workflow_runs":[%s]}\n' "$run"
  exit 0
fi

if [ "$1" = api ] && [[ " $*" =~ /actions/runs/([12])/attempts/1/jobs ]]; then
  id=${BASH_REMATCH[1]}
  printf '{"total_count":1,"jobs":[{"name":"verify","run_id":%s,"run_attempt":1,"status":"completed","conclusion":"success","head_sha":"%s","html_url":"https://example.test/run/%s/job/%s0"}]}\n' \
    "$id" "$head_a" "$id" "$id"
  exit 0
fi

if [ "$1" = api ] && [[ " $* " == *" graphql "* ]]; then
  if [ "$scenario" = review-old-open-clean ]; then
    printf '{"data":{"repository":{"pullRequest":{"reviewThreads":{"pageInfo":{"hasNextPage":false,"endCursor":null},"nodes":[{"id":"PRRT_old","isResolved":false,"isOutdated":true,"path":"old.ts","line":1,"comments":{"nodes":[{"databaseId":5,"author":{"login":"%s"},"body":"old finding","url":"https://example.test/thread","createdAt":"2025-12-31T00:00:00Z"}]}}]}}}}}\n' "$reviewer"
    exit 0
  fi
  printf '{"data":{"repository":{"pullRequest":{"reviewThreads":{"pageInfo":{"hasNextPage":false,"endCursor":null},"nodes":[]}}}}}\n'
  exit 0
fi

if [ "$1" = api ] && [[ "$*" == *"pulls/1/reviews?per_page=100"* ]]; then
  case "$scenario" in
    review-findings)
      printf '[[{"user":{"login":"%s"},"state":"COMMENTED","submitted_at":"2026-01-01T00:02:00Z","commit_id":"%s","body":"finding"}]]\n' "$reviewer" "$head_a"
      ;;
    review-stale)
      printf '[[{"user":{"login":"%s"},"state":"COMMENTED","submitted_at":"2026-01-01T00:02:00Z","commit_id":"%s","body":"finding"}]]\n' "$reviewer" "$head_b"
      ;;
    review-approved)
      printf '[[{"user":{"login":"%s"},"state":"COMMENTED","submitted_at":"2026-01-01T00:01:00Z","commit_id":"%s","body":"old finding"},{"user":{"login":"%s"},"state":"APPROVED","submitted_at":"2026-01-01T00:02:00Z","commit_id":"%s","body":"approved"}]]\n' "$reviewer" "$head_a" "$reviewer" "$head_a"
      ;;
    review-dismissed)
      printf '[[{"user":{"login":"%s"},"state":"DISMISSED","submitted_at":"2026-01-01T00:02:00Z","commit_id":"%s","body":"dismissed"}]]\n' "$reviewer" "$head_a"
      ;;
    *) printf '[[]]\n' ;;
  esac
  exit 0
fi

if [ "$1" = api ] && [[ "$*" == *"issues/1/comments?per_page=100"* ]]; then
  trigger=$(printf '{"id":42,"user":{"login":"ceponatia"},"created_at":"2026-01-01T00:01:00Z","body":"@codex review\\nHead: %s"}' "$head_a")
  legacy='{"id":42,"user":{"login":"ceponatia"},"created_at":"2026-01-01T00:01:00Z","body":"@codex review"}'
  bot_current=$(printf '{"id":43,"user":{"login":"%s"},"created_at":"2026-01-01T00:02:00Z","body":"Review status for `%s`"}' "$reviewer" "${head_a:0:10}")
  clean=$(printf '{"id":44,"user":{"login":"%s"},"created_at":"2026-01-01T00:02:00Z","body":"Codex Review: Did not find any major issues. Reviewed commit: `%s`"}' "$reviewer" "${head_a:0:10}")
  case "$scenario" in
    review-clean|review-old-open-clean) printf '[[%s,%s]]\n' "$trigger" "$clean" ;;
    review-impostor|review-trusted-reaction) printf '[[%s,%s]]\n' "$trigger" "$bot_current" ;;
    review-pending) printf '[[%s]]\n' "$trigger" ;;
    review-legacy) printf '[[%s]]\n' "$legacy" ;;
    *) printf '[[]]\n' ;;
  esac
  exit 0
fi

if [ "$1" = api ] && [[ "$*" == *"commits/${head_a:0:10}"* ]] && [[ " $* " == *" --jq .sha "* ]]; then
  printf '%s\n' "$head_a"
  exit 0
fi

if [ "$1" = api ] && [[ "$*" == *"commits/$head_a"* ]]; then
  if [[ " $* " == *" --jq .sha "* ]]; then printf '%s\n' "$head_a"; else printf '2026-01-01T00:00:00Z\n'; fi
  exit 0
fi

if [ "$1" = api ] && [[ "$*" == *"issues/comments/42/reactions?per_page=100"* ]]; then
  case "$scenario" in
    review-impostor) printf '[[{"user":{"login":"someone-else"},"content":"+1"}]]\n' ;;
    review-trusted-reaction) printf '[[{"user":{"login":"%s"},"content":"+1"}]]\n' "$reviewer" ;;
    *) printf '[[]]\n' ;;
  esac
  exit 0
fi

echo "unexpected mock gh call: $*" >&2
exit 97
