FROM node:22-slim
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --omit=dev
COPY server.js preview.js votacao.js ./
COPY votacao ./votacao
COPY public ./public
COPY assets ./assets
RUN mkdir /data
ENV NODE_ENV=production DATA_DIR=/data PORT=8080
EXPOSE 8080
CMD ["node", "server.js"]
