FROM node:24-alpine

RUN apk add --no-cache ffmpeg bash curl git
RUN npm install -g twspace-crawler@1.21.0

WORKDIR /app
COPY app/package.json ./
RUN npm install --omit=dev
COPY app/ ./

EXPOSE 3847
HEALTHCHECK --interval=30s --timeout=5s --start-period=15s --retries=3 \
  CMD curl -fsS http://127.0.0.1:3847/api/health || exit 1
CMD ["node", "server.js"]
