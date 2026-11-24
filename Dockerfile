# Elite Go API — container image for staging/production Cloud Run
FROM node:20-bookworm-slim AS build
WORKDIR /app
COPY package.json package-lock.json* ./
RUN npm ci
COPY tsconfig.json ./
COPY src ./src
RUN npm run build && test -f dist/server.js

FROM node:20-bookworm-slim
WORKDIR /app
ENV NODE_ENV=production
ENV PORT=8080
RUN useradd --system --uid 1001 --create-home eliteapi \
  && mkdir -p /app && chown -R eliteapi:eliteapi /app
COPY package.json package-lock.json* ./
RUN npm ci --omit=dev && npm cache clean --force
COPY --from=build --chown=eliteapi:eliteapi /app/dist ./dist
USER eliteapi
EXPOSE 8080
HEALTHCHECK --interval=30s --timeout=5s --start-period=40s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:'+(process.env.PORT||8080)+'/health').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"
# Fail-closed env validation runs inside server.js (ELITE_ENV / CORS / project gates)
CMD ["node", "dist/server.js"]
