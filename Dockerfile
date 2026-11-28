FROM mcr.microsoft.com/playwright:v1.49.0-noble

RUN apt-get update \
    && apt-get install -y --no-install-recommends ffmpeg \
    && rm -rf /var/lib/apt/lists/*

WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --omit=dev

COPY server.mjs resolve.mjs ./
COPY public/ ./public/

ENV BUNDLED_CHROMIUM=1
EXPOSE 4173
CMD ["node", "server.mjs"]
