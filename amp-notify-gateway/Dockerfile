FROM node:24-alpine AS build

WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci
COPY tsconfig.json ./
COPY src ./src
RUN npm run build

FROM node:24-alpine

RUN addgroup -S gateway && adduser -S gateway -G gateway
WORKDIR /app
COPY package.json ./
COPY --from=build /app/dist ./dist
USER gateway

# No runtime dependencies and no listening port: the gateway only makes outbound connections
CMD ["node", "--max-old-space-size=128", "dist/server.js"]
