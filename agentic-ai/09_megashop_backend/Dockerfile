FROM node:26.13.1-alpine

ENV NODE_ENV=production
WORKDIR /app

COPY package.json package-lock.json ./
RUN npm ci --omit=dev

COPY *.js ./

USER node
EXPOSE 3000

# Exec form, no npm or shell wrapper, so SIGTERM/SIGINT reach the Node.js process.
# The Worker runs from the same image with another command: see docker-compose.yml.
CMD ["node", "server.js"]
