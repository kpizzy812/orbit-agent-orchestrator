FROM node:24-bookworm
WORKDIR /opt/orbit
COPY package.json ./
COPY src/ ./src/
COPY runner/ ./runner/
COPY scripts/ ./scripts/
COPY docs/SOUL.default*.md ./docs/
RUN chmod -R a+rX /opt/orbit && mkdir data tmp && chown node:node data tmp
USER node
ENV HOME=/home/node PATH=/home/node/.local/bin:$PATH
CMD ["node", "src/bot/bot.mjs"]
