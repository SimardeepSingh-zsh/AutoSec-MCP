FROM node:24-alpine

ENV NODE_ENV=production
WORKDIR /app

COPY package.json package-lock.json ./
RUN npm ci --omit=dev --no-audit --no-fund && npm cache clean --force

COPY index.js ./

# Listen on all interfaces inside the container; docker-compose publishes the
# port on 127.0.0.1 only.
ENV HOST=0.0.0.0 \
    PORT=8090
EXPOSE 8090

# The official image ships an unprivileged "node" user.
USER node

HEALTHCHECK --interval=30s --timeout=5s --retries=3 \
  CMD wget -qO- http://127.0.0.1:8090/health || exit 1

CMD ["node", "index.js"]
