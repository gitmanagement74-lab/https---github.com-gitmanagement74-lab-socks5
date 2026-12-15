FROM node:22-bookworm-slim AS build

WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci

COPY . .
RUN npm run build

FROM node:22-bookworm-slim

WORKDIR /app
ENV NODE_ENV=production

COPY package.json package-lock.json ./
RUN npm ci --omit=dev
RUN mkdir -p /data && chown node:node /data

COPY --from=build /app/build ./build
COPY --from=build /app/dist ./dist
COPY --from=build /app/server/migrations ./build/server/migrations

USER node
EXPOSE 3001
CMD ["node", "build/server/index.js"]
