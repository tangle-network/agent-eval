#!/usr/bin/env bash
set -euo pipefail

# Run both the official Python optimizer and Eval's local callback servers in
# a credential-free sandbox with a fresh network namespace. SkyDiscover can
# load generated strategies as Python modules. The only writable mounts are
# private temporary storage and the sandbox's own proc and dev mounts.
repo=$(git rev-parse --show-toplevel)
sky=$(realpath "${1:?Pass the pinned SkyDiscover checkout with its synced .venv}")
node=$(realpath "$(command -v node)")
outer_netns=$(readlink /proc/self/ns/net)
python="$sky/.venv/bin/python"
test -x "$python"

system=(--ro-bind /usr /usr)
for path in /bin /lib /lib64 /etc/ld.so.cache; do
  if [[ -e "$path" ]]; then
    system+=(--ro-bind "$path" "$path")
  fi
done
interpreter=$(realpath "$python")
case "$interpreter" in
  /usr/*|"$sky"/*) ;;
  *)
    python_home=$(dirname "$(dirname "$interpreter")")
    system+=(--ro-bind "$python_home" "$python_home")
    ;;
esac

exec bwrap --unshare-all --die-with-parent --new-session --clearenv \
  "${system[@]}" --dev /dev --proc /proc --tmpfs /tmp \
  --ro-bind "$repo" "$repo" --ro-bind "$sky" "$sky" \
  --dir /eval-tools --ro-bind "$node" /eval-tools/node \
  --chdir "$repo" --setenv HOME /tmp --setenv TMPDIR /tmp \
  --setenv PATH /eval-tools:/usr/bin:/bin --setenv LANG C.UTF-8 \
  --setenv AGENT_EVAL_TEST_EVOX_PYTHON "$python" \
  --setenv AGENT_EVAL_EVOX_OUTER_NETNS "$outer_netns" \
  /eval-tools/node node_modules/vitest/vitest.mjs run \
  --configLoader runner --no-cache --no-fsModuleCache \
  tests/campaign/evox-official-integration.test.ts
