# Build from the repository root: docker build -f packages/github-app/Dockerfile -t umbraco-pr-preview .
FROM node:22-bookworm-slim AS build
WORKDIR /src
COPY . .
RUN npm ci && npm run build:renderers && npm run build -w packages/github-app

FROM node:22-bookworm-slim
WORKDIR /app
ENV NODE_ENV=production PORT=3000
# The server bundle has no runtime dependencies; dist/web holds the preview page and both renderers.
COPY --from=build /src/packages/github-app/dist ./dist
USER node
EXPOSE 3000
CMD ["node", "--enable-source-maps", "dist/server/main.js"]
