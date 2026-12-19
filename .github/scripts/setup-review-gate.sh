#!/usr/bin/env bash
# Sets up what the review gate needs on a GitHub repository: the
# needs-deep-review label, merge settings, a ruleset per protected branch
# that requires the "Review gate" check, the review token secret, and the
# Claude GitHub App. Under gitflow it also creates a develop branch GitHub
# lacks, at the head of main, when main is the default branch and no --branch
# is given. With --check it changes nothing: it reports every missing piece
# and exits 1 when any is missing.
#
# No ruleset is created or repaired until the default branch holds
# .github/scripts/review_gate.py: before the first setup PR merges there, the gate
# cannot pass, and a ruleset requiring it would leave that PR unmergeable.
#
# Needs the gh CLI, logged in with admin access to the repository. Run it
# from the repository folder, or pass --repo OWNER/NAME.

set -euo pipefail

# GitHub Actions: the app that reports the workflows' checks.
readonly ACTIONS_APP_ID=15368
readonly LABEL="needs-deep-review"
readonly TOKEN_SECRET="CLAUDE_CODE_OAUTH_TOKEN"
readonly KEY_SECRET="ANTHROPIC_API_KEY"
readonly KEY_SPEND="the key bills every review at API prices while its Console organization has credit; auto-reload buys more as it runs low, so keep a monthly spend limit in the Claude Console, on the organization, or on a workspace of the key's own (the default workspace cannot have one)"
# Kept current only under `checks: two` in .github/review-gate.yml. Under
# `checks: one` nothing reports it, so a branch rule requiring it blocks
# every PR.
readonly OLD_DEEP_CHECK="Claude On-Demand"
readonly BRANCH_RE='^[A-Za-z0-9._/-]+$'
readonly CHECK_RE='^[A-Za-z0-9 ._,()/:+-]+$'

MODE=setup
REPO=""
BRANCHES=()
# Whether --branch named the branches, so none is added to them.
BRANCHES_NAMED=true
REQUIRED=("Review gate")
MERGE_STYLE=""
# Whether release, hotfix and cascade PRs run between main and develop: the
# saved branching answer, or whether a develop branch exists without one.
GITFLOW=false
SAVED_BRANCHING=""
APPROVALS=0
ACCOUNTS=1
DEFAULT_BRANCH=""
GATE_CHECKS=one
# Whether the default branch holds the gate's script. Until the first
# setup PR merges, the gate cannot pass there, so no ruleset is touched.
GATE_LANDED=false
GAPS=0

usage() {
  cat << 'EOF'
Usage: setup-review-gate.sh [--check] [options]

  --check              Report what is missing and change nothing. Exits 1
                       when anything is missing.
  --repo OWNER/NAME    The repository (default: the one in this folder).
  --branch NAME        A branch to protect; repeat for more (default: the
                       default branch, plus develop when it exists, or main
                       when develop is the default). Named branches also
                       turn off creating a missing develop: it is reported.
  --require NAME       Another check the branches require besides
                       "Review gate"; repeat for more.
  --merge-style STYLE  merge, squash or rebase: how work PRs merge (default:
                       mergeStyle in this folder's .bindwright/project.json,
                       else merge). Under gitflow (branching there, else a
                       develop branch), main takes merge commits only and
                       develop takes them too, for release, hotfix and
                       cascade PRs.
  --approvals N        Approvals a PR needs besides the gate, 0 to 9
                       (default: 0, for a single maintainer).
  --accounts N         Claude accounts the reviews use, 1 to 5 (default: 1).
                       Accounts 2 and up each need their own token secret,
                       CLAUDE_CODE_OAUTH_TOKEN_2 and so on;
                       set-review-tokens.sh sets them in every repository.
EOF
}

die() {
  echo "error: $*" >&2
  exit 2
}

ok() { printf '  ok       %s\n' "$*"; }
fixed() { printf '  set up   %s\n' "$*"; }
note() { printf '  note     %s\n' "$*"; }
missing() {
  printf '  MISSING  %s\n' "$*"
  GAPS=$((GAPS + 1))
}

parse_args() {
  while [ $# -gt 0 ]; do
    case "$1" in
      --check) MODE=check ;;
      --repo) REPO=${2:?--repo needs OWNER/NAME}; shift ;;
      --branch) BRANCHES+=("${2:?--branch needs a name}"); shift ;;
      --require) REQUIRED+=("${2:?--require needs a check name}"); shift ;;
      --merge-style) MERGE_STYLE=${2:?--merge-style needs a value}; shift ;;
      --approvals) APPROVALS=${2:?--approvals needs a number}; shift ;;
      --accounts) ACCOUNTS=${2:?--accounts needs a number}; shift ;;
      -h | --help) usage; exit 0 ;;
      *) usage >&2; die "unknown option: $1" ;;
    esac
    shift
  done
  MERGE_STYLE=${MERGE_STYLE:-$(saved_answer mergeStyle)}
  MERGE_STYLE=${MERGE_STYLE:-merge}
  validate_args
}

# A text answer setup saved under "advanced" in this folder's
# .bindwright/project.json, or nothing without one, when the file or its
# "advanced" is not an object, or when the answer is not printable ASCII.
# Setup runs on Python 3.8+ or Node, so either parses the file, and both give
# the same result for any file RFC 8259 asks a JSON parser to accept, short of
# nesting deeper than a parser supports, a limit it leaves to each one.
saved_answer() {
  local root file py
  root=$(git rev-parse --show-toplevel 2> /dev/null) || root=.
  file="$root/.bindwright/project.json"
  [ -f "$file" ] || return 0
  for py in python3 python py; do
    if "$py" -I -c 'import sys; sys.exit(sys.version_info < (3, 8))' > /dev/null 2>&1; then
      "$py" -I -c 'import json, sys
def refuse(constant):
    raise ValueError(constant)
with open(sys.argv[1], encoding="utf-8-sig") as answers:
    data = json.load(answers, parse_constant=refuse, parse_int=float)
advanced = data.get("advanced") if isinstance(data, dict) else None
value = advanced.get(sys.argv[2]) if isinstance(advanced, dict) else None
if isinstance(value, str) and all(" " <= c <= "~" for c in value):
    sys.stdout.write(value)' "$file" "$1" 2> /dev/null || die "$file could not be read as JSON"
      return 0
    fi
  done
  command -v node > /dev/null || die "reading $file needs Python 3.8+ or Node"
  node -e 'const [file, key] = process.argv.slice(1);
const text = new TextDecoder("utf-8", { fatal: true }).decode(require("fs").readFileSync(file));
const data = JSON.parse(text);
const isObject = (value) => typeof value === "object" && value !== null && !Array.isArray(value);
const advanced = isObject(data) ? data.advanced : undefined;
const value = isObject(advanced) ? advanced[key] : undefined;
if (typeof value === "string" && /^[ -~]*$/.test(value)) process.stdout.write(value);' "$file" "$1" \
    2> /dev/null || die "$file could not be read as JSON"
}

# Names end up inside jq programs and JSON text, so anything that could
# break out of a quoted string is refused.
validate_args() {
  local name repo_re='^[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+$'
  case "$MERGE_STYLE" in
    merge | squash | rebase) ;;
    *) die "--merge-style takes merge, squash or rebase" ;;
  esac
  [[ $APPROVALS =~ ^[0-9]$ ]] || die "--approvals takes a number from 0 to 9"
  [[ $ACCOUNTS =~ ^[1-5]$ ]] || die "--accounts takes a number from 1 to 5"
  [[ -z $REPO || $REPO =~ $repo_re ]] || die "--repo takes OWNER/NAME"
  for name in ${BRANCHES[@]+"${BRANCHES[@]}"}; do
    [[ $name =~ $BRANCH_RE ]] || die "unsupported branch name: $name"
  done
  for name in "${REQUIRED[@]}"; do
    [[ $name =~ $CHECK_RE ]] || die "unsupported check name: $name"
  done
}

# Whether GitHub holds the branch. Only GitHub's "not found" means it is
# absent; any other failure stops here, so a read that failed never passes for
# a missing branch.
branch_exists() {
  local err
  err=$(gh api "repos/$REPO/branches/$1" --silent 2>&1) && return 0
  [[ $err == *"HTTP 404"* ]] || die "cannot read whether $REPO holds $1: $err"
  return 1
}

preflight() {
  local admin
  command -v gh > /dev/null || die "the gh CLI is not installed"
  if [ -z "$REPO" ]; then
    REPO=$(gh repo view --json nameWithOwner --jq .nameWithOwner) \
      || die "no GitHub repository here; pass --repo OWNER/NAME"
  fi
  admin=$(gh api "repos/$REPO" --jq .permissions.admin) || die "cannot read $REPO"
  [ "$admin" = true ] || die "$REPO: reading and changing its settings needs admin access"
  DEFAULT_BRANCH=$(gh api "repos/$REPO" --jq .default_branch)
  local has_develop=false
  if branch_exists develop; then has_develop=true; fi
  SAVED_BRANCHING=$(saved_answer branching)
  case "$SAVED_BRANCHING" in
    gitflow) GITFLOW=true ;;
    trunk) GITFLOW=false ;;
    *) GITFLOW=$has_develop ;;
  esac
  if [ ${#BRANCHES[@]} -eq 0 ]; then
    BRANCHES_NAMED=false
    BRANCHES=("$DEFAULT_BRANCH")
    if [ "$DEFAULT_BRANCH" != develop ] && [ "$has_develop" = true ]; then
      BRANCHES+=(develop)
    elif [ "$DEFAULT_BRANCH" = develop ] && branch_exists main; then
      BRANCHES+=(main)
    fi
  fi
}

# The `checks` setting from the repository's .github/review-gate.yml on its
# default branch; "one" when the file or the line is absent.
read_gate_checks() {
  local text value
  text=$(gh api -H "Accept: application/vnd.github.raw" \
    "repos/$REPO/contents/.github/review-gate.yml" 2> /dev/null) || text=""
  value=$(sed -nE 's/^checks:[[:space:]]*(one|two)([[:space:]#].*)?$/\1/p' <<< "$text")
  GATE_CHECKS=${value:-one}
}

# Whether the default branch holds the gate's script, the same file the review
# workflow looks for on a PR's base. Only GitHub's "not found" means it has
# not landed; any other failure stops here, so a read that failed never holds
# or loosens a protected repo's rulesets.
read_gate_landed() {
  local err
  if err=$(gh api "repos/$REPO/contents/.github/scripts/review_gate.py" --silent 2>&1); then
    GATE_LANDED=true
  elif [[ $err != *"HTTP 404"* ]]; then
    die "cannot read whether $DEFAULT_BRANCH holds .github/scripts/review_gate.py: $err"
  fi
}

step_label() {
  if gh api "repos/$REPO/labels/$LABEL" --silent 2> /dev/null; then
    ok "label $LABEL"
  elif [ "$MODE" = check ]; then
    missing "label $LABEL (the workflow adds it to PRs that owe a deep review)"
  else
    gh label create "$LABEL" -R "$REPO" --color B60205 \
      --description "The routine review asked for a deep review" > /dev/null
    fixed "label $LABEL"
  fi
}

# The merge methods a branch's PRs may use, in alphabetical order. Under
# gitflow, release, hotfix and cascade PRs need merge commits whatever work
# PRs use: main takes only those, develop takes them beside the style.
merge_methods() {
  if [ "$GITFLOW" = false ]; then
    echo "$MERGE_STYLE"
  elif [ "$1" = develop ] && [ "$MERGE_STYLE" != merge ]; then
    echo "merge $MERGE_STYLE"
  else
    echo merge
  fi
}

# The merge methods a ruleset's pull_request rule allows: every list of the
# branches it covers, in alphabetical order, since one rule cannot tell those
# branches apart. Develop and the default branch count even when --branch
# leaves them out, so a run for one branch never narrows another's PRs.
ruleset_methods() {
  local branch method all="" out=""
  for branch in "${BRANCHES[@]}" "$DEFAULT_BRANCH" develop; do
    if [ "$(gh api "repos/$REPO/rulesets/$1" --jq "$(covers_filter "$branch")")" = true ]; then
      all+=" $(merge_methods "$branch")"
    fi
  done
  for method in merge rebase squash; do
    [[ "$all " == *" $method "* ]] && out+="$method "
  done
  echo "${out% }"
}

# A list of merge methods as a JSON array, for a ruleset's pull_request rule.
methods_json() {
  local method sep="" out="["
  for method in $1; do
    out+="$sep\"$method\""
    sep=", "
  done
  echo "$out]"
}

# allow_merge_commit, allow_squash_merge and allow_rebase_merge. The repository's
# settings switch a method on for every branch and the rulesets narrow it per
# branch, so they allow develop's list, the widest; a method the settings leave
# off but a ruleset requires blocks every merge.
merge_flags() {
  local method out="" methods=" $(merge_methods develop) "
  for method in merge squash rebase; do
    if [[ $methods == *" $method "* ]]; then out+="true "; else out+="false "; fi
  done
  echo "${out% }"
}

step_merge() {
  local want have m s r methods what
  methods=$(merge_methods develop)
  what="merge settings: ${methods// / and } only, branch deleted on merge"
  want="$(merge_flags) true"
  have=$(gh api "repos/$REPO" --jq '[.allow_merge_commit, .allow_squash_merge,
    .allow_rebase_merge, .delete_branch_on_merge] | map(tostring) | join(" ")')
  if [ "$have" = "$want" ]; then
    ok "$what"
  elif [ "$MODE" = check ]; then
    missing "$what"
  else
    read -r m s r <<< "$(merge_flags)"
    gh api -X PATCH "repos/$REPO" -F allow_merge_commit="$m" -F allow_squash_merge="$s" \
      -F allow_rebase_merge="$r" -F delete_branch_on_merge=true --silent
    fixed "$what"
  fi
}

step_secrets() {
  local names
  names=$(gh secret list -R "$REPO" --json name --jq '.[].name')
  if grep -qxF "$TOKEN_SECRET" <<< "$names"; then
    ok "secret $TOKEN_SECRET"
  elif grep -qxF "$KEY_SECRET" <<< "$names"; then
    if grep -qE "^${TOKEN_SECRET}_[2-5]$" <<< "$names"; then
      ok "secret $KEY_SECRET, with no first account token: the first attempts run on the API key, the backup on a later account"
    else
      ok "secret $KEY_SECRET, with no account token: every review runs on the API key"
    fi
    note "$KEY_SPEND"
    step_account_secrets "$names"
    return
  elif grep -qE "^${TOKEN_SECRET}_[2-5]$" <<< "$names"; then
    ok "no $TOKEN_SECRET, with a later account's token: every review runs on the first later account"
  elif [ "$MODE" = setup ] && [ -t 0 ]; then
    echo "  Paste the token that 'claude setup-token' prints:"
    gh secret set "$TOKEN_SECRET" -R "$REPO"
    fixed "secret $TOKEN_SECRET"
  else
    missing "secret $TOKEN_SECRET (get it with 'claude setup-token', then" \
      "run: gh secret set $TOKEN_SECRET -R $REPO)"
  fi
  step_account_secrets "$names"
  if grep -qxF "$KEY_SECRET" <<< "$names"; then
    ok "secret $KEY_SECRET (every review's first run goes to the key, before the subscription)"
    note "$KEY_SPEND"
  else
    note "no $KEY_SECRET secret: reviews run on the subscription only (optional)"
  fi
}

# Accounts 2 to 5: the review workflows try them in order when the first
# account has no room left. One set beyond --accounts is still used, so it is
# reported, never removed.
step_account_secrets() {
  local i name names=$1
  for i in 2 3 4 5; do
    name="${TOKEN_SECRET}_$i"
    if grep -qxF "$name" <<< "$names"; then
      ok "secret $name (account $i)"
    elif [ "$i" -gt "$ACCOUNTS" ]; then
      continue
    elif [ "$MODE" = setup ] && [ -t 0 ]; then
      echo "  Paste the token that 'claude setup-token' prints, signed in to account $i:"
      gh secret set "$name" -R "$REPO"
      fixed "secret $name (account $i)"
    else
      missing "secret $name (account $i: 'claude setup-token' signed in to that account," \
        "then run: gh secret set $name -R $REPO, or set-review-tokens.sh for every repository)"
    fi
  done
}

# A personal account gives gh no way to list installed apps, so the proof
# is a comment the app posted here, or an organization installation.
step_app() {
  local seen
  seen=$(gh api "repos/$REPO/issues/comments?sort=created&direction=desc&per_page=100" \
    --jq '[.[] | select(.user.login == "claude[bot]")] | length')
  if [ "${seen:-0}" -gt 0 ]; then
    ok "Claude GitHub App (it has commented here)"
    return
  fi
  if [ "$(gh api "repos/$REPO" --jq .owner.type)" = Organization ] \
    && gh api "orgs/${REPO%%/*}/installations" --jq '.installations[].app_slug' \
      2> /dev/null | grep -qx claude; then
    ok "Claude GitHub App (installed on the organization)"
    return
  fi
  note "Claude GitHub App not confirmed: install it from https://github.com/apps/claude" \
    "for $REPO, or run /install-github-app in Claude Code"
}

# A jq filter that is true when a ruleset is active and names the branch.
# Only exact names count, not patterns such as refs/heads/release/*.
covers_filter() {
  local ref="refs/heads/$1" default=""
  [ "$1" = "$DEFAULT_BRANCH" ] && default=' or . == "~DEFAULT_BRANCH"'
  echo ".enforcement == \"active\" and .target == \"branch\"
    and ((.conditions.ref_name.include // []) | any(. == \"$ref\" or . == \"~ALL\"$default))
    and ((.conditions.ref_name.exclude // []) | index(\"$ref\") | not)"
}

# The repository's own rulesets that protect the branch, one id per line.
rulesets_for() {
  local id filter
  filter=$(covers_filter "$1")
  for id in $(gh api "repos/$REPO/rulesets?per_page=100" \
    --jq '.[] | select(.source_type == "Repository") | .id'); do
    if [ "$(gh api "repos/$REPO/rulesets/$id" --jq "$filter")" = true ]; then
      echo "$id"
    fi
  done
}

# What the branch's rulesets lack, one line per gap; nothing when covered.
branch_gaps() {
  local ids id rule name allowed want types="" checks="" methods="" bypass=0 wrong=""
  ids=$(rulesets_for "$1")
  if [ -z "$ids" ]; then
    echo "no active ruleset"
    return
  fi
  for id in $ids; do
    types+=" $(gh api "repos/$REPO/rulesets/$id" --jq '[.rules[].type] | join(" ")') "
    checks+=$(gh api "repos/$REPO/rulesets/$id" --jq '.rules[]
      | select(.type == "required_status_checks")
      | .parameters.required_status_checks[].context')$'\n'
    # A pull_request rule without the list allows every method.
    methods=$(gh api "repos/$REPO/rulesets/$id" --jq '.rules[] | select(.type == "pull_request")
      | .parameters.allowed_merge_methods // ["merge", "rebase", "squash"] | sort | join(" ")')
    if [ -n "$methods" ] && [ -z "$wrong" ]; then
      want=$(ruleset_methods "$id")
      while IFS= read -r allowed; do
        [ "$allowed" = "$want" ] || wrong="${want// / and } only (a pull_request rule allows ${allowed// / and })"
      done <<< "$methods"
    fi
    bypass=$((bypass + $(gh api "repos/$REPO/rulesets/$id" --jq '.bypass_actors | length')))
  done
  for rule in deletion non_fast_forward pull_request; do
    [[ $types == *" $rule "* ]] || echo "rule $rule"
  done
  [ -z "$wrong" ] || echo "merge methods: $wrong"
  for name in "${REQUIRED[@]}"; do
    grep -qxF "$name" <<< "$checks" || echo "required check \"$name\""
  done
  if [ "$GATE_CHECKS" = one ] && grep -qxF "$OLD_DEEP_CHECK" <<< "$checks"; then
    echo "drop required check \"$OLD_DEEP_CHECK\" (nothing reports it under checks: one)"
  fi
  [ "$bypass" -eq 0 ] || echo "no bypass actors (has $bypass)"
}

pr_rule() {
  echo "{\"type\": \"pull_request\", \"parameters\": {
    \"required_approving_review_count\": $APPROVALS, \"dismiss_stale_reviews_on_push\": true,
    \"require_code_owner_review\": false, \"require_last_push_approval\": false,
    \"required_review_thread_resolution\": false, \"allowed_merge_methods\": $(methods_json "$1")}}"
}

# The required checks as a JSON array, each reported by GitHub Actions.
checks_json() {
  local name sep="" out="["
  for name in "${REQUIRED[@]}"; do
    out+="$sep{\"context\": \"$name\", \"integration_id\": $ACTIONS_APP_ID}"
    sep=", "
  done
  echo "$out]"
}

new_ruleset() {
  cat << EOF
{"name": "$1-protection", "target": "branch", "enforcement": "active",
 "conditions": {"ref_name": {"include": ["refs/heads/$1"], "exclude": []}},
 "bypass_actors": [],
 "rules": [{"type": "deletion"}, {"type": "non_fast_forward"}, $(pr_rule "$(merge_methods "$1")"),
   {"type": "required_status_checks", "parameters": {
     "strict_required_status_checks_policy": false,
     "required_status_checks": $(checks_json)}}]}
EOF
}

# A jq step that appends the rule ($2) when no rule of its type ($1) exists.
ensure_rule() {
  echo "(if any(.[]; .type == \"$1\") then . else . + [$2] end) |"
}

# A jq program that repairs a ruleset read from the API. "full" adds the
# missing rules and checks; "strip" only removes bypass actors and the old
# deep check, for the branch's other rulesets. Both give any pull_request rule
# the merge methods $2, since GitHub allows only what every rule on the branch
# allows.
fix_filter() {
  local ensure="" add="[]" drop="." keep
  local no_checks='{"type": "required_status_checks", "parameters": {
    "strict_required_status_checks_policy": false, "required_status_checks": []}}'
  if [ "$1" = full ]; then
    ensure="$(ensure_rule deletion '{"type": "deletion"}')
      $(ensure_rule non_fast_forward '{"type": "non_fast_forward"}')
      $(ensure_rule pull_request "$(pr_rule "$2")")
      $(ensure_rule required_status_checks "$no_checks")"
    add=$(checks_json)
  fi
  if [ "$GATE_CHECKS" = one ]; then
    drop="map(select(.context != \"$OLD_DEEP_CHECK\"))"
  fi
  # $have and $c are jq variables, not shell ones.
  # shellcheck disable=SC2016
  keep='. as $have | . + ['"$add"'[] | select(.context as $c | $have | all(.context != $c))]'
  echo "{name, target, enforcement, conditions, bypass_actors: [], rules: (.rules | $ensure
    map(if .type == \"required_status_checks\"
      then .parameters.required_status_checks |= ($drop | $keep)
      elif .type == \"pull_request\"
      then .parameters.allowed_merge_methods = $(methods_json "$2") else . end))}"
}

apply_ruleset() {
  local ids id mode primary=""
  ids=$(rulesets_for "$1")
  if [ -z "$ids" ]; then
    new_ruleset "$1" | gh api -X POST "repos/$REPO/rulesets" --input - --silent
    return
  fi
  # The full repair goes to the ruleset that already requires checks, so the
  # branch's other rulesets keep to their own purpose.
  for id in $ids; do
    if [ "$(gh api "repos/$REPO/rulesets/$id" \
      --jq 'any(.rules[]; .type == "required_status_checks")')" = true ]; then
      primary=$id
      break
    fi
  done
  primary=${primary:-${ids%%$'\n'*}}
  for id in $ids; do
    mode="strip"
    if [ "$id" = "$primary" ]; then mode="full"; fi
    gh api "repos/$REPO/rulesets/$id" --jq "$(fix_filter "$mode" "$(ruleset_methods "$id")")" \
      | gh api -X PUT "repos/$REPO/rulesets/$id" --input - --silent
  done
}

# Before the default branch holds the gate's files, no ruleset is created or
# repaired: one that required the gate would leave the first setup PR, and the
# cascade after it, unmergeable. A ruleset that already requires it is named.
hold_ruleset() {
  local requires_gate=false
  if [ -z "$2" ]; then
    requires_gate=true
  elif [ "$2" != "no active ruleset" ] && ! grep -qF 'required check "Review gate"' <<< "$2"; then
    requires_gate=true
  fi
  if [ "$requires_gate" = true ]; then
    missing "ruleset on $1 requires \"Review gate\" before $DEFAULT_BRANCH holds the" \
      "gate's files, so the first setup PR cannot merge; take that check off" \
      "(Settings, then Rules), merge the PR, then run this again"
  else
    missing "ruleset on $1: waits until $DEFAULT_BRANCH holds the gate's files;" \
      "merge the first setup PR into $DEFAULT_BRANCH, then run this again"
  fi
}

step_rulesets() {
  local branch gaps gap
  for branch in "${BRANCHES[@]}"; do
    gaps=$(branch_gaps "$branch")
    if [ "$GATE_LANDED" = false ]; then
      hold_ruleset "$branch" "$gaps"
      continue
    fi
    if [ -n "$gaps" ] && [ "$MODE" = setup ]; then
      apply_ruleset "$branch"
      gaps=$(branch_gaps "$branch")
      [ -n "$gaps" ] || { fixed "ruleset on $branch"; continue; }
    fi
    if [ -z "$gaps" ]; then
      ok "ruleset on $branch"
      continue
    fi
    while IFS= read -r gap; do
      missing "ruleset on $branch: $gap"
    done <<< "$gaps"
  done
}

# Under gitflow both long-lived branches live on GitHub. A missing develop is
# created in one state only: main is the default branch and no --branch names
# what to protect. It is cut at main's head through the API, which adds a
# branch only at a commit GitHub holds and never moves one that exists. Every
# other missing branch is only reported.
step_branches() {
  local other head
  [ "$SAVED_BRANCHING" = gitflow ] || return 0
  if [ "$DEFAULT_BRANCH" = develop ]; then other=main; else other=develop; fi
  if ! branch_exists "$DEFAULT_BRANCH"; then
    missing "branch $other: $REPO holds no commit yet, and GitHub adds a branch only at one it holds; push $DEFAULT_BRANCH first"
    return 0
  fi
  if branch_exists "$other"; then
    ok "branch $other"
    return 0
  fi
  # Gitflow cuts develop from main, never main from develop.
  if [ "$other" != develop ]; then
    missing "branch $other: not on GitHub, and gitflow never cuts it from develop; push it from your release commit"
    return 0
  fi
  if [ "$DEFAULT_BRANCH" != main ]; then
    missing "branch develop: not on GitHub, and gitflow cuts it only from main, not $DEFAULT_BRANCH"
    return 0
  fi
  if [ "$MODE" != setup ] || [ "$BRANCHES_NAMED" = true ]; then
    missing "branch develop: not on GitHub; run this without --check or --branch to create it at main's head. The person runs that one, as ! bash .github/scripts/setup-review-gate.sh, since the project's deny rules refuse the session a push to develop"
    return 0
  fi
  head=$(gh api "repos/$REPO/branches/main" --jq .commit.sha) || die "cannot read main on $REPO"
  gh api -X POST "repos/$REPO/git/refs" -f "ref=refs/heads/develop" -f "sha=$head" --silent \
    || die "cannot create develop on $REPO"
  fixed "branch develop, at the head of main"
  BRANCHES+=(develop)
}

main() {
  parse_args "$@"
  preflight
  read_gate_checks
  read_gate_landed
  echo "Review gate on $REPO ($MODE)"
  step_branches
  step_label
  step_merge
  step_secrets
  step_app
  step_rulesets
  if [ "$GAPS" -gt 0 ]; then
    echo "$GAPS missing."
    exit 1
  fi
  echo "All set."
}

main "$@"
