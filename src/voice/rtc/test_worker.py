import asyncio
import base64
import io
import json
import os
import sys
import unittest
import wave
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import patch

from aiortc import RTCConfiguration, RTCPeerConnection, RTCSessionDescription

if __package__:
    from . import worker
else:
    import worker


class Unit(unittest.TestCase):
    def test_limit(self):
        vad = worker.Segment()
        for _ in range(50):
            self.assertIsNone(vad.push(bytes(640)))
        vad = worker.Segment()
        with patch.object(vad.vad, 'is_speech', return_value=True):
            events = [vad.push(b'\x00\x10' * 320) for _ in range(600)]
        self.assertEqual(events[7], 'speaking')
        self.assertEqual(len(events[-1]), 384000)

    def test_hard_limit_continues_without_gap_and_marks_the_part(self):
        vad = worker.Segment()
        speech, silence = b'\x00\x10' * 320, bytes(640)
        with patch.object(vad.vad, 'is_speech', return_value=True):
            events = [vad.push(speech) for _ in range(600)]
        first = events[-1]
        self.assertEqual(len(first), 384000)
        self.assertTrue(vad.capped and vad.cont)
        vad.capped = False
        with patch.object(vad.vad, 'is_speech', return_value=True):
            for _ in range(300):
                self.assertIsNone(vad.push(speech))
        self.assertEqual(len(vad.data), 300 * 640, 'every frame after the cut is kept')
        with patch.object(vad.vad, 'is_speech', return_value=False):
            ends = [vad.push(silence) for _ in range(80)]
        tail = next(x for x in ends if x)
        self.assertEqual(len(tail), 300 * 640 + 75 * 640)
        self.assertFalse(vad.capped, 'a natural end is not marked as continued')

    def test_continuation_is_marked_so_its_tail_is_never_a_request_alone(self):
        vad = worker.Segment()
        speech = b'\x00\x10' * 320
        with patch.object(vad.vad, 'is_speech', return_value=True):
            first = [vad.push(speech) for _ in range(600)][-1]
        self.assertTrue(first and vad.capped)
        self.assertFalse(vad.last_cont, 'the head of an utterance is not a continuation')
        with patch.object(vad.vad, 'is_speech', return_value=True):
            for _ in range(60):
                vad.push(speech)
        with patch.object(vad.vad, 'is_speech', return_value=False):
            tail = next(x for x in [vad.push(bytes(640)) for _ in range(80)] if x)
        self.assertTrue(tail)
        self.assertTrue(vad.last_cont)
        with patch.object(vad.vad, 'is_speech', return_value=True):
            for _ in range(20):
                vad.push(speech)
        with patch.object(vad.vad, 'is_speech', return_value=False):
            own = next(x for x in [vad.push(bytes(640)) for _ in range(80)] if x)
        self.assertTrue(own)
        self.assertFalse(vad.last_cont, 'the next independent phrase is a fresh head')

    def test_continuation_without_speech_releases_the_held_part(self):
        vad = worker.Segment()
        with patch.object(vad.vad, 'is_speech', return_value=True):
            for _ in range(600):
                vad.push(b'\x00\x10' * 320)
        with patch.object(vad.vad, 'is_speech', return_value=False):
            ends = [vad.push(bytes(640)) for _ in range(120)]
        self.assertFalse(any(ends))
        self.assertTrue(vad.released)

    def test_pause_inside_phrase(self):
        vad = worker.Segment()
        with patch.object(vad.vad, 'is_speech', return_value=True):
            frames = [b'\x00\x10' * 320] * 14
            silence = [bytes(640)] * 75
            events = [vad.push(block) for block in frames + silence[:60] + frames + silence]
        self.assertEqual([x for x in events[:-1] if x], ['speaking'])
        self.assertEqual(len(events[-1]), len(events) * 640)

    def test_vad_presets_survive_mute_and_finish_on_exact_frame(self):
        for ms in (900, 1500, 2200):
            s = worker.Session(None)
            s.message(json.dumps(dict(type='vad', silenceMs=ms)))
            s.message(json.dumps(dict(type='vad', silenceMs=10)))
            s.message(json.dumps(dict(type='mute', muted=True)))
            s.message(json.dumps(dict(type='mute', muted=False)))
            self.assertFalse(s.failed)
            with patch.object(s.segment.vad, 'is_speech', return_value=True):
                frames = [b'\x00\x10' * 320] * 14 + [bytes(640)] * (ms // 20)
                events = [s.segment.push(block) for block in frames]
            self.assertEqual([x for x in events[:-1] if x], ['speaking'])
            self.assertEqual(len(events[-1]), len(frames) * 640)

    def test_preroll_before_onset_survives_both_attack_windows(self):
        for playing, attack in [(False, 8), (True, 14)]:
            with self.subTest(playing=playing):
                vad = worker.Segment()
                quiet = [bytes([n, 0]) * 320 for n in range(40)]
                speech = [b'\x00\x10' * 320] * attack
                with patch.object(vad.vad, 'is_speech', return_value=True):
                    events = [vad.push(block, playing) for block in quiet + speech]
                self.assertEqual(events[-1], 'speaking')
                self.assertEqual(vad.data, b''.join(quiet[-18:] + speech))

    def test_soft_speech_inside_an_utterance_does_not_start_the_silence_countdown(self):
        vad = worker.Segment(1500)
        loud, soft = b'\x00\x10' * 320, b'\x00\x03' * 320  # rms ~4096 vs ~768
        with patch.object(vad.vad, 'is_speech', return_value=True):
            events = [vad.push(loud) for _ in range(14)]
            self.assertEqual([e for e in events if e], ['speaking'])
            # 2 s of quiet-but-voiced speech must not end the phrase (hangover is 1.5 s).
            self.assertTrue(all(vad.push(soft) is None for _ in range(100)))
        self.assertEqual(vad.quiet, 0)

    def test_noise_and_barge_in(self):
        vad = worker.Segment()
        for _ in range(3000):
            self.assertIsNone(vad.push(bytes(640)))
        with patch.object(vad.vad, 'is_speech', return_value=True):
            for _ in range(100):
                self.assertIsNone(vad.push(b'\x00\x04' * 320, playing=True))
            for _ in range(7):
                self.assertIsNone(vad.push(b'\x00\x10' * 320))
            self.assertIsNone(vad.finish())
            # A 240 ms burst followed by silence must not cut off the bot.
            for block in [b'\x00\x10' * 320] * 12 + [bytes(640)] * 18:
                self.assertIsNone(vad.push(block, playing=True))
            events = [vad.push(b'\x00\x10' * 320, playing=True) for _ in range(16)]
            self.assertEqual(events[13], 'speaking')
            self.assertTrue(vad.finish())

    @unittest.skipUnless(os.getenv('RTC_PIPER_DIR'), 'requires installed Piper models')
    def test_neural_voices(self):
        for voice in worker.PIPER_VOICES:
            with self.subTest(voice=voice):
                data = worker.neural(os.environ['RTC_PIPER_DIR'], voice, 'Check', 1.15)
                self.assertGreater(len(data), 16000)
                self.assertGreater(max(memoryview(data).cast('h')), 500)

    def test_mute_and_interrupt(self):
        session = worker.Session(None)
        received = []
        session.send = lambda **msg: received.append(msg)
        session.pending.add('1')
        session.segment.push(bytes(640))
        session.message('{"type":"mute","muted":true}')
        self.assertFalse(session.segment.history)
        session.message('{"type":"mute","muted":false}')
        session.command(dict(type='transcript', id='1', text='late'))
        self.assertFalse(received)
        session.message('{"type":"say","text":"test","rate":1}')
        self.assertTrue(session.playback.queue)
        session.playback.audio = memoryview(b'abc')
        session.message('{"type":"interrupt"}')
        self.assertFalse(session.playback.audio or session.playback.queue)

    def test_radio_requires_solo_handshake_and_waits_for_silence(self):
        changes = []
        s = worker.Session(None, changes.append)
        s.channel = SimpleNamespace(readyState='open')
        config = dict(type='radio', enabled=True, targets=['orchestrator'], rate=1.25, voice='irina')
        notice = dict(type='notify', text='Important')
        s.command(notice)
        for invalid in [dict(targets=['orchestrator', 'a']), dict(targets=['a']),
                        dict(enabled=1), dict(rate=True), dict(voice='unknown')]:
            s.message(json.dumps(config | invalid))
            s.command(notice)
        self.assertFalse(s.notices or changes)
        s.message(json.dumps(config))
        s.command(dict(type='notify', text=' [QUIET] '))
        s.segment.data.extend(b'voice')
        s.command(notice)
        self.assertIsNone(s.next_notice())
        s.message('{"type":"interrupt"}')
        s.segment.reset()
        s.pending.add('1')
        self.assertIsNone(s.next_notice())
        s.pending.clear()
        self.assertEqual(s.next_notice(), ('Important', 1.25, 'irina'))
        for i in range(10):
            s.command(dict(type='notify', text=str(i)))
        self.assertEqual(len(s.notices), 8)
        s.message(json.dumps(config | dict(enabled=False)))
        self.assertFalse(s.notices or s.failed)
        self.assertEqual(changes, [True, False])

    def test_filter(self):
        sdp = 'm=audio 9\na=candidate:1 1 udp 1 127.0.0.1 9999 typ host\nm=application 9\na=end-of-candidates\n'
        self.assertNotIn('candidate', worker.offer_sdp(sdp))


def fish_audio(hz=44100):
    out = io.BytesIO()
    with wave.open(out, 'wb') as wav:
        wav.setparams((1, 2, hz, 0, 'NONE', ''))
        wav.writeframes((b'\x00\x20' * 49 + b'\x00\xe0' * 49) * 900)
    return base64.b64encode(out.getvalue()).decode()


class PhraseEvents(unittest.IsolatedAsyncioTestCase):
    async def test_phrase_event_carries_index_duration_and_text_span(self):
        events = []

        async def output(**msg):
            s.command(dict(type='fish', id=msg['id'], audio='ok'))

        class Channel:
            readyState = 'open'
            bufferedAmount = 0
            def send(self, raw):
                events.append(json.loads(raw))

        s = worker.Session(output)
        s.channel = Channel()
        s.barge = True
        s.voice = 'fish'
        long_text = 'One two three. ' + 'Words ' * 40 + 'End.'
        s.message(json.dumps(dict(type='say', id=3, text=long_text)))
        s.message(json.dumps(dict(type='say', id=4, text='Second.')))
        s.message(json.dumps(dict(type='say', text='No id.')))
        with patch.object(worker, 'fish_pcm', return_value=bytes(96000)):
            while s.playback.queue or s.playback.job or s.playback.audio:
                await s.playback.recv()
                if s.playback.job:
                    await s.playback.job
        phrases = [e for e in events if e['type'] == 'phrase']
        self.assertEqual([e['index'] for e in phrases[:-1]][-1], 3)
        self.assertEqual(phrases[-1]['index'], 4)
        self.assertTrue(all(e['ms'] == 1000 for e in phrases))
        mine = [e for e in phrases if e['index'] == 3]
        self.assertGreater(len(mine), 1)  # the long phrase is cut into chunks, each reports its own span
        self.assertEqual(mine[0]['from'], 0)
        self.assertEqual([e['to'] for e in mine[:-1]], [e['from'] for e in mine[1:]])
        self.assertEqual(mine[-1]['to'], mine[-1]['chars'])
        self.assertEqual([e['more'] for e in mine], [True] * (len(mine) - 1) + [False])
        self.assertEqual(len(phrases), len(mine) + 1)  # a say without an id produces no event

    async def test_bad_id_is_ignored_and_old_clients_get_no_event(self):
        events = []

        class Channel:
            readyState = 'open'
            bufferedAmount = 0
            def send(self, raw):
                events.append(json.loads(raw))

        s = worker.Session(None)
        s.channel = Channel()
        s.message(json.dumps(dict(type='say', id='x', text='Hello.')))
        self.assertEqual(len(s.playback.queue[0]), 3)
        s.playback.on_start((1, 5, 0, 5, False), 100)
        self.assertEqual(events, [])  # barge not negotiated: legacy client


class FishPlayback(unittest.IsolatedAsyncioTestCase):
    async def test_short_fish_requests_keep_order_and_do_not_break_capture(self):
        sent = []

        async def output(**msg):
            sent.append(msg['text'])
            s.command(dict(type='fish', id=msg['id'], audio='ok'))

        s = worker.Session(output)
        s.voice = 'fish'
        text = 'First. Price 3.14 dollars! ' + 'Words ' * 60 + 'Done.'
        s.message(json.dumps(dict(type='say', text=text)))
        for i in range(24):
            s.message(json.dumps(dict(type='say', text=f'Phrase {i}.')))
        with patch.object(worker, 'fish_pcm', return_value=bytes(1920)):
            while s.playback.queue or s.playback.job:
                await s.playback.recv()
                if s.playback.job:
                    await s.playback.job
        self.assertFalse(s.failed or s.done.is_set())
        self.assertEqual(sent[:2], ['First.', 'Price 3.14 dollars!'])
        self.assertEqual(' '.join(sent[:-24]), text)
        self.assertTrue(all(0 < len(part) <= worker.FISH_PHRASE for part in sent))
        self.assertEqual(sent[-24:], [f'Phrase {i}.' for i in range(24)])
        s.message(json.dumps(dict(type='radio', enabled=True, targets=['orchestrator'], rate=1)))
        s.notices.append('Important. Another item.')
        self.assertEqual(s.next_notice(), ('Important.', 1, 'fish'))
        self.assertEqual(s.next_notice(), ('Another item.', 1, 'fish'))
        s.command(dict(type='private', text='Private'))
        self.assertEqual(s.playback.queue[0][2], 'dmitri')

    async def test_reply_and_fallback(self):
        async def output(**msg):
            s.command(dict(type='fish', id=msg['id'], audio=audio))

        failures = []
        s = worker.Session(output, fallback=lambda key, code: failures.append(code))
        audio = fish_audio()
        with patch.object(worker, 'synthesize', return_value=b'local') as local:
            self.assertEqual(len(await s.render('Yes', 1, 'fish')), 2 * 48000 * 2)
            local.assert_not_awaited()
            for audio in (None, '!', audio[:-8], fish_audio(16000)):
                self.assertEqual(await s.render('Yes', 1.2, 'fish'), b'local')
                local.assert_awaited_with('Yes', 1.2, 'dmitri')
            async def stall(**msg):
                await asyncio.Event().wait()
            s.output = stall
            self.assertEqual(worker.FISH_TIMEOUT, 15)
            with patch.object(worker, 'FISH_TIMEOUT', .01):
                self.assertEqual(await s.render('Yes', 1, 'fish'), b'local')
            self.assertFalse(s.fish_pending or s.failed)
            self.assertEqual(failures, ['provider', 'invalid_audio', 'invalid_audio', 'invalid_audio', 'worker_timeout'])

    async def test_interrupt_discards_late_reply(self):
        requests = asyncio.Queue()
        async def output(**msg):
            requests.put_nowait(msg)

        s = worker.Session(output)
        with patch.object(worker, 'synthesize') as local:
            s.message(json.dumps(dict(type='say', voice='fish-street', text='Answer', rate=1.5)))
            await s.playback.recv()
            req = await asyncio.wait_for(requests.get(), 1)
            self.assertEqual(req, dict(type='fish', id='1', text='Answer', rate=1.5, voice='fish-street'))
            s.message('{"type":"interrupt"}')
            with self.assertRaises(asyncio.CancelledError):
                await s.playback.job
            s.command(dict(type='fish', id=req['id'], audio=fish_audio()))
            await s.playback.recv()
            self.assertFalse(s.fish_pending or s.playback.audio or s.failed)
            local.assert_not_awaited()


class SmartBargeIn(unittest.IsolatedAsyncioTestCase):
    async def drive(self, enabled):
        output, messages = [], []
        async def emit(**msg):
            output.append(msg)
        s = worker.Session(emit)
        s.channel = SimpleNamespace(readyState='open')
        s.send = lambda **msg: messages.append(msg)
        s.message(json.dumps(dict(type='barge', enabled=enabled)))
        p = s.playback
        p.audio = memoryview(b'\x00\x10' * 4800)
        p.total_bytes = len(p.audio) * 2
        p.audio_text = 'first part second part'
        p.queue.append(('And one more thought.', 1, 'dmitri'))
        frames = [SimpleNamespace(planes=[data], samples=320) for data in
                  [b'\x00\x10' * 320] * 16 + [bytes(640)] * 75]
        async def recv():
            if frames:
                return frames.pop(0)
            raise EOFError()
        s.resampler = SimpleNamespace(resample=lambda f: [f])
        with patch.object(s.segment.vad, 'is_speech', return_value=True):
            with self.assertRaises(EOFError):
                await s.listen(SimpleNamespace(recv=recv))
        return s, output, messages

    async def test_pause_resume_at_exact_sample(self):
        s, output, messages = await self.drive(True)
        self.assertTrue(output[0]['interrupted'])
        self.assertIn('second part And one more thought.', output[0]['tail'])
        self.assertEqual([e['phase'] for e in messages if e['type']=='phase'], ['listening','paused','recognizing'])
        p = s.playback
        p.queue.clear()
        original = bytes(p.audio)
        self.assertEqual(worker.pcm(await p.recv()), bytes(1920))
        self.assertEqual(bytes(p.audio), original)
        s.command(dict(type='transcript', id=output[0]['id'], text=''))
        self.assertEqual(worker.pcm(await p.recv()), original[:1920])
        self.assertEqual(bytes(p.audio), original[1920:])
        self.assertFalse(any(e['type']=='transcript' for e in messages))
        self.assertEqual(messages[-1]['phase'], 'speaking')

    async def test_real_interrupt_and_protected_playback(self):
        s, output, messages = await self.drive(True)
        s.command(dict(type='transcript', id=output[0]['id'], text='What is this about?'))
        self.assertFalse(s.playback.audio or s.playback.queue or s.playback.paused)
        self.assertEqual(messages[-2], dict(type='phase', phase='thinking'))
        self.assertEqual(messages[-1], dict(type='transcript', text='What is this about?'))
        # Full duplex: a client that asks to be deaf during playback is ignored; speech still reaches the dialog.
        s, output, messages = await self.drive(False)
        self.assertTrue(s.barge)
        self.assertTrue(output, 'the utterance spoken over the reply is still transcribed')
        self.assertTrue(any(e['type']=='speaking' for e in messages))
        s.message('{"type":"interrupt"}')
        self.assertFalse(s.playback.audio)


class RadioPlayback(unittest.IsolatedAsyncioTestCase):
    async def test_radio_does_not_cut_normal_speech_or_prefetch(self):
        s = worker.Session(None)
        s.channel = SimpleNamespace(readyState='open')
        config = dict(type='radio', enabled=True, targets=['orchestrator'], rate=1, voice='dmitri')
        s.message(json.dumps(config))
        p = s.playback
        p.audio = memoryview(bytes(5760))
        p.queue.append(('Answer', 1, 'irina'))
        s.command(dict(type='notify', text='News'))
        with patch.object(worker, 'synthesize', return_value=bytes(5760)) as synth:
            await p.recv()
            await p.job
            synth.assert_awaited_once_with('Answer', 1, 'irina')
            s.message(json.dumps(config | dict(enabled=False)))
            self.assertTrue(p.audio and p.job and not p.job.cancelled())
            s.message(json.dumps(config))
            s.command(dict(type='notify', text='News'))
            while p.audio or p.job:
                await p.recv()
            self.assertEqual(synth.await_count, 1)
            p.echo_until = 0
            await p.recv()
            await p.job
            synth.assert_awaited_with('News', 1, 'dmitri')
            p.queue.append(('Next', 1, 'irina'))
            await p.recv()
            self.assertTrue(p.audio)
            s.message(json.dumps(config | dict(enabled=False)))
            self.assertFalse(p.audio)
            await p.job
            synth.assert_awaited_with('Next', 1, 'irina')


class Loopback(unittest.IsolatedAsyncioTestCase):
    async def asyncSetUp(self):
        self.proc = await asyncio.create_subprocess_exec(
            sys.executable, '-B', str(Path(worker.__file__).resolve()),
            env=dict(RTC_BIND_IP='127.0.0.1', RTC_PIPER_DIR=os.getenv('RTC_PIPER_DIR', ''),
                     RTC_ESPEAK=os.getenv('RTC_ESPEAK', 'espeak-ng'), PATH='/usr/bin:/bin', LANG='C.UTF-8'),
            limit=600000,
            stdin=asyncio.subprocess.PIPE, stdout=asyncio.subprocess.PIPE,
            stderr=asyncio.subprocess.PIPE)
        self.addAsyncCleanup(self.cleanup)

    async def cleanup(self):
        if self.proc.returncode is None:
            self.proc.kill()
        await self.proc.wait()
        self.assertEqual(await self.proc.stderr.read(), b'')

    def write(self, **msg):
        self.proc.stdin.write(json.dumps(msg).encode() + b'\n')

    async def test_eof(self):
        self.proc.stdin.close()
        self.assertEqual(await asyncio.wait_for(self.proc.wait(), 4), 0)

    async def connect(self):
        pc = RTCPeerConnection(RTCConfiguration(iceServers=[]))
        self.addAsyncCleanup(pc.close)
        mic = worker.Playback(self.fail)
        pc.addTrack(mic)
        dc = pc.createDataChannel('voice')
        opened = asyncio.Event()
        messages = asyncio.Queue()
        dc.on('open', opened.set)
        dc.on('message', lambda text: messages.put_nowait(json.loads(text)))
        with patch('aioice.ice.get_host_addresses', return_value=['127.0.0.1']):
            await pc.setLocalDescription(await pc.createOffer())
        self.write(type='offer', sdp=worker.offer_sdp(pc.localDescription.sdp))
        answer = json.loads(await self.proc.stdout.readline())
        self.assertEqual(answer['type'], 'answer')
        for line in answer['sdp'].splitlines():
            if line.startswith('a=candidate:'):
                self.assertEqual(line.split()[4], '127.0.0.1')
        self.assertIn('opus/48000', answer['sdp'])
        await pc.setRemoteDescription(RTCSessionDescription(**answer))
        await opened.wait()
        return mic, dc, messages, pc.getReceivers()[0].track

    @unittest.skipUnless(os.getenv('RTC_PIPER_DIR'), 'set RTC_PIPER_DIR to test radio')
    async def test_stdin_radio(self):
        async with asyncio.timeout(12):
            _, dc, _, speaker = await self.connect()
            dc.send(json.dumps(dict(type='radio', enabled=True, targets=['orchestrator'], rate=1.25, voice='irina')))
            self.assertEqual(json.loads(await self.proc.stdout.readline()), dict(type='radio', enabled=True))
            self.write(type='notify', text='Important news')
            while True:
                frame = await speaker.recv()
                if max(memoryview(frame.planes[0]).cast('h')[:frame.samples*2]) > 500:
                    break
            dc.send('{"type":"radio","enabled":false}')
            self.assertEqual(json.loads(await self.proc.stdout.readline()), dict(type='radio', enabled=False))

    async def test_fish_radio_large_reply(self):
        async with asyncio.timeout(10):
            _, dc, _, speaker = await self.connect()
            dc.send(json.dumps(dict(type='radio', enabled=True, targets=['orchestrator'], rate=1.25, voice='fish')))
            self.assertEqual(json.loads(await self.proc.stdout.readline()), dict(type='radio', enabled=True))
            self.write(type='notify', text='News')
            req = json.loads(await self.proc.stdout.readline())
            self.assertEqual(req, dict(type='fish', text='News', rate=1.25, id='1', voice='fish'))
            self.write(type='fish', id=req['id'], audio=fish_audio())
            while True:
                frame = await speaker.recv()
                if max(memoryview(frame.planes[0]).cast('h')[:frame.samples*2]) > 500:
                    break

    async def test_disconnect(self):
        async with asyncio.timeout(8):
            _, dc, _, _ = await self.connect()
            dc.close()
            self.assertEqual(await self.proc.wait(), 0)

    @unittest.skipUnless(os.getenv('RTC_ESPEAK'), 'set RTC_ESPEAK to test synthesis')
    async def test_voice(self):
        async with asyncio.timeout(12):
            mic, dc, messages, speaker = await self.connect()
            dc.send(json.dumps(dict(type='say', text='Hello, world!', rate=1)))
            while True:
                frame = await speaker.recv()
                if max(memoryview(frame.planes[0]).cast('h')[:frame.samples*2]) > 500:
                    break
            dc.send('{"type":"interrupt"}')
            mic.audio = memoryview(await worker.synthesize('Check', 1))
            self.assertEqual(await messages.get(), {'type': 'speaking'})
            speech = json.loads(await self.proc.stdout.readline())
            self.assertEqual(speech['type'], 'speech')
            with wave.open(io.BytesIO(base64.b64decode(speech['audio']))) as wav:
                self.assertEqual(wav.getparams()[:3], (1, 2, 16000))
                self.assertTrue(3200 < wav.getnframes() <= 192000)
            self.write(type='transcript', id=speech['id'], text='Check')
            self.assertEqual(await messages.get(), dict(type='transcript', text='Check'))
            self.write(type='error')
            self.assertEqual(await messages.get(), dict(type='error'))
            self.assertEqual(await self.proc.wait(), 0)


if __name__ == '__main__':
    unittest.main()
