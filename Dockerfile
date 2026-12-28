FROM node:22-alpine
WORKDIR /app
# On the Pi the sources are mode 640 (no "other" read), so hand them to the node user.
COPY --chown=node:node package.json ./
COPY --chown=node:node server ./server
COPY --chown=node:node public ./public
ENV NODE_ENV=production DATA_DIR=/data PORT=3014 HOST=0.0.0.0
# A new volume takes this folder's owner, so node can write the database.
RUN mkdir /data && chown node:node /data
VOLUME /data
EXPOSE 3014
USER node
HEALTHCHECK --interval=60s --timeout=5s CMD wget -qO- http://127.0.0.1:3014/api/health || exit 1
CMD ["node", "--disable-warning=ExperimentalWarning", "server/index.mjs"]
