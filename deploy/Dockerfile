FROM node:24-bookworm
# Voice answers and long recordings are converted with ffmpeg.
RUN apt-get update && apt-get install -y --no-install-recommends ffmpeg && rm -rf /var/lib/apt/lists/*
WORKDIR /opt/orbit
COPY package.json ./
COPY src/ ./src/
COPY runner/ ./runner/
COPY scripts/ ./scripts/
COPY docs/SOUL.default*.md docs/voice-setup.md ./docs/
RUN chmod -R a+rX /opt/orbit && mkdir data tmp && chown node:node data tmp
USER node
ENV HOME=/home/node PATH=/home/node/.local/bin:$PATH
CMD ["node", "src/bot/bot.mjs"]
