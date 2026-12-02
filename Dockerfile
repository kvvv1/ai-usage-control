FROM node:22-bookworm-slim
WORKDIR /app
COPY package*.json ./
RUN npm install --omit=dev
COPY public ./public
COPY src ./src
RUN mkdir -p /app/data && chown -R node:node /app
USER node
ENV HOST=0.0.0.0 PORT=3030 DATABASE_PATH=/app/data/usage.db
EXPOSE 3030
CMD ["node","src/server.js"]
