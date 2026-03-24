FROM node:20-alpine

WORKDIR /app

# Install deps first for layer caching
COPY package*.json ./
RUN npm ci --omit=dev

COPY server.js .

# Non-root user for security
RUN addgroup -S ryobi && adduser -S ryobi -G ryobi
USER ryobi

EXPOSE 80 443

HEALTHCHECK --interval=30s --timeout=5s --start-period=10s --retries=3 \
  CMD wget -qO- http://localhost:80/health || exit 1

CMD ["node", "server.js"]
