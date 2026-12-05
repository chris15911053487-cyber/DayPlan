# 零依赖，不需要 npm install；和 DayMate 用同一个基础镜像
ARG NODE_IMAGE=node:22-bookworm-slim
FROM ${NODE_IMAGE}

WORKDIR /app
ENV NODE_ENV=production PORT=3000 DATA_DIR=/app/data
COPY server.mjs config.mjs ai.mjs auth.mjs ./
COPY public ./public
# 日程数据目录，compose 里挂成卷；先建好并交给 node 用户，卷第一次创建时会继承这个属主
RUN mkdir -p /app/data && chown node:node /app/data

USER node
EXPOSE 3000
HEALTHCHECK --interval=30s --timeout=3s --start-period=5s \
  CMD node -e "fetch('http://127.0.0.1:'+process.env.PORT+'/api/status').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"
CMD ["node", "server.mjs"]
