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


# Optional (BROWSER_MCP=1, set by the gateway): headless Chromium + Playwright MCP on THIS instance, so the bot's
# master never runs a browser. Playwright listens on loopback only; port 8001 is a TLS + bearer (VLLM_API_KEY)
# front. Best effort: a failure here must not stop the model from starting.
if [ "${BROWSER_MCP:-0}" = "1" ]; then
  (
    set +e
    if ! command -v node >/dev/null 2>&1; then
      apt-get update -qq && apt-get install -y -qq curl ca-certificates >/dev/null && \
        curl -fsSL https://deb.nodesource.com/setup_22.x | bash - >/dev/null && apt-get install -y -qq nodejs >/dev/null
    fi
    # The MCP server looks for its own bundled browser build (chrome-for-testing), which plain `playwright install chromium` does not fetch.
    npm install -g @playwright/mcp >/dev/null 2>&1 && npx -y @playwright/mcp install-browser chrome-for-testing >/var/log/playwright-install.log 2>&1
    npx -y playwright install-deps chromium >>/var/log/playwright-install.log 2>&1
    nohup npx -y @playwright/mcp --headless --browser chromium --no-sandbox --isolated \
      --host 127.0.0.1 --port 8931 --allowed-hosts '*' >/var/log/playwright-mcp.log 2>&1 &
    python3 - <<'PY' >/var/log/browser-front.log 2>&1 &
import http.client, os, ssl
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
KEY = "Bearer " + os.environ["VLLM_API_KEY"]
class H(BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.1"
    def log_message(self, *a): pass
    def handle_one(self):
        if self.headers.get("Authorization") != KEY:
            self.send_response(401); self.send_header("Content-Length", "0"); self.end_headers(); return
        n = int(self.headers.get("Content-Length") or 0)
        body = self.rfile.read(n) if n else None
        hdr = {k: v for k, v in self.headers.items() if k.lower() not in ("host", "authorization", "connection", "content-length", "accept-encoding")}
        c = http.client.HTTPConnection("127.0.0.1", 8931, timeout=600)
        c.request(self.command, self.path, body=body, headers={**hdr, "Host": "127.0.0.1:8931"})
        r = c.getresponse()
        self.send_response(r.status)
        for k, v in r.getheaders():
            if k.lower() not in ("transfer-encoding", "connection", "content-length"): self.send_header(k, v)
        self.send_header("Transfer-Encoding", "chunked"); self.end_headers()
        while True:
            chunk = r.read1(65536)
            if not chunk: break
            self.wfile.write(f"{len(chunk):X}\r\n".encode() + chunk + b"\r\n"); self.wfile.flush()
        self.wfile.write(b"0\r\n\r\n")
    do_GET = do_POST = do_DELETE = handle_one
ctx = ssl.SSLContext(ssl.PROTOCOL_TLS_SERVER); ctx.load_cert_chain("/tls/cert.pem", "/tls/key.pem")
srv = ThreadingHTTPServer(("0.0.0.0", 8001), H); srv.socket = ctx.wrap_socket(srv.socket, server_side=True); srv.serve_forever()
PY
  ) || echo "[serve] browser MCP setup failed (ignored)"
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
