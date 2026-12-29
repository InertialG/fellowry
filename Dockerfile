FROM node:24-slim AS build
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci
COPY . .
RUN npm run build

# 服务端只用 Node 自带模块，前端依赖已打包进 dist，因此运行镜像不含 node_modules。
FROM node:24-slim
LABEL org.opencontainers.image.source=https://github.com/InertialG/fellowry
WORKDIR /app
COPY package.json ./
COPY core ./core
COPY server ./server
COPY --from=build /app/dist ./dist
RUN mkdir /data && chown 10001:10001 /data
ENV NODE_ENV=production FELLOWRY_HOST=0.0.0.0 PORT=4310 FELLOWRY_DB=/data/fellowry.db
USER 10001:10001
VOLUME /data
EXPOSE 4310
CMD ["node", "server/main.ts"]
