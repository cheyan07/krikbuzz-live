FROM node:22-bookworm-slim AS build
WORKDIR /app
COPY package*.json ./
RUN npm ci
COPY apps ./apps
COPY packages ./packages
COPY tsconfig*.json ./
RUN npm run build

FROM build AS dependencies
RUN npm prune --omit=dev

FROM node:22-bookworm-slim AS server
WORKDIR /app
COPY --from=dependencies /app/node_modules ./node_modules
COPY --from=build /app/package.json ./
COPY --from=build /app/dist/apps ./dist/apps
COPY --from=build /app/dist/packages ./dist/packages
USER node
CMD ["node","dist/apps/api/main.js"]

FROM nginx:stable-alpine AS edge
COPY infrastructure/nginx/default.conf /etc/nginx/conf.d/default.conf
COPY --from=build /app/dist/web /usr/share/nginx/html
