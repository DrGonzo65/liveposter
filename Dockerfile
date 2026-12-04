# Use Node.js LTS version
FROM node:24-alpine

# Set working directory
WORKDIR /app

# Copy package files
COPY package*.json ./

# Install dependencies
RUN npm ci --omit=dev --omit=optional --ignore-scripts \
    && node -e "new (require('node:sqlite').DatabaseSync)(':memory:').close()"

# Copy application files
COPY server.js app.js ./
COPY lib ./lib
COPY public ./public
COPY collector ./collector

# Create cache directory
RUN mkdir -p .cache

# Expose port
EXPOSE 3000

# Set environment variables defaults
ENV NODE_ENV=production \
    PORT=3000

# Start the application
CMD ["node", "server.js"]
