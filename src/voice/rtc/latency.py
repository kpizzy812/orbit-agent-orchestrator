"""Measure one synthetic turn on loopback. No microphone, production bot or network by default."""
import asyncio
import base64
import json
import os
import sys
import time
from pathlib import Path
from unittest.mock import patch

from aiortc import RTCConfiguration, RTCPeerConnection, RTCSessionDescription
import worker


def ms():
    return time.monotonic_ns() // 1_000_000


async def measure(live=False):
    directory = os.environ['RTC_PIPER_DIR']
    # Generate the same input once, outside the measured session. Separate
    # process for the receiver so first synthesis starts with a cold cache.
    raw = worker.neural(directory, 'irina', 'Reply with words only: The connection check passed.', 1)
    pc = RTCPeerConnection(RTCConfiguration(iceServers=[]))
    mic = worker.Playback(lambda: None)
    pc.addTrack(mic)
    dc = pc.createDataChannel('voice')
    ready = asyncio.Event()
    dc.on('open', ready.set)
    env = dict(PATH='/usr/bin:/bin', RTC_BIND_IP='127.0.0.1', RTC_PIPER_DIR=directory,
               RTC_ESPEAK='/bin/false', OPENBLAS_NUM_THREADS='1', RTC_DIAGNOSTICS='1')
    child = await asyncio.create_subprocess_exec(sys.executable, '-I', '-u', str(Path(worker.__file__).resolve()),
        stdin=asyncio.subprocess.PIPE, stdout=asyncio.subprocess.PIPE, limit=700000, env=env)
    probe = None
    try:
        with patch('aioice.ice.get_host_addresses', return_value=['127.0.0.1']):
            await pc.setLocalDescription(await pc.createOffer())
        child.stdin.write((json.dumps(dict(type='offer',sdp=worker.offer_sdp(pc.localDescription.sdp)))+'\n').encode())
        await pc.setRemoteDescription(RTCSessionDescription(**json.loads(await child.stdout.readline())))
        await ready.wait()
        speaker = pc.getReceivers()[0].track
        async def first_sound():
            while True:
                frame = await speaker.recv()
                if max(memoryview(frame.planes[0]).cast('h')) > 350:
                    return ms()
        receiver = asyncio.create_task(first_sound())
        await asyncio.sleep(.2)
        mic.audio = memoryview(raw)
        msg = json.loads(await child.stdout.readline())
        assert msg['type'] == 'speech' and base64.b64decode(msg['audio']).startswith(b'RIFF')
        result = {'vad_ms':msg['vad_ms']}
        vad_end = ms()
        phrase = 'The connection check passed.'
        if live:
            probe = await asyncio.create_subprocess_exec('node', str(Path(__file__).with_name('probe.mjs')), *sys.argv[1:],
                stdin=asyncio.subprocess.PIPE, stdout=asyncio.subprocess.PIPE)
            probe.stdin.write(msg['audio'].encode())
            probe.stdin.close()
            output = await probe.stdout.readline()
            if not output:
                raise RuntimeError('Live probe failed')
            measured = json.loads(output)
            phrase = measured.pop('phrase')
            result.update(measured)
        start = ms()
        dc.send(json.dumps(dict(type='say',text=phrase,rate=1,voice='dmitri')))
        result['tts_ms'] = json.loads(await child.stdout.readline())['tts_ms']
        heard = await receiver
        result['tts_to_received_ms'] = heard - start
        if live:
            result['total_ms'] = heard - vad_end + result['vad_ms']
        result['first_audio_overhead_ms'] = result['tts_to_received_ms'] - result['tts_ms']
        print(json.dumps(result))
    finally:
        if probe and probe.returncode is None:
            probe.kill()
            await probe.wait()
        await pc.close()
        child.stdin.close()
        await child.wait()


async def main():
    async with asyncio.timeout(90):
        await measure(sys.argv[1:] in (['--live'], ['--live','--default-effort']))


if __name__ == '__main__':
    asyncio.run(main())
