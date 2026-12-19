"""Local gateway between the agent and the model on a rented Vast.ai GPU, plus a spend meter.

    python vastproxy.py serve    — bring up the GPU and the gateway on 127.0.0.1:$PROXY_PORT (default 4000)
    python vastproxy.py warmup   — wait until the model answers through the gateway
    python vastproxy.py kill [all] — destroy our instances of this preset (all — both), so the money stops
    python vastproxy.py status   — our instances, price and uptime
    python vastproxy.py offers   — the cheapest matching offers (rents nothing)

The gateway:
  * rents the cheapest offer for $PRESET (or reuses a live instance from a
    previous run with KEEP_WARM=1), waits for the model to load, and on a host failure destroys the
    instance and tries the next offer;
  * traffic to the instance is TLS with a self-signed certificate that the gateway
    generated itself and verifies as the only trusted one (the port is open to the internet), plus the
    vLLM API key. The agent sees neither the Vast key nor the vLLM key;
  * rewrites the "model" field to workbench-model (Claude Code sends its own model names);
  * streams the response as is (SSE);
  * every $POLL_SECONDS it counts spend: for each of our instances (time since
    creation or since the start of the run) × its dph_total — price per hour, including disk;
  * once spend ≥ $BUDGET_USD it stops accepting requests and destroys the instance.

State (id, address, key, certificate) — /cache/instance.json, readable by root only.
"""

from __future__ import annotations

import base64
import http.client
import json
import os
import secrets
import ssl
import subprocess
import sys
import tempfile
import threading
import time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

PRESET = os.environ.get("PRESET", "coder")
LABEL_PREFIX = os.environ.get("VAST_LABEL_PREFIX", "workbench")
LABELS_BY_PRESET = {name: f"{LABEL_PREFIX}-{name}" for name in ("eco", "max", "coder")}
LABEL = LABELS_BY_PRESET.get(PRESET, "workbench-coder")
LABELS = tuple(LABELS_BY_PRESET.values())
BUDGET_USD = float(os.environ.get("BUDGET_USD", "15"))
PROXY_PORT = int(os.environ.get("PROXY_PORT", "4000"))
POLL_SECONDS = int(os.environ.get("POLL_SECONDS", "20"))
SERVED_MODEL = "workbench-model"
STATE_FILE = os.environ.get("INSTANCE_FILE", "/cache/instance.json")
COST_FILE = os.environ.get("COST_FILE", "/runs/current/cost.json")
SERVE_SH = os.environ.get("SERVE_SH", "/opt/vast-agent/vast/serve.sh")
IMAGE = os.environ.get("VLLM_IMAGE", "vllm/vllm-openai:v0.32.0")
SPEC = os.environ.get("SPEC", "spec")
KEEP_WARM = os.environ.get("KEEP_WARM", "0") == "1"
# BROWSER_MCP=1: serve.sh also starts headless Chromium + Playwright MCP on the instance (port 8001, TLS + bearer);
# the local gateway exposes it at http://127.0.0.1:$PROXY_PORT/browser/mcp so the bot's master never runs a browser.
BROWSER_MCP = os.environ.get("BROWSER_MCP", "0") == "1"
HF_TOKEN = os.environ.get("HF_TOKEN", "")
UPSTREAM_TIMEOUT = int(os.environ.get("UPSTREAM_TIMEOUT", "1800"))
MAX_ATTEMPTS = int(os.environ.get("MAX_ATTEMPTS", "3"))
EFFORTS = ("xhigh", "medium", "low")  # what vLLM accepts in output_config.effort
EFFORT = os.environ.get("REASONING_EFFORT") or "xhigh"
# The coder has no <think>: Claude Code still sends thinking/output_config and vLLM answers 400.
# For such models these fields are stripped (the coder preset sets STRIP_THINKING=1).
STRIP_THINKING = os.environ.get("STRIP_THINKING", "1" if PRESET == "coder" else "0") == "1"

PRESETS = {
    # 27B in BF16 ≈ 54 GB: needs a single 80 GB+ card with FP8 (Ada/Hopper/Blackwell).
    # Usually an RTX PRO 6000 96 GB, ~$1.3–1.6/h; H100/H200 if cheaper.
    "eco": {
        "query": "num_gpus=1 gpu_ram>=79 compute_cap>=890",
        # Full native context: on an RTX PRO 6000 the KV cache holds ~790k tokens (vLLM log).
        "disk": 150, "max_model_len": 262144, "startup_min": 40,
    },
    # 180B MoE, prebuilt FP8 weights ≈ 186 GB: two 140 GB cards (H200), ~$7.6–9/h.
    # Nearly all 2×H200 on Vast are unverified (verified=None) — we don't require it for max,
    # reliability is enforced through the reliability filter; the link is slightly lower (fewer weights than BF16).
    "max": {
        "query": "num_gpus=2 gpu_ram>=140 compute_cap>=900",
        "common": ("reliability>0.96 inet_down>=800 inet_down_cost<=0.015 cuda_vers>=12.8 "
                   "direct_port_count>=1 rentable=True"),
        "disk": 260, "max_model_len": 262144, "startup_min": 60,
    },
    # Qwen3-Coder-Next 80B MoE, FP8 weights ≈ 80 GB: one 90 GB+ card (RTX PRO 6000 96 GB),
    # ~$1.4–1.6/h. Hybrid attention — the KV cache is small, the full context fits.
    "coder": {
        "query": "num_gpus=1 gpu_ram>=90 compute_cap>=890 gpu_name!=GB10",
        "disk": 130, "max_model_len": 262144, "startup_min": 30,
    },
}
COMMON_QUERY = ("reliability>0.97 inet_down>=1000 inet_down_cost<=0.01 cuda_vers>=12.8 "
                "direct_port_count>=1 rentable=True verified=True")
P = PRESETS[PRESET]
QUERY = os.environ.get("VAST_QUERY") or f"{P['query']} {P.get('common', COMMON_QUERY)} disk_space>={P['disk']}"
# Empty lines from .env (`MAX_MODEL_LEN=`) mean "use the default".
DISK = int(os.environ.get("VAST_DISK") or P["disk"])
MAX_MODEL_LEN = int(os.environ.get("MAX_MODEL_LEN") or P["max_model_len"])
STARTUP_SECONDS = int(os.environ.get("STARTUP_MINUTES") or P["startup_min"]) * 60

HOP_HEADERS = {
    "host", "connection", "keep-alive", "proxy-connection", "transfer-encoding",
    "te", "trailer", "upgrade", "content-length", "authorization", "x-api-key",
    "accept-encoding",
}
DEAD_STATES = {"exited", "offline", "stopped"}


def log(msg: str) -> None:
    print(time.strftime("%H:%M:%S"), "[vastproxy]", msg, flush=True)


# ---------------------------------------------------------------- Vast API

def vast():
    from vastai import VastAI

    # An empty key is fine for `offers` without .env: Vast offer search is public.
    return VastAI(api_key=os.environ.get("VAST_API_KEY", ""), raw=True, quiet=True)


def our_instances(labels=LABELS) -> list[dict]:
    """Only instances with our label: other instances on the account are left alone."""
    try:
        rows = vast().show_instances() or []
    except Exception as e:
        log(f"show_instances failed: {e}")
        return []
    return [r for r in rows if (r.get("label") or "") in labels]


def destroy(iid: int) -> bool:
    try:
        vast().destroy_instance(iid)
        log(f"destroyed instance {iid}")
        return True
    except Exception as e:
        log(f"destroy {iid} failed: {e}")
        return False


def kill_all(labels=LABELS) -> int:
    ids = {int(r["id"]) for r in our_instances(labels)}
    saved_id = None
    try:
        with open(STATE_FILE) as handle:
            saved = json.load(handle)
        if saved.get("label") in labels:
            saved_id = int(saved["id"])
            ids.add(saved_id)
    except (OSError, ValueError, KeyError, TypeError):
        pass
    killed = set()
    for iid in ids:
        for attempt in range(3):
            if destroy(iid):
                killed.add(iid)
                break
            if attempt < 2:
                time.sleep(2)
    if saved_id in killed:
        try:
            os.remove(STATE_FILE)
        except OSError:
            pass
    return len(killed)


def search_offers(limit: int = 8) -> list[dict]:
    return vast().search_offers(query=QUERY, order="dph_total", limit=limit, storage=DISK) or []


def endpoint(inst: dict) -> tuple[str, int] | None:
    ip = (inst.get("public_ipaddr") or "").strip()
    mapped = ((inst.get("ports") or {}).get("8000/tcp") or [{}])[0].get("HostPort")
    return (ip, int(mapped)) if ip and mapped else None


_browser_cache: dict = {}


def browser_port() -> int | None:
    """Host port mapped to the instance's 8001/tcp (Playwright MCP), looked up lazily and cached."""
    iid = UP.state.get("id")
    if not BROWSER_MCP or not iid:
        return None
    if _browser_cache.get("id") != iid:
        try:
            mapped = ((vast().show_instance(iid) or {}).get("ports") or {}).get("8001/tcp") or [{}]
            _browser_cache.update(id=iid, port=int(mapped[0]["HostPort"]) if mapped[0].get("HostPort") else None)
        except Exception as e:  # noqa: BLE001
            log(f"browser port lookup failed: {e}")
            return None
    return _browser_cache.get("port")


# ---------------------------------------------------------------- TLS

def make_cert() -> tuple[str, str]:
    d = tempfile.mkdtemp()
    key, cert = os.path.join(d, "k.pem"), os.path.join(d, "c.pem")
    subprocess.run(
        ["openssl", "req", "-x509", "-newkey", "ec", "-pkeyopt", "ec_paramgen_curve:prime256v1",
         "-nodes", "-days", "30", "-subj", "/CN=workbench-model", "-keyout", key, "-out", cert],
        check=True, capture_output=True,
    )
    with open(cert) as c, open(key) as k:
        out = c.read(), k.read()
    os.remove(key)
    os.remove(cert)
    os.rmdir(d)
    return out


def tls_context(cert_pem: str) -> ssl.SSLContext:
    # Trust exactly our own certificate; the host name is not checked — Vast uses a shared IP.
    ctx = ssl.create_default_context(cadata=cert_pem)
    ctx.check_hostname = False
    return ctx


# ---------------------------------------------------------------- instance lifecycle

class Upstream:
    def __init__(self) -> None:
        self.ready = threading.Event()
        self.failed = ""
        self.state: dict = {}
        self.ctx: ssl.SSLContext | None = None
        self.fatal = ""  # vLLM's own error: the same would happen on another host, so don't iterate

    def save(self) -> None:
        os.makedirs(os.path.dirname(STATE_FILE), exist_ok=True)
        fd = os.open(STATE_FILE + ".tmp", os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
        with os.fdopen(fd, "w") as f:
            json.dump(self.state, f)
        os.replace(STATE_FILE + ".tmp", STATE_FILE)

    def healthy(self, host: str, port: int, timeout: float = 10) -> bool:
        conn = http.client.HTTPSConnection(host, port, timeout=timeout, context=self.ctx)
        try:
            conn.request("GET", "/health")
            return conn.getresponse().status == 200
        except Exception:
            return False
        finally:
            conn.close()

    def try_reuse(self) -> bool:
        try:
            with open(STATE_FILE) as f:
                st = json.load(f)
        except (OSError, ValueError):
            return False
        if st.get("label") != LABEL:
            return False
        inst = next((r for r in our_instances((LABEL,)) if r["id"] == st.get("id")), None)
        if not inst or inst.get("actual_status") in DEAD_STATES:
            return False
        self.state, self.ctx = st, tls_context(st["cert"])
        METER.track(st["id"], float(inst.get("dph_total") or st.get("dph") or 0))
        ep = endpoint(inst)
        if ep and self.healthy(*ep):
            self.state.update(host=ep[0], port=ep[1])
            log(f"reusing warm instance {st['id']} at {ep[0]}:{ep[1]}")
            return True
        # Still loading (a previous run was interrupted) — wait for it instead of renting a second one.
        log(f"instance {st['id']} from the previous run is still starting, waiting for it")
        if self.wait_ready(st["id"]):
            return True
        destroy(st["id"])
        if self.fatal:
            raise RuntimeError(f"vLLM does not start: {self.fatal}")
        return False

    def launch(self, offer: dict) -> int:
        cert, key = make_cert()
        api_key = secrets.token_hex(32)  # hex, no '-'/'_': a urlsafe token could start with '-' and broke vLLM's argparse
        env = {
            "-p 8000:8000": "1",
            **({"-p 8001:8001": "1", "BROWSER_MCP": "1"} if BROWSER_MCP else {}),
            "VLLM_API_KEY": api_key,
            "TLS_CERT_B64": base64.b64encode(cert.encode()).decode(),
            "TLS_KEY_B64": base64.b64encode(key.encode()).decode(),
            "MAX_MODEL_LEN": str(MAX_MODEL_LEN),
            "HF_HUB_DISABLE_TELEMETRY": "1",
        }
        if HF_TOKEN:
            env["HF_TOKEN"] = HF_TOKEN
        if os.environ.get("MAX_NUM_SEQS"):
            env["MAX_NUM_SEQS"] = os.environ["MAX_NUM_SEQS"]
        with open(SERVE_SH) as f:
            script = f.read().replace("\r\n", "\n")
        res = vast().create_instance(
            offer["id"], image=IMAGE, disk=DISK, env=env, label=LABEL,
            onstart_cmd="bash", args=["-c", script, "serve", PRESET, SPEC],
            cancel_unavail=True,
        )
        iid = int(res["new_contract"])
        self.state = {"id": iid, "label": LABEL, "api_key": api_key, "cert": cert,
                      "offer": offer["id"], "gpu": f"{offer.get('num_gpus')}x {offer.get('gpu_name')}",
                      "dph": offer.get("dph_total"), "created": time.time(),
                      "max_model_len": MAX_MODEL_LEN}
        self.ctx = tls_context(cert)
        self.save()
        METER.track(iid, float(offer.get("dph_total") or 0))
        log(f"rented instance {iid}: {self.state['gpu']} ${offer.get('dph_total', 0):.2f}/h "
            f"({offer.get('geolocation')}), offer {offer['id']}")
        return iid

    def vllm_crash(self, iid: int) -> str:
        """Error line if vLLM crashed on startup. Vast restarts the container and the status
        stays running — without this the gateway would wait until the timeout."""
        try:
            text = str(vast().logs(iid, tail="200"))
        except Exception:
            return ""
        # An explicit engine failure or a repeated container start (serve.sh writes preset= on each).
        if "Engine core initialization failed" not in text and text.count("[serve] preset=") < 2:
            return ""
        errs = [ln.strip() for ln in text.splitlines()
                if "Error:" in ln and "Engine core initialization failed" not in ln]
        return (errs[-1] if errs else "Traceback in vLLM log")[-400:]

    def wait_ready(self, iid: int) -> bool:
        t0 = time.time()
        last = ""
        next_log_check = t0 + 120
        while time.time() - t0 < STARTUP_SECONDS:
            if METER.exhausted:
                return False
            try:
                inst = vast().show_instance(iid) or {}
            except Exception as e:
                inst = {}
                log(f"show_instance {iid}: {e}")
            status = inst.get("actual_status") or "?"
            msg = (inst.get("status_msg") or "").strip()
            if f"{status}|{msg}" != last:
                log(f"instance {iid}: {status} {msg[:160]}")
                last = f"{status}|{msg}"
            if status in DEAD_STATES:  # the container crashed (vLLM) or the host disappeared
                return False
            ep = endpoint(inst)
            if status == "running" and ep and self.healthy(*ep):
                self.state.update(host=ep[0], port=ep[1])
                self.save()
                log(f"model is up at {ep[0]}:{ep[1]} after {time.time() - t0:.0f}s")
                return True
            if status == "running" and time.time() >= next_log_check:
                next_log_check = time.time() + 60
                crash = self.vllm_crash(iid)
                if crash:
                    self.fatal = crash
                    log(f"vLLM crashed on start: {crash}")
                    return False
            time.sleep(15)
        log(f"instance {iid} not ready after {STARTUP_SECONDS // 60} min")
        return False

    def bring_up(self) -> None:
        try:
            if self.try_reuse():
                self.ready.set()
                return
            tried = 0
            for offer in search_offers():
                if tried >= MAX_ATTEMPTS or METER.exhausted:
                    break
                tried += 1
                try:
                    iid = self.launch(offer)
                except Exception as e:
                    log(f"offer {offer['id']} failed to rent: {e}")
                    continue
                if self.wait_ready(iid):
                    self.ready.set()
                    return
                log(f"giving up on instance {iid}, its log tail:")
                try:
                    print(str(vast().logs(iid, tail="60"))[-6000:], flush=True)
                except Exception as e:
                    log(f"logs {iid}: {e}")
                destroy(iid)
                if self.fatal:
                    self.failed = f"vLLM does not start (config error, other hosts won't help): {self.fatal}"
                    break
            if not self.failed:
                self.failed = f"no working GPU after {tried} attempt(s); query: {QUERY}"
        except Exception as e:
            self.failed = f"bring_up crashed: {e!r}"
        log(self.failed)
        self.ready.set()


UP = Upstream()


# ---------------------------------------------------------------- cost meter

class Meter:
    def __init__(self) -> None:
        self.lock = threading.Lock()
        self.started = time.time()
        self.seen: dict[int, dict] = {}  # id -> {"dph", "from", "to"}
        self.exhausted = False
        self.requests = 0
        self.last_poll = 0.0

    @property
    def spent(self) -> float:
        now = time.time()
        return sum(((s["to"] or now) - s["from"]) * s["dph"] / 3600 for s in self.seen.values())

    def track(self, iid: int, dph: float) -> None:
        # Right after renting: a host that dies before the first poll is also counted in spend.
        with self.lock:
            self.seen.setdefault(iid, {"from": time.time(), "dph": dph, "to": None})

    def poll(self) -> None:
        rows = our_instances((LABEL,))
        now = time.time()
        with self.lock:
            alive = set()
            for r in rows:
                iid = r["id"]
                alive.add(iid)
                s = self.seen.setdefault(iid, {
                    # A rental in this run counts from creation; a warm instance from the start of the run.
                    "from": max(float(r.get("start_date") or now), self.started),
                    "dph": 0.0, "to": None,
                })
                s["dph"] = float(r.get("dph_total") or s["dph"])
                s["to"] = None
            for iid, s in self.seen.items():
                if iid not in alive and s["to"] is None:
                    s["to"] = now
            self.last_poll = now
            over = self.spent >= BUDGET_USD
        self.save()
        if over and not self.exhausted:
            self.exhausted = True
            log(f"BUDGET EXHAUSTED: ${self.spent:.2f} >= ${BUDGET_USD:.2f}, destroying instance")
            kill_all((LABEL,))

    def snapshot(self) -> dict:
        with self.lock:
            return {
                "label": LABEL,
                "budget_usd": BUDGET_USD,
                "spent_usd": round(self.spent, 3),
                "instances_seen": len(self.seen),
                "instances_alive": sum(1 for s in self.seen.values() if s["to"] is None),
                "dph_now": round(sum(s["dph"] for s in self.seen.values() if s["to"] is None), 3),
                "gpu": UP.state.get("gpu"),
                # What vLLM is really running with: a warm instance may have come up with an old limit
                # (before 2026-10-21 eco was 131072 and was not recorded in the state).
                "max_model_len": UP.state.get("max_model_len", 131072) if UP.state else None,
                "ready": UP.ready.is_set() and not UP.failed,
                "failed": UP.failed or None,
                "exhausted": self.exhausted,
                "requests": self.requests,
                "proxy_uptime_s": int(time.time() - self.started),
                "last_poll": time.strftime("%H:%M:%S", time.localtime(self.last_poll)) if self.last_poll else None,
            }

    def save(self) -> None:
        try:
            os.makedirs(os.path.dirname(COST_FILE), exist_ok=True)
            with open(COST_FILE + ".tmp", "w", encoding="utf-8") as f:
                json.dump(self.snapshot(), f, indent=2)
            os.replace(COST_FILE + ".tmp", COST_FILE)
        except OSError as e:
            log(f"cannot write {COST_FILE}: {e}")

    def loop(self) -> None:
        last_print = 0.0
        while True:
            self.poll()
            if time.time() - last_print >= 120:
                s = self.snapshot()
                log(f"spent ${s['spent_usd']:.2f} of ${BUDGET_USD:.2f}, now ${s['dph_now']:.2f}/h, "
                    f"instances {s['instances_alive']}, requests {s['requests']}")
                last_print = time.time()
            time.sleep(POLL_SECONDS)


METER = Meter()


# ---------------------------------------------------------------- proxy

def _anthropic_error(kind: str, message: str) -> bytes:
    return json.dumps({"type": "error", "error": {"type": kind, "message": message}}).encode()


class Handler(BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.1"

    def log_message(self, fmt, *args):  # our own log below
        pass

    def _send(self, status: int, body: bytes, ctype: str = "application/json") -> None:
        self.send_response(status)
        self.send_header("Content-Type", ctype)
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def do_GET(self):
        if self.path.startswith("/__status"):
            return self._send(200, json.dumps(METER.snapshot(), indent=2).encode())
        self._forward()

    def do_POST(self):
        self._forward()

    def do_DELETE(self):  # streamable-HTTP MCP closes a session with DELETE
        self._forward()

    def do_HEAD(self):
        self._send(200, b"")

    def _forward(self) -> None:
        length = int(self.headers.get("Content-Length") or 0)
        body = self.rfile.read(length) if length else b""

        if METER.exhausted:
            msg = f"GPU budget exhausted (${METER.spent:.2f} >= ${BUDGET_USD:.2f}). Stop and write the final report."
            return self._send(400, _anthropic_error("invalid_request_error", msg))
        # Wait for the model to come up for up to STARTUP_SECONDS (max takes 35-45 min to load), not UPSTREAM_TIMEOUT —
        # otherwise warmup was dropped by the 30-min timeout a couple of minutes before readiness. Once up — instant.
        if not UP.ready.wait(STARTUP_SECONDS) or UP.failed:
            return self._send(529, _anthropic_error("overloaded_error", f"model is not up: {UP.failed or 'timeout'}"))

        upstream_port, upstream_path = UP.state["port"], self.path
        browser = self.path == "/browser" or self.path.startswith("/browser/")
        if browser:
            upstream_port = browser_port()
            if not upstream_port:
                return self._send(404, b'{"error":"browser is not enabled (BROWSER_MCP=1) or not up yet"}')
            upstream_path = self.path[len("/browser"):] or "/"
        if body and not browser and "json" in (self.headers.get("Content-Type") or ""):
            try:
                data = json.loads(body)
                if isinstance(data, dict) and "model" in data:
                    data["model"] = SERVED_MODEL
                    if STRIP_THINKING:
                        # Model without reasoning: strip everything about thinking, otherwise vLLM answers 400.
                        data.pop("thinking", None)
                        data.pop("output_config", None)
                        cm = data.get("context_management")
                        if isinstance(cm, dict) and isinstance(cm.get("edits"), list):
                            cm["edits"] = [e for e in cm["edits"]
                                           if not str(e.get("type", "")).startswith("clear_thinking")]
                    else:
                        # Claude Code sends effort "high", but vLLM for Qwen only knows xhigh/medium/low.
                        oc = data.get("output_config")
                        if isinstance(oc, dict) and oc.get("effort") not in (None, *EFFORTS):
                            oc["effort"] = EFFORT
                    body = json.dumps(data).encode()
            except ValueError:
                pass

        with METER.lock:
            METER.requests += 1
        t0 = time.time()
        headers = {k: v for k, v in self.headers.items() if k.lower() not in HOP_HEADERS}
        headers["Authorization"] = f"Bearer {UP.state['api_key']}"
        headers["Accept-Encoding"] = "identity"
        headers["Content-Length"] = str(len(body))

        conn = http.client.HTTPSConnection(UP.state["host"], upstream_port,
                                           timeout=UPSTREAM_TIMEOUT, context=UP.ctx)
        try:
            conn.request(self.command, upstream_path, body=body, headers=headers)
            resp = conn.getresponse()
        except Exception as e:
            conn.close()
            log(f"{self.command} {self.path} -> upstream error {e!r}")
            return self._send(529, _anthropic_error("overloaded_error", f"vast upstream error: {e}"))

        self.send_response(resp.status)
        for k, v in resp.getheaders():
            if k.lower() not in HOP_HEADERS:
                self.send_header(k, v)
        self.send_header("Transfer-Encoding", "chunked")
        self.end_headers()
        sent = 0
        try:
            while True:
                chunk = resp.read1(65536)
                if not chunk:
                    break
                self.wfile.write(f"{len(chunk):X}\r\n".encode() + chunk + b"\r\n")
                self.wfile.flush()
                sent += len(chunk)
            self.wfile.write(b"0\r\n\r\n")
            self.wfile.flush()
        except (BrokenPipeError, ConnectionResetError):
            pass
        finally:
            conn.close()
        log(f"{self.command} {self.path} -> {resp.status} {sent}B {time.time() - t0:.1f}s")


def serve() -> None:
    if not os.environ.get("VAST_API_KEY"):
        sys.exit("VAST_API_KEY is required")
    threading.Thread(target=UP.bring_up, daemon=True).start()
    threading.Thread(target=METER.loop, daemon=True).start()
    srv = ThreadingHTTPServer(("127.0.0.1", PROXY_PORT), Handler)
    srv.daemon_threads = True
    log(f"listening on 127.0.0.1:{PROXY_PORT}, preset {PRESET}, budget ${BUDGET_USD}, query: {QUERY}")
    srv.serve_forever()


def warmup() -> None:
    """Wait until the gateway brings up the GPU, then make a short request to the model."""
    payload = json.dumps({
        "model": SERVED_MODEL,
        "max_tokens": 64,
        "messages": [{"role": "user", "content": "Answer in one word: ready?"}],
    }).encode()
    conn = http.client.HTTPConnection("127.0.0.1", PROXY_PORT, timeout=STARTUP_SECONDS * MAX_ATTEMPTS + 600)
    try:
        conn.request("POST", "/v1/messages", body=payload,
                     headers={"Content-Type": "application/json", "anthropic-version": "2023-06-01"})
        resp = conn.getresponse()
        text = resp.read().decode("utf-8", "replace")
    finally:
        conn.close()
    if resp.status != 200:
        sys.exit(f"warmup failed: {resp.status} {text[:500]}")
    log(f"model answered: {text[:300]}")


def status() -> None:
    rows = our_instances()
    print(f"our instances: {len(rows)}")
    for r in rows:
        up = time.time() - float(r.get("start_date") or time.time())
        print(f"  {r['id']}  {r.get('label')}  {r.get('actual_status')}  {r.get('num_gpus')}x {r.get('gpu_name')}  "
              f"${float(r.get('dph_total') or 0):.2f}/h  up {up / 3600:.2f} h  {(r.get('status_msg') or '').strip()[:80]}")


def offers() -> None:
    print(f"preset {PRESET}, disk {DISK} GB, query: {QUERY}")
    for o in search_offers(10):
        print(f"  {o['id']}  {o.get('num_gpus')}x {o.get('gpu_name')}  ${o['dph_total']:.2f}/h  "
              f"down {o.get('inet_down', 0):.0f} Mb/s  {o.get('geolocation')}  rel {o.get('reliability', 0):.3f}")


if __name__ == "__main__":
    cmd = sys.argv[1] if len(sys.argv) > 1 else "serve"
    if cmd == "serve":
        serve()
    elif cmd == "warmup":
        warmup()
    elif cmd == "kill":  # kill — instances of this preset; kill all — both
        labels = LABELS if sys.argv[2:3] == ["all"] else (LABEL,)
        print(f"destroyed {kill_all(labels)} instance(s)")
        try:
            with open(STATE_FILE) as handle:
                remaining = json.load(handle)
            if remaining.get("label") in labels:
                sys.exit("Vast instance cleanup not confirmed; saved instance ID retained")
        except (OSError, ValueError):
            pass
    elif cmd == "status":
        status()
    elif cmd == "offers":
        offers()
    else:
        sys.exit(__doc__)
