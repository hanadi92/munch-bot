FROM node:22-slim
WORKDIR /app
ENV NODE_ENV=production

# Piper: free, offline text-to-speech for the bot's voice, with a Jordanian Arabic and an English voice.
# Optional: build with --build-arg INSTALL_PIPER=true to use TTS_PROVIDER=piper.
ARG INSTALL_PIPER=false
ARG PIPER_VOICES="ar_JO-kareem-medium en_US-lessac-medium"
RUN if [ "$INSTALL_PIPER" = "true" ]; then \
      apt-get update && apt-get install -y --no-install-recommends python3 python3-venv ca-certificates && rm -rf /var/lib/apt/lists/* && \
      python3 -m venv /opt/piper && /opt/piper/bin/pip install --no-cache-dir piper-tts==1.9.1 && \
      mkdir -p /opt/piper-voices && /opt/piper/bin/python -m piper.download_voices --data-dir /opt/piper-voices $PIPER_VOICES && \
      ls /opt/piper-voices; \
    fi
ENV PIPER_COMMAND="/opt/piper/bin/python -m piper" \
    PIPER_VOICE_AR=/opt/piper-voices/ar_JO-kareem-medium.onnx \
    PIPER_VOICE_EN=/opt/piper-voices/en_US-lessac-medium.onnx

COPY package.json package-lock.json ./
RUN npm ci --omit=dev && npm cache clean --force
COPY --chown=node:node src ./src
COPY --chown=node:node scripts ./scripts
RUN mkdir -p /app/data && chown -R node:node /app/data
USER node
EXPOSE 3000
HEALTHCHECK --interval=30s --timeout=5s CMD node -e "fetch('http://127.0.0.1:'+(process.env.PORT||3000)+'/health').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"
CMD ["node", "src/index.js"]
