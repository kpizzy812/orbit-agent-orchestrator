"""One non-trickle WebRTC session per process. stdout is NDJSON only."""
import asyncio
import base64
import io
import ipaddress
import json
import logging
import os
import re
import sys
import wave
import time
import functools
import threading
import webrtcvad
from collections import deque
from fractions import Fraction

import aioice.ice
import av
from aiortc import (AudioStreamTrack, RTCBundlePolicy, RTCConfiguration, RTCPeerConnection,
                    RTCRtpSender, RTCSessionDescription)


def bind_ice():
    addr = ipaddress.ip_address(os.environ.get('RTC_BIND_IP', '127.0.0.1'))
    if addr.is_unspecified or addr.is_multicast or addr.is_reserved:
        raise ValueError('invalid ICE address')

    def hosts(use_ipv4, use_ipv6):
        enabled = use_ipv4 if addr.version == 4 else use_ipv6
        return [str(addr)] if enabled else []

    aioice.ice.get_host_addresses = hosts
    # aioice 0.15 requests port zero. Limit this single-purpose event loop to
    # one explicit UDP endpoint; never fall back to another port if busy.
    port = int(os.environ.get('RTC_PORT', '0'))
    if not addr.is_loopback and not port:
        raise ValueError('explicit port required')
    if port:
        if not 1024 <= port <= 65535:
            raise ValueError('invalid ICE port')
        loop = asyncio.get_running_loop()
        original = loop.create_datagram_endpoint

        async def bind_one(factory, *, local_addr=None, **options):
            if local_addr != (str(addr), 0):
                raise OSError('unexpected local endpoint')
            return await original(factory, local_addr=(str(addr), port), **options)

        loop.create_datagram_endpoint = bind_one


def offer_sdp(sdp):
    # Only learn peer-reflexive addresses from authenticated incoming checks.
    # End-of-candidates would end the empty aioice checklist prematurely.
    lines = [line for line in sdp.splitlines()
             if not line.lower().startswith(('a=candidate', 'a=end-of-candidates'))]
    media = [line.split()[0] for line in lines if line.startswith('m=')]
    if sorted(media) != ['m=application', 'm=audio']:
        raise ValueError('invalid media')
    return '\r\n'.join(lines) + '\r\n'


def pcm(frame):
    return bytes(frame.planes[0])[:frame.samples * 2]


def wav64(data):
    buf = io.BytesIO()
    with wave.open(buf, 'wb') as out:
        out.setparams((1, 2, 16000, 0, 'NONE', ''))
        out.writeframes(data)
    return base64.b64encode(buf.getvalue()).decode('ascii')


PREROLL_FRAMES = 18  # 360 ms before speech onset.
DEFAULT_SILENCE_MS = 1500


class Segment:
    """20 ms frames. Keep onset audio, but never transmit the pre-roll alone."""
    def __init__(self, silence_ms=DEFAULT_SILENCE_MS):
        self.silence_ms = silence_ms
        self.vad = webrtcvad.Vad(2)
        self.floor = 150
        self.reset()

    def reset(self):
        self.attack = deque(maxlen=17)
        # Reserve 360 ms BEFORE the attack, including during barge-in.
        self.history = deque(maxlen=PREROLL_FRAMES + self.attack.maxlen)
        self.data = bytearray()
        self.voiced = self.quiet = self.energy = 0
        self.cont = self.carry = False
        self.capped = self.released = self.last_cont = False

    def finish(self):
        result = self.data if (self.voiced >= 10 and self.energy >= self.voiced * 650**2) else None
        was_cont = self.cont
        self.reset()
        self.last_cont = was_cont
        # A continuation that ends without speech tells the server to stop holding the earlier part.
        self.released = was_cont and result is None
        return result

    def push(self, block, playing=False):
        power = sum(x*x for x in memoryview(block).cast('h')) / 320
        if self.carry and not self.data:
            # The hard length limit cut a continuous utterance: keep recording with no gap or lost onset.
            self.carry = False
            self.data.extend(block)
            self.voiced, self.energy = int(power >= 550**2), power if power >= 550**2 else 0
            self.quiet = 0 if self.voiced else 1
            return None
        speech = self.vad.is_speech(block, 16000)
        if not speech and not playing and not self.data:
            self.floor = .95 * self.floor + .05 * min(1250, power**.5)
        guard = playing and not self.data
        threshold = max(1750 if guard else 550, self.floor * (4 if guard else 2.4))
        if self.data:
            # Inside an utterance trailing/soft syllables still count as speech, so a
            # breath or a quiet word never starts the end-of-speech countdown.
            threshold = max(350, self.floor * 1.6)
        loud = speech and power >= threshold**2
        if not self.data:
            self.history.append(block)
            self.attack.append(power if loud else 0)
            # Require 280 ms voiced in 340 ms during playback to ignore short
            # coughs. Preserve the ordinary 160 ms in 240 ms onset otherwise.
            window = self.attack if guard else list(self.attack)[-12:]
            levels = [v for v in window if v >= threshold**2]
            if len(levels) >= (14 if guard else 8) and loud:
                # Snapshot at onset so PCM and Opus DTX agree even during a settings change.
                self.hangover_frames = self.silence_ms // 20
                self.voiced = len(levels)
                self.energy = sum(levels)
                onset = next(i for i, level in enumerate(window) if level >= threshold**2)
                keep = PREROLL_FRAMES + len(window) - onset
                self.data.extend(b''.join(list(self.history)[-keep:]))
                return 'speaking'
        else:
            self.data.extend(block)
            if loud:
                self.voiced += 1
                self.energy += power
            self.quiet = 0 if loud else self.quiet + 1
            capped = self.quiet < self.hangover_frames and len(self.data) >= 12 * 32000
            if self.quiet >= self.hangover_frames or capped:
                result = self.finish()
                if capped and result is not None:
                    self.capped = self.cont = self.carry = True
                return result


PIPER_VOICES = ('dmitri', 'irina')
FISH_VOICES = ('fish', 'fish-street')
VOICES = PIPER_VOICES + FISH_VOICES
FISH_MAX_BYTES = 11 * 1024 * 1024
FISH_TIMEOUT = 15  # Node has 14.5s, including any model retry.
FISH_PHRASE = 110


def fish_phrase(text):
    # Split lazily: one queued reply can contain many sentences. The next
    # phrase is synthesized during playback, never concatenated before TTS.
    boundary = re.search(r'[.!?…]+[»”"]*(?=\s|$)|\n', text[:FISH_PHRASE + 1])
    if boundary and boundary.end() <= FISH_PHRASE:
        end = boundary.end()
    elif len(text) > FISH_PHRASE:
        end = text.rfind(' ', 0, FISH_PHRASE + 1)
        if end < 1:
            end = FISH_PHRASE
    else:
        return text, ''
    return text[:end].strip(), text[end:].lstrip()

_synth_lock = threading.Lock()


@functools.lru_cache(maxsize=2)
def load_voice(directory, voice):
    import onnxruntime as ort
    from piper_tts import PiperVoice
    from piper_tts.config import PiperConfig
    model = os.path.join(directory, f'ru_RU-{voice}-medium.onnx')
    options = ort.SessionOptions()
    options.intra_op_num_threads = 2
    options.inter_op_num_threads = 1
    with open(model + '.json', encoding='utf8') as config:
        return PiperVoice(session=ort.InferenceSession(model, options, providers=['CPUExecutionProvider']),
                          config=PiperConfig.from_dict(json.load(config)))


def neural(directory, voice, text, rate):
    # Piper uses a process-global phonemizer. Cancellation must not race the next phrase.
    with _synth_lock:
        os.environ['ORT_DISABLE_TELEMETRY'] = '1'
        from piper_tts import SynthesisConfig
        speaker = load_voice(directory, voice)
        chunks = speaker.synthesize(text, SynthesisConfig(length_scale=1/rate))
        data = b''.join(chunk.audio_int16_bytes for chunk in chunks)
        audio = resample(data, speaker.config.sample_rate)
        # Remove only leading near-silence, leaving 40ms before the onset.
        for start in range(0, min(len(audio), 48000), 960):
            if any(abs(x) > 90 for x in memoryview(audio)[start:start+960].cast('h')):
                return audio[max(0, start-3840):]
        return audio


async def synthesize(text, rate, voice='dmitri'):
    directory = os.getenv('RTC_PIPER_DIR')
    if directory and voice in PIPER_VOICES:
        try:
            async with asyncio.timeout(6):
                return await asyncio.to_thread(neural, directory, voice, text, rate)
        except Exception:
            pass  # Missing model, timeout or synthesis error: use offline fallback.
    proc = await asyncio.create_subprocess_exec(
        os.environ.get('RTC_ESPEAK', 'espeak-ng'), '-v', 'ru', '--stdout',
        '-s', str(round(175 * rate)), '--stdin', stdin=asyncio.subprocess.PIPE,
        stdout=asyncio.subprocess.PIPE, stderr=asyncio.subprocess.DEVNULL)
    raw = bytearray()
    try:
        async with asyncio.timeout(15):
            proc.stdin.write(text.encode('utf-8'))
            proc.stdin.close()
            while chunk := await proc.stdout.read(65536):
                raw.extend(chunk)
                if len(raw) > 6_000_000:
                    raise ValueError('speech too long')
            if await proc.wait():
                raise ValueError('synthesis failed')
    finally:
        if proc.returncode is None:
            try:
                proc.kill()
            except ProcessLookupError:
                pass
            await proc.stdout.read()
            await proc.wait()

    # espeak's streaming WAV header declares a placeholder length; use actual bytes.
    with wave.open(io.BytesIO(raw)) as src:
        hz = src.getframerate()
        if src.getnchannels() != 1 or src.getsampwidth() != 2 or not 8000 <= hz <= 48000:
            raise ValueError('invalid speech format')
        data = src.readframes(120 * hz + 1)
    return resample(data, hz)


def resample(data, hz):
    if not data or len(data) > hz * 240:
        raise ValueError('invalid speech length')
    frame = av.AudioFrame(format='s16', layout='mono', samples=len(data)//2)
    frame.sample_rate = hz
    frame.planes[0].update(data)
    resampler = av.AudioResampler(format='s16', layout='mono', rate=48000)
    return b''.join(pcm(f) for f in resampler.resample(frame) + resampler.resample(None))


def fish_pcm(audio):
    if not isinstance(audio, str) or len(audio) > 4 * ((FISH_MAX_BYTES + 2) // 3):
        raise ValueError('invalid audio')
    raw = base64.b64decode(audio, validate=True)
    if len(raw) > FISH_MAX_BYTES or int.from_bytes(raw[4:8], 'little') != len(raw) - 8:
        raise ValueError('invalid WAV length')
    with wave.open(io.BytesIO(raw)) as src:
        frames = src.getnframes()
        if src.getparams()[:3] != (1, 2, 44100) or not 0 < frames <= 120 * 44100:
            raise ValueError('invalid Fish format')
        data = src.readframes(frames + 1)
        if len(data) != frames * 2:
            raise ValueError('invalid PCM length')
    result = resample(data, 44100)
    if not result:
        raise ValueError('empty speech')
    return result


class Playback(AudioStreamTrack):
    def __init__(self, fail, next_notice=None, render=synthesize):
        super().__init__()
        self.fail = fail
        self.render = render
        self.next_notice = next_notice
        self.notice_job = self.notice_audio = False
        self.queue = deque()
        self.job = None
        self.audio = memoryview(b'')
        self.pts = 0
        self.deadline = self.echo_until = 0
        self.timing = None
        self.paused = False
        self.on_phase = None
        self.on_start = None  # called with the tag and the duration of each client phrase chunk that starts playing
        self.audio_text = self.job_text = ''
        self.audio_tag = self.job_tag = None
        self.total_bytes = 0

    async def warm(self, voice):
        directory = os.getenv('RTC_PIPER_DIR')
        if directory:
            try:
                await asyncio.to_thread(neural, directory, voice, 'Yes.', 1)
            except Exception:
                pass  # The actual phrase still has the offline fallback.

    def remaining_text(self):
        # PCM is constant-rate. Estimate the current word, rounding back to
        # its start; audio resumption itself is exact and never resynthesized.
        parts = []
        if self.audio and self.audio_text and self.total_bytes and not self.notice_audio:
            index = len(self.audio_text) * (self.total_bytes - len(self.audio)) // self.total_bytes
            parts.append(self.audio_text[self.audio_text.rfind(' ', 0, index+1)+1:])
        if self.job and not self.notice_job and not self.job.cancelling():
            parts.append(self.job_text)
        parts.extend(item[0] for item in self.queue)
        return ' '.join(parts).strip()[:1000]

    def interrupt(self, notices_only=False):
        if not notices_only:
            self.paused = False
            self.queue.clear()
        if not notices_only or self.notice_audio:
            self.audio = memoryview(b'')
            self.notice_audio = False
        if notices_only and not self.notice_job:
            return
        if self.job and not self.job.cancelling():
            if self.job.done():
                self.job.exception()
                self.job = None
            else:
                self.job.cancel()

    async def recv(self):
        loop = asyncio.get_running_loop()
        await asyncio.sleep(max(0, self.deadline - loop.time()))
        self.deadline = max(self.deadline + .02, loop.time() + .01)
        if self.job and self.job.done() and not self.audio:
            try:
                self.audio = memoryview(self.job.result())
                self.total_bytes = len(self.audio)
                self.audio_text = self.job_text
                self.audio_tag = None if self.notice_job else self.job_tag
                self.notice_audio = self.notice_job
                if self.audio_tag and self.on_start:
                    self.on_start(self.audio_tag, len(self.audio) * 1000 // 96000)
            except asyncio.CancelledError:
                pass
            except Exception:
                if not self.notice_job:
                    self.fail()
            self.job = None
        if not self.job:
            # Never prefetch a notice over regular speech. Normal phrases can
            # still be synthesized while a notice is playing.
            phrase = self.queue.popleft() if self.queue else None
            self.notice_job = False
            if not phrase and not self.audio and self.next_notice and time.monotonic() >= self.echo_until:
                phrase = self.next_notice()
                self.notice_job = bool(phrase)
            tag = phrase[3] if phrase and len(phrase) > 3 and not self.notice_job else None
            if phrase and not self.notice_job and phrase[2] in FISH_VOICES:
                part, rest = fish_phrase(phrase[0])
                if rest:
                    after = tag and (tag[0], tag[1], tag[2] + len(phrase[0]) - len(rest))
                    self.queue.appendleft((rest, *phrase[1:3], *([after] if tag else [])))
                if tag:
                    tag = (tag[0], tag[1], tag[2], tag[2] + len(phrase[0]) - len(rest), bool(rest))
                phrase = (part, *phrase[1:])
            elif tag:
                tag = (tag[0], tag[1], tag[2], tag[1], False)
            if phrase:
                self.job_text = phrase[0]
                self.job_tag = tag
                self.job = asyncio.create_task(self.render(*phrase[:3]))
                if self.timing:
                    self.timing(self.job)
        frame = av.AudioFrame(format='s16', layout='mono', samples=960)
        if self.on_phase:
            self.on_phase()
        if self.paused:
            frame.planes[0].update(bytes(1920))
        else:
            if self.audio:
                self.echo_until = time.monotonic() + .35
            frame.planes[0].update(bytes(self.audio[:1920]).ljust(1920, b'\0'))
            self.audio = self.audio[1920:]
        frame.sample_rate = 48000
        frame.time_base = Fraction(1, 48000)
        frame.pts = self.pts
        self.pts += 960
        return frame


class Session:
    def __init__(self, output, radio_changed=None, fallback=None):
        self.output = output
        self.fallback = fallback
        self.voice = 'dmitri'
        self.done = asyncio.Event()
        self.channel = None
        self.muted = False
        self.pending = set()
        self.serial = 0
        self.silence_ms = DEFAULT_SILENCE_MS
        self.reset()
        self.private_audio = False
        self.radio_changed = radio_changed
        self.radio = None
        self.notices = deque(maxlen=8)
        self.resume_at = 0
        self.fish_pending = {}
        self.playback = Playback(self.fail, self.next_notice, self.render)
        self.failed = False
        self.barge = None  # old clients expect the original speaking event
        self.last_phase = None
        self.thinking = False
        self.playback.on_phase = self.phase
        self.playback.on_start = self.started

    def phase(self):
        if self.barge is None:
            return
        p = self.playback
        if self.pending:
            value = 'recognizing'
        elif self.segment.data and p.paused:
            value = 'paused'
        elif p.audio:
            value = 'speaking'
        elif p.job or p.queue:
            value = 'synthesizing'
        elif self.thinking:
            value = 'thinking'
        else:
            value = 'listening'
        if value != self.last_phase:
            self.last_phase = value
            self.send(type='phase', phase=value)

    def started(self, tag, ms):
        # A client phrase chunk starts playing: its exact duration and the part of the phrase text it covers.
        sid, total, start, end, more = tag
        if self.barge is not None and isinstance(sid, int):
            self.send(type='phrase', index=sid, ms=ms, **{'from': start, 'to': end, 'chars': total, 'more': more})

    def reset(self):
        self.pending.clear()
        self.segment = Segment(self.silence_ms)
        self.resampler = av.AudioResampler(format='s16', layout='mono', rate=16000, frame_size=320)

    def send(self, **msg):
        if self.channel and self.channel.readyState == 'open':
            if self.channel.bufferedAmount > 65536:
                self.done.set()
                return
            self.channel.send(json.dumps(msg, ensure_ascii=False))

    def fail(self):
        if not self.done.is_set():
            self.failed = True
            self.send(type='error')
            self.done.set()

    async def render(self, text, rate, voice):
        if voice in FISH_VOICES:
            self.serial += 1
            key = str(self.serial)
            reply = self.fish_pending[key] = asyncio.get_running_loop().create_future()
            try:
                async with asyncio.timeout(FISH_TIMEOUT):
                    await self.output(type='fish', id=key, text=text, rate=rate, voice=voice)
                    audio = await reply
                    if audio is not None:
                        return await asyncio.to_thread(fish_pcm, audio)
                    reason = 'provider'
            except TimeoutError:
                reason = 'worker_timeout'
            except Exception:  # CancelledError on barge-in must not start fallback.
                reason = 'invalid_audio'
            finally:
                self.fish_pending.pop(key, None)
            if self.fallback:
                self.fallback(key, reason)
            voice = 'dmitri'
        return await synthesize(text, rate, voice)

    def next_notice(self):
        if (self.radio and self.notices and not self.segment.data and not self.pending
                and time.monotonic() >= self.resume_at):
            text = self.notices.popleft()
            if self.radio[1] in FISH_VOICES:
                text, rest = fish_phrase(text)
                if rest:
                    self.notices.appendleft(rest)
            return (text, *self.radio)

    def configure_radio(self, msg):
        rate, voice = msg.get('rate'), msg.get('voice', self.voice)
        enabled = (msg.get('enabled') is True and msg.get('targets') == ['orchestrator']
                   and voice in VOICES and type(rate) in (int, float) and .5 <= rate <= 2)
        changed = enabled != bool(self.radio)
        self.radio = (rate, voice) if enabled else None
        if not enabled:
            self.notices.clear()
            self.playback.interrupt(notices_only=True)
        if changed and self.radio_changed:
            self.radio_changed(enabled)

    def message(self, raw):
        try:
            if not isinstance(raw, str) or len(raw) > 8192:
                raise ValueError()
            msg = json.loads(raw)
            kind = msg['type']
            if kind == 'barge' and isinstance(msg.get('enabled'), bool):
                # Full duplex: the microphone stays open while the reply is generated and spoken, so speech can
                # always interrupt it. A client asking to be deaf during playback ('enabled': false) is ignored.
                self.barge = True
                self.phase()
            elif kind == 'vad':
                ms = msg.get('silenceMs')
                if type(ms) is int and ms in (900, DEFAULT_SILENCE_MS, 2200, 3500, 5000):
                    self.silence_ms = self.segment.silence_ms = ms
            elif kind == 'radio':
                self.configure_radio(msg)
            elif kind == 'interrupt':
                self.thinking = False
                self.playback.interrupt()
                # The client also interrupts on speech onset and transcript
                # delivery. Keep notices received while the user was talking.
                if not self.segment.data and not self.pending and time.monotonic() >= self.resume_at:
                    self.notices.clear()
            elif kind == 'mute' and isinstance(msg['muted'], bool):
                self.muted = msg['muted']
                self.reset()
                self.playback.paused = False
            elif kind == 'say':
                text, rate = msg['text'], msg.get('rate', 1)
                if (not isinstance(text, str) or not text.strip() or len(text) > 1500 or
                        type(rate) not in (int, float) or not .5 <= rate <= 2):
                    raise ValueError()
                # Bound a burst by text as well as count. A single 3200-char
                # final can exceed 16 sentences; never kill capture for overflow.
                queue = self.playback.queue
                if len(queue) >= 256 or sum(len(item[0]) for item in queue) + len(text) > 16000:
                    return
                voice = msg.get('voice', self.voice)
                if voice not in VOICES:
                    raise ValueError()
                if '[QUIET]' not in text.upper():
                    self.thinking = False
                    sid = msg.get('id')
                    text = text.strip()
                    tag = (sid, len(text), 0) if type(sid) is int and 0 <= sid < 1 << 31 else None
                    self.playback.queue.append((text, rate, voice, tag) if tag else (text, rate, voice))
            else:
                raise ValueError()
        except (ValueError, KeyError, TypeError, RecursionError):
            self.fail()

    def attach(self, channel):
        if self.channel or channel.label != 'voice':
            self.fail()
            return
        self.channel = channel
        channel.on('message', self.message)
        channel.on('close', self.done.set)

    def command(self, msg):
        if msg['type'] == 'error':
            self.fail()
        elif msg['type'] == 'fish':
            key = msg.get('id')
            reply = self.fish_pending.get(key) if isinstance(key, str) else None
            if reply and not reply.done():
                reply.set_result(msg.get('audio'))
        elif msg['type'] == 'private':
            # Server-only audio, never forwarded to Fish or browser text/SSE.
            text = msg.get('text')
            if isinstance(text, str) and 0 < len(text) <= 1500:
                self.playback.interrupt()
                self.playback.queue.append((text, 1, 'dmitri'))
                self.reset()
                self.thinking = False
                self.private_audio = True
        elif msg['type'] == 'notify':
            text = msg.get('text')
            if (self.radio and self.channel and self.channel.readyState == 'open'
                    and not self.done.is_set() and isinstance(text, str) and text.strip()
                    and len(text) <= 1500 and '[QUIET]' not in text.upper()):
                self.notices.append(text.strip())
        elif msg['type'] == 'transcript':
            key = msg['id']
            if key in self.pending and not self.muted:
                self.pending.remove(key)
                text = msg['text']
                if not isinstance(text, str) or len(text) > 8192:
                    raise ValueError()
                self.resume_at = time.monotonic() + .6
                if self.barge is not None:
                    if not text.strip():
                        self.playback.paused = bool(self.pending or self.segment.data)
                        self.phase()
                        return
                    self.thinking = True
                    self.playback.interrupt()
                    self.phase()
                self.send(type='transcript', text=text)
        else:
            raise ValueError()

    async def finish_segment(self, event):
        more, released, cont = self.segment.capped, self.segment.released, self.segment.last_cont
        self.segment.capped = self.segment.released = self.segment.last_cont = False
        if event:
            await self.submit(event, more, cont)
        elif released:
            await self.output(type='release')

    async def submit(self, event, more=False, cont=False):
        if len(self.pending) >= 8:
            self.fail()
            return
        self.serial += 1
        key = str(self.serial)
        self.pending.add(key)
        self.phase()
        extra = {}
        if self.playback.paused and not self.private_audio:
            extra = dict(interrupted=True, tail=self.playback.remaining_text())
        if more:
            extra['more'] = True
        if cont:
            extra['cont'] = True  # tail of a split utterance: never a request on its own
        await self.output(type='speech', id=key, audio=wav64(event), vad_ms=round((time.monotonic()-self.last_voice)*1000), **extra)

    async def listen(self, track):
        while True:
            # Opus discontinuous transmission can stop packets entirely during
            # silence. Finish the utterance even if no silent PCM frames arrive.
            try:
                timeout = max(0, self.last_voice + self.segment.hangover_frames * .02 - time.monotonic()) if self.segment.data else None
                async with asyncio.timeout(timeout):
                    frame = await track.recv()
            except TimeoutError:
                if self.segment.data and not self.muted:
                    audio = self.segment.finish()
                    if audio or self.segment.released:
                        await self.finish_segment(audio)
                    elif not self.pending:
                        self.playback.paused = False
                continue
            if self.private_audio:
                if (self.playback.audio or self.playback.job or self.playback.queue
                        or time.monotonic() < self.playback.echo_until):
                    continue
                self.private_audio = False
            if self.muted or not self.channel:
                continue
            for f in self.resampler.resample(frame):
                playing = bool(self.playback.audio) or time.monotonic() < self.playback.echo_until
                if self.barge is False and playing:
                    if self.segment.history or self.segment.data:
                        self.segment.reset()
                    continue
                was_active = bool(self.segment.data)
                event = self.segment.push(pcm(f), playing)
                if was_active and not self.segment.data and not event and not self.pending:
                    self.playback.paused = False
                if self.segment.attack and self.segment.attack[-1] and not self.segment.data:
                    self.resume_at = time.monotonic() + .25
                if event == 'speaking' or (self.segment.data and self.segment.quiet == 0):
                    self.last_voice = time.monotonic()
                if event == 'speaking':
                    if self.barge and (self.playback.audio or self.playback.job or self.playback.queue):
                        self.playback.paused = True
                    else:
                        self.playback.interrupt(notices_only=True)
                    self.phase()
                    if self.barge is None or self.playback.paused:
                        self.send(type='speaking')
                elif event or self.segment.released:
                    await self.finish_segment(event)


async def run():
    bind_ice()
    loop = asyncio.get_running_loop()
    reader = asyncio.StreamReader(limit=16 * 1024 * 1024)  # 11 MiB WAV as base64 NDJSON
    await loop.connect_read_pipe(lambda: asyncio.StreamReaderProtocol(reader), sys.stdin.buffer)
    transport, proto = await loop.connect_write_pipe(asyncio.streams.FlowControlMixin, sys.stdout.buffer)
    writer = asyncio.StreamWriter(transport, proto, None, loop)

    async def output(**message):
        writer.write(json.dumps(message).encode() + b'\n')
        await asyncio.wait_for(writer.drain(), 5)

    def radio_changed(enabled):
        writer.write(json.dumps(dict(type='radio', enabled=enabled)).encode() + b'\n')

    def fallback(key, reason):
        writer.write(json.dumps(dict(type='fish_fallback', id=key, reason=reason)).encode() + b'\n')

    s = Session(output, radio_changed, fallback)
    if os.getenv('RTC_DIAGNOSTICS') == '1':
        def timing(job):
            start = time.monotonic()
            job.add_done_callback(lambda _: asyncio.create_task(output(type='timing',tts_ms=round((time.monotonic()-start)*1000))))
        s.playback.timing = timing
    pc = RTCPeerConnection(RTCConfiguration(iceServers=[], bundlePolicy=RTCBundlePolicy.MAX_BUNDLE))
    pc.on('datachannel', s.attach)

    @pc.on('connectionstatechange')
    def changed():
        if pc.connectionState in ('closed', 'failed', 'disconnected'):
            s.done.set()

    async def commands():
        while line := await reader.readline():
            s.command(json.loads(line))
            if s.done.is_set():
                break

    def check_channel():
        if not s.channel:
            s.fail()

    tasks = []
    timer = warm = None
    try:
        async with asyncio.timeout(20):
            line = await reader.readline()
            if not line:
                return
            msg = json.loads(line)
            if msg['type'] != 'offer':
                raise ValueError()
            if msg.get('voice') in VOICES:
                s.voice = msg['voice']
            transceiver = pc.addTransceiver(s.playback, direction='sendrecv')
            transceiver.setCodecPreferences([c for c in RTCRtpSender.getCapabilities('audio').codecs
                                             if c.mimeType.lower() == 'audio/opus'])
            await pc.setRemoteDescription(RTCSessionDescription(offer_sdp(msg['sdp']), 'offer'))
            await pc.setLocalDescription(await pc.createAnswer())
            answer = pc.localDescription.sdp
            if transceiver.currentDirection != 'sendrecv' or 'a=candidate:' not in answer:
                raise ValueError()
            await output(type='answer', sdp=answer)
        preferred = s.voice if s.voice in PIPER_VOICES else 'dmitri'
        warm = asyncio.create_task(s.playback.warm(preferred))
        timer = loop.call_later(25, check_channel)
        tasks = [asyncio.create_task(coro) for coro in (
            s.done.wait(), commands(), s.listen(transceiver.receiver.track))]
        await asyncio.wait(tasks, timeout=3600, return_when=asyncio.FIRST_COMPLETED)
        for task in tasks:
            if task.done() and task.exception():
                s.fail()
        if s.failed:
            await asyncio.sleep(.15)  # let SCTP flush the terminal error
    finally:
        if timer:
            timer.cancel()
        if warm:
            tasks.append(warm)
        for task in tasks:
            task.cancel()
        job = s.playback.job
        s.playback.interrupt()
        await asyncio.gather(*tasks, *([job] if job else []), return_exceptions=True)
        await pc.close()
        writer.close()


if __name__ == '__main__':
    logging.disable(logging.CRITICAL)
    try:
        asyncio.run(run())
    except Exception:
        sys.exit(1)
