FROM node:24-alpine

WORKDIR /app
# 唯一依赖 sharp（缩略图），alpine 上自动装 linuxmusl 预编译版
ARG NPM_REGISTRY=https://registry.npmjs.org
COPY package.json package-lock.json ./
RUN npm ci --omit=dev --registry="$NPM_REGISTRY"
COPY src ./src
COPY public ./public
COPY scripts ./scripts

ENV NODE_ENV=production
ENV HOST=0.0.0.0
ENV PORT=3000
EXPOSE 3000

CMD ["node", "--no-warnings", "src/server.js"]
