#!/bin/sh
# ISAC statusLine command for Claude Code CLI
# Shows: [project_id] [Memory:ON|OFF] [Summary:ON|OFF] [model] [5h:NN% ↻remaining] ~/path/to/dir (git-branch)

input=$(cat)

# Current working directory (abbreviated with ~ for home)
cwd=$(printf '%s\n' "$input" | jq -r '.cwd // empty')
home="$HOME"
case "$cwd" in
  "$home"|"$home"/*)
    display_dir="~${cwd#"$home"}"
    ;;
  *)
    display_dir="$cwd"
    ;;
esac

# Model display name
model_name=$(printf '%s\n' "$input" | jq -r '.model.display_name // empty')

# Rate limit: 5-hour window usage and time until reset.
# Only present for Pro/Max subscriptions, and only after the first API
# response in the session — omit the segment entirely when absent.
usage_pct=$(printf '%s\n' "$input" | jq -r '(.rate_limits.five_hour.used_percentage // empty) | round')
resets_at=$(printf '%s\n' "$input" | jq -r '.rate_limits.five_hour.resets_at // empty')
usage_part=""
if [ -n "$usage_pct" ]; then
  usage_part="5h:${usage_pct}%"
  if [ -n "$resets_at" ]; then
    now=$(date +%s)
    rem=$((resets_at - now))
    if [ "$rem" -gt 0 ]; then
      h=$((rem / 3600))
      m=$(((rem % 3600) / 60))
      if [ "$h" -gt 0 ]; then
        usage_part="${usage_part} ↻${h}h${m}m"
      else
        usage_part="${usage_part} ↻${m}m"
      fi
    fi
  fi
fi

# Resolve project ID from .isac.yaml (search up from cwd)
# Only for an absolute cwd: with a missing or relative cwd, dirname never reaches "/" and the loop would not end
project_id=""
case "$cwd" in
  /*) dir="$cwd" ;;
  *) dir="/" ;;
esac
while [ "$dir" != "/" ]; do
  if [ -f "$dir/.isac.yaml" ]; then
    project_id=$(grep -E '^project_id:' "$dir/.isac.yaml" 2>/dev/null | sed 's/^project_id:[[:space:]]*//' | tr -d '"' | tr -d "'" || true)
    break
  fi
  dir=$(dirname "$dir")
done

# Memory Service health check (very short timeout to keep statusline fast)
MEMORY_URL="${MEMORY_SERVICE_URL:-http://localhost:8100}"
if curl -s --connect-timeout 0.3 --max-time 0.5 "$MEMORY_URL/health" > /dev/null 2>&1; then
  memory_status="ON"
else
  memory_status="OFF"
fi

# Auto summary: whether it is enabled, read the same way as .claude/hooks/on-auto-summary.sh
# (env ISAC_AUTO_SUMMARY first, then auto_summary_enabled in ~/.isac/config.yaml).
# Shows the setting only: the hook also skips headless sessions and needs python3 and the worker.
summary_enabled="${ISAC_AUTO_SUMMARY:-}"
if [ -z "$summary_enabled" ]; then
  summary_enabled=$(grep -E '^auto_summary_enabled:' "${ISAC_GLOBAL_DIR:-$HOME/.isac}/config.yaml" 2>/dev/null | head -1 | sed 's/^auto_summary_enabled:[[:space:]]*//; s/[[:space:]]\{1,\}#.*$//; s/[[:space:]]*$//' | tr -d '"' | tr -d "'")
fi
case "$summary_enabled" in
  1|true|yes) summary_status="ON" ;;
  *) summary_status="OFF" ;;
esac

# Git branch (short commit hash when HEAD is detached; omitted outside a git repository)
git_branch=""
case "$cwd" in
  /*) git_available=$(command -v git 2>/dev/null || true) ;;
  *) git_available="" ;;   # no usable cwd: git -C "" would report the branch of the process's own directory
esac
if [ -n "$git_available" ]; then
  git_branch=$(GIT_OPTIONAL_LOCKS=0 git -C "$cwd" symbolic-ref --short -q HEAD 2>/dev/null \
    || GIT_OPTIONAL_LOCKS=0 git -C "$cwd" rev-parse --short HEAD 2>/dev/null || true)
fi

# Build output
parts=""
if [ -n "$project_id" ]; then
  parts="[$project_id]"
fi
parts="$parts [Memory:$memory_status] [Summary:$summary_status]"
if [ -n "$model_name" ]; then
  parts="$parts [$model_name]"
fi
if [ -n "$usage_part" ]; then
  parts="$parts [$usage_part]"
fi
parts="$parts $display_dir"
if [ -n "$git_branch" ]; then
  parts="$parts ($git_branch)"
fi

echo "$parts"
