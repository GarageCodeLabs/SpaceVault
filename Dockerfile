FROM node:24-alpine

RUN apk add --no-cache ffmpeg bash curl git
RUN npm install -g twspace-crawler@1.21.0

WORKDIR /app
COPY app/package.json ./
RUN npm install --omit=dev
COPY app/ ./

EXPOSE 3847
CMD ["node", "server.js"]
