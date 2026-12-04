FROM node:24-alpine
WORKDIR /collector
COPY package*.json ./
RUN npm ci --omit=dev --omit=optional --ignore-scripts \
    && node -e "new (require('node:sqlite').DatabaseSync)(':memory:').close()"
COPY service.js ./
COPY lib ./lib
COPY adapters ./adapters
COPY schemas ./schemas
COPY LICENSE ./
ENV CATALOG_DATA_DIR=/data COLLECTOR_PORT=3100 COLLECTOR_HOST=0.0.0.0
CMD ["node", "service.js"]
