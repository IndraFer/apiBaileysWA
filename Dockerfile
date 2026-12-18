FROM oven/bun:alpine
WORKDIR /app

COPY package.json ./
RUN apk upgrade --no-cache && bun install --production

COPY tsconfig.json ./
COPY src ./src
RUN mkdir -p sessions media logs data && chown bun:bun sessions media logs data

ENV NODE_ENV=production
USER bun
EXPOSE 3000

HEALTHCHECK --interval=30s --timeout=5s --start-period=10s --retries=3 \
  CMD bun -e 'const res = await fetch(`http://127.0.0.1:${Bun.env.PORT || 3000}/status`); process.exit(res.ok ? 0 : 1)'

CMD ["bun", "src/index.ts"]
