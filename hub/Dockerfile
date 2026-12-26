FROM node:22-bookworm-slim
WORKDIR /app
ENV NODE_ENV=production
COPY lib ./lib
COPY vendor ./vendor
COPY hub ./hub
RUN node hub/precompress.mjs
USER node
EXPOSE 18790
HEALTHCHECK --interval=30s --timeout=5s --start-period=10s --retries=3 \
  CMD ["node", "-e", "fetch('http://127.0.0.1:18790/healthz').then(r => process.exit(r.ok ? 0 : 1)).catch(() => process.exit(1))"]
CMD ["node", "hub/server.mjs"]
