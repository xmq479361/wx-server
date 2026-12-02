# Node 18 — chat upstream uses global fetch / AbortSignal.timeout
FROM node:18-alpine

RUN apk add --no-cache ca-certificates

WORKDIR /app

COPY package*.json /app/

RUN npm config set registry https://mirrors.cloud.tencent.com/npm/ \
  && npm install --omit=dev

COPY . /app

CMD ["npm", "start"]
