#!/usr/bin/env bash
# Launch vLLM on a Vast instance. The gateway passes this file whole through `bash -c` (Vast args mode:
# the vllm/vllm-openai image as is, no ssh). Arguments: <eco|max|coder> [nospec]
#   eco   — huihui-ai/Huihui-Qwen3.8-27B-abliterated, 1 GPU, BF16, reasoning model
#   max   — dealignai/Qwen3.8-Flash-Next-UNCENSORED-FP8, 2 GPUs, prebuilt FP8 weights, reasoning model
#   coder — gueraf/Huihui-Qwen3-Coder-Next-abliterated-fp8, 1 GPU (80 GB FP8), coder, no reasoning
#   nospec — turn MTP speculation off if vLLM crashes on it
# Environment from the gateway: VLLM_API_KEY, TLS_CERT_B64, TLS_KEY_B64, MAX_MODEL_LEN, [HF_TOKEN].
# MAX_NUM_SEQS: the agent needs a few parallel requests, not the default 1024 —
# with 1024 the hybrid (Mamba/linear) model runs out of cache blocks and vLLM does not start.
# Port 8000 opens only once the model is loaded; /health does not answer before that.
set -euo pipefail

PRESET="${1:-eco}"
SPEC_MODE="${2:-spec}"

# PARSERS — vLLM parser flags for this preset. The coder has no <think>, so it needs no reasoning parser.
case "$PRESET" in
  eco)
    REPO="huihui-ai/Huihui-Qwen3.8-27B-abliterated"
    TP=1
    EXTRA=()
    PARSERS=(--enable-auto-tool-choice --tool-call-parser qwen3_coder --reasoning-parser qwen3)
    ;;
  max)
    # Prebuilt FP8 build: embeddings/hyper-connection are excluded from quantization
    # (modules_to_not_convert) — hence NOT --quantization fp8 (online breaks on PLE).
    REPO="dealignai/Qwen3.8-Flash-Next-UNCENSORED-FP8"
    TP=2
    EXTRA=()
    PARSERS=(--enable-auto-tool-choice --tool-call-parser qwen3_coder --reasoning-parser qwen3)
    SPEC_MODE=nospec   # this FP8 build may have no MTP head — turn speculation off
    ;;
  coder)
    # Weights are already FP8 (quantization_config in the model itself) — no --quantization flag needed.
    REPO="gueraf/Huihui-Qwen3-Coder-Next-abliterated-fp8"
    TP=1
    EXTRA=()
    PARSERS=(--enable-auto-tool-choice --tool-call-parser qwen3_coder)
    ;;
  *)
    echo "unknown preset: $PRESET" >&2
    exit 2
    ;;
esac

# The port is exposed to the internet on the host's shared IP: only TLS with a certificate the gateway
# generated and verifies itself, plus the API key.
mkdir -p /tls
echo "$TLS_CERT_B64" | base64 -d >/tls/cert.pem
echo "$TLS_KEY_B64" | base64 -d >/tls/key.pem
chmod 600 /tls/key.pem

DIR=/models/model
echo "[serve] downloading $REPO"
python3 - "$REPO" "$DIR" <<'PY'
import sys
from huggingface_hub import snapshot_download
snapshot_download(sys.argv[1], local_dir=sys.argv[2], max_workers=16)
PY

if [ "$SPEC_MODE" != "nospec" ]; then
  # The model's MTP head predicts tokens ahead: output is faster, so fewer paid
  # GPU hours for the same answer.
  EXTRA+=(--speculative-config '{"method":"mtp","num_speculative_tokens":3}')
fi

echo "[serve] preset=$PRESET repo=$REPO tp=$TP spec=$SPEC_MODE max_len=$MAX_MODEL_LEN"
exec vllm serve "$DIR" \
  --served-model-name workbench-model \
  --host 0.0.0.0 --port 8000 \
  --api-key="$VLLM_API_KEY" \
  --ssl-certfile /tls/cert.pem --ssl-keyfile /tls/key.pem \
  --tensor-parallel-size "$TP" \
  --max-model-len "$MAX_MODEL_LEN" \
  --max-num-seqs "${MAX_NUM_SEQS:-64}" \
  --gpu-memory-utilization 0.92 \
  --kv-cache-dtype fp8 \
  "${PARSERS[@]}" \
  "${EXTRA[@]}"
