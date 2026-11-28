FROM node:26-alpine

# Only what the watcher needs to run. No npm install: there are no runtime dependencies.
WORKDIR /app
COPY package.json watcher.js ./

# tasks.json is not baked in. docker-compose.yml bind-mounts it read-only under /data.
WORKDIR /data

USER node

# Exec form, no npm or shell wrapper, so SIGTERM/SIGINT reach the Node.js process.
CMD ["node", "/app/watcher.js"]
