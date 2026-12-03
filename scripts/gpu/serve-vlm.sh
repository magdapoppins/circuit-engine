#!/usr/bin/env bash
# Run inside the GPU allocation, as the job account. No project checkout is needed.
set -euo pipefail

root=${VLM_ROOT:-$HOME/arctic-gpu}
venv=$root/venv
version=${VLM_VLLM_VERSION:-0.11.2}
model=${VLM_MODEL:-cyankiwi/Qwen3-VL-4B-Instruct-AWQ-4bit}
revision=${VLM_REVISION:-}
if [[ -z $revision && $model == cyankiwi/Qwen3-VL-4B-Instruct-AWQ-4bit ]]; then
  revision=cb916a2964d9fadfc7f623f47525da9c69ea2cd3
fi
name=${VLM_SERVED_NAME:-qwen3-vl-4b-awq}
port=${VLM_PORT:-8300}
host=${VLM_HOST:-0.0.0.0}
context=${VLM_CONTEXT:-16384}
pixels=${VLM_IMAGE_PIXELS:-262144}
export HF_HOME=${HF_HOME:-$root/hf}
export VLLM_CACHE_ROOT=${VLLM_CACHE_ROOT:-$root/vllm-cache}
export UV_CACHE_DIR=${UV_CACHE_DIR:-$root/uv-cache}
export HF_HUB_DISABLE_TELEMETRY=1

mkdir -p "$root"
nvidia-smi --query-gpu=name,driver_version,memory.total,memory.free --format=csv
printf 'vLLM %s | %s @ %s | %s | context=%s max_pixels=%s\n' \
  "$version" "$model" "${revision:-default}" "$name" "$context" "$pixels"
[[ -x $venv/bin/python ]] || uv venv --python 3.12 "$venv"
# The 0.11.2 PyPI release uses CUDA 12.8; match its PyTorch wheel, not the driver's maximum CUDA version.
uv pip install --python "$venv/bin/python" --only-binary=:all: --torch-backend=cu128 "vllm==$version"

server= sampler= probe=
cleanup() {
  for pid in "$probe" "$sampler" "$server"; do
    if [[ -n $pid ]]; then kill "$pid" 2>/dev/null || true; fi
  done
  wait || true
}
trap cleanup EXIT
trap 'exit 143' TERM
trap 'exit 130' INT

printf 'GPU samples every 10 s: timestamp, memory.used MiB, memory.total MiB, GPU utilization %%\n'
nvidia-smi --query-gpu=timestamp,memory.used,memory.total,utilization.gpu \
  --format=csv,noheader,nounits --loop=10 &
sampler=$!
args=()
[[ -z $revision ]] || args+=(--revision "$revision")
"$venv/bin/vllm" serve "$model" "${args[@]}" \
  --host "$host" --port "$port" --served-model-name "$name" \
  --dtype half --max-model-len "$context" --gpu-memory-utilization "${VLM_MEMORY_FRACTION:-0.83}" \
  --enforce-eager --max-num-seqs "${VLM_MAX_SEQS:-4}" --max-num-batched-tokens 2048 \
  --limit-mm-per-prompt '{"image":6,"video":0}' \
  --mm-processor-kwargs "{\"max_pixels\":$pixels}" --allowed-media-domains localhost &
server=$!
(
  # Refuse to mistake an unrelated server already on this port for this job.
  models=$(curl --fail --silent --show-error --retry 600 --retry-connrefused \
    --retry-delay 2 --retry-max-time 1200 --max-time 5 "http://127.0.0.1:$port/v1/models")
  "$venv/bin/python" -I -c 'import json,sys; sys.exit(not any(m["id"] == sys.argv[1] for m in json.load(sys.stdin)["data"]))' "$name" <<<"$models"
  printf 'READY %s http://127.0.0.1:%s/v1\n' "$name" "$port"
) &
probe=$!
# End if either the server exits or the readiness check fails. After READY, keep serving until cancelled.
finished=
wait -n -p finished "$server" "$probe"
if [[ $finished == "$probe" ]]; then
  probe=
  wait "$server"
fi
