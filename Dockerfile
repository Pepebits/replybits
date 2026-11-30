# Builds for linux/amd64 and linux/arm64 as it is: no native modules, no build step.
FROM node:26-alpine
LABEL org.opencontainers.image.title="ReplyBits" \
      org.opencontainers.image.description="Instagram comment with a keyword -> one private message with a link, through the official API" \
      org.opencontainers.image.source="https://github.com/Pepebits/replybits" \
      org.opencontainers.image.licenses="MIT"
ENV NODE_ENV=production PORT=8787 DATA_DIR=/data RULES_FILE=/config/rules.json \
    NODE_OPTIONS=--disable-warning=ExperimentalWarning
WORKDIR /app
COPY package.json LICENSE ./
COPY src ./src
COPY scripts ./scripts
# The only place the service writes to is /data. Everything else can be read-only.
RUN mkdir -p /data /config && chown node:node /data
USER node
VOLUME ["/data"]
EXPOSE 8787
HEALTHCHECK --interval=30s --timeout=5s --start-period=10s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:'+(process.env.PORT||8787)+'/healthz').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"
CMD ["node", "src/index.js"]
