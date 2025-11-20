# 1. Use a lightweight Node.js version
FROM node:18-slim

# 2. CRITICAL: Install FFmpeg and basic fonts for the server
RUN apt-get update && \
    apt-get install -y ffmpeg fonts-liberation && \
    rm -rf /var/lib/apt/lists/*

# 3. Set working directory
WORKDIR /app

# 4. Copy package files and install dependencies
COPY package*.json ./
# Install production dependencies only (faster)
RUN npm ci --only=production

# 5. Copy the rest of your app code
COPY . .

# 6. Create temp directories so the app doesn't crash on permission errors
RUN mkdir -p videos processed

# 7. Expose the port (Render expects 3000)
EXPOSE 3000

# 8. Start the app
CMD ["node", "server.js"]
