FROM node:22-slim
WORKDIR /app
ENV NODE_ENV=production
COPY package*.json ./
RUN npm ci --omit=dev
COPY . .
ENV PORT=8080 DB_PATH=/tmp/twiggy.db
EXPOSE 8080
CMD ["npm", "start"]
