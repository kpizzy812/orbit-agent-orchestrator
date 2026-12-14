"""Local Shortcut bridge: one JSON line in, one self-sized RIFF/WAV out."""
import io
import json
import os
import sys
import wave

# Isolated Python (-I) excludes even the script directory.
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import worker


def main():
    directory = os.environ['RTC_PIPER_DIR']
    for line in sys.stdin.buffer:
        request = json.loads(line)
        text, voice = request['text'], request['voice']
        if voice not in worker.VOICES or not 1 <= len(text) <= 1200:
            raise ValueError('Invalid speech request')
        pcm = worker.neural(directory, voice, text, 1)
        if not pcm or len(pcm) > 150 * 96000:
            raise ValueError('Invalid audio length')
        buf = io.BytesIO()
        with wave.open(buf, 'wb') as out:
            out.setnchannels(1)
            out.setsampwidth(2)
            out.setframerate(48000)
            out.writeframes(pcm)
        sys.stdout.buffer.write(buf.getbuffer())
        sys.stdout.buffer.flush()


if __name__ == '__main__':
    main()
