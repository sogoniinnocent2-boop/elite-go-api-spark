# Elite Go API — container image for staging/production Cloud Run
FROM node:20-bookworm-slim AS build
WORKDIR /app
COPY package.json package-lock.json* ./
RUN npm ci
COPY tsconfig.json ./
COPY src ./src
RUN npm run build

FROM node:20-bookworm-slim
WORKDIR /app
ENV NODE_ENV=production
COPY package.json package-lock.json* ./
RUN npm ci --omit=dev
COPY --from=build /app/dist ./dist
EXPOSE 8080
ENV PORT=8080
# Fail-closed env validation runs inside server.js (ELITE_ENV / CORS / project gates)
CMD ["node", "dist/server.js"]
