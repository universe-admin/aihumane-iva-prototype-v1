FROM node:22-alpine

WORKDIR /app

# Install only production dependencies.
COPY package.json package-lock.json* ./
RUN npm install --omit=dev

# App code: backend + static frontend.
COPY server.js enterprise.js db.js ./
COPY index.html app.js style.css ./
COPY login.html supervisor.html engineer.html flow.html enterprise.css ./

ENV PORT=3000
EXPOSE 3000

CMD ["node", "server.js"]
