FROM node:24-bookworm AS dependencies

WORKDIR /app

# Copy package files
COPY package*.json ./

# Install dependencies
RUN git config --global url."https://github.com/".insteadOf "ssh://git@github.com/" \
    && npm ci --omit=dev --no-audit --no-fund

FROM node:24-bookworm-slim
WORKDIR /app
ENV NODE_ENV=production
COPY --from=dependencies /app/node_modules ./node_modules

# Copy application code
COPY . .

# Create config directories
RUN mkdir -p config config/baileys_auth

# Declare volume for persistent data
VOLUME ["/app/config"]

# Expose port
EXPOSE 3000

HEALTHCHECK --interval=30s --timeout=5s --start-period=15s --retries=3 \
    CMD node -e "fetch('http://127.0.0.1:'+(process.env.PORT||3000)+'/health').then(r=>{if(!r.ok)process.exit(1)}).catch(()=>process.exit(1))"

# Start application
CMD ["node", "server.js"]
