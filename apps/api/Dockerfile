# Build de produção do backend Kyneti (NestJS). Usado só para deploy no VPS
# (Render usa o próprio buildpack Node, não este arquivo). Multi-stage para
# manter a imagem final sem devDependencies nem fontes TypeScript.

FROM node:20-alpine AS build
WORKDIR /app
# Alpine não traz libssl por padrão; o engine do Prisma precisa dela (sem isso
# ele cai num fallback de versão e pode falhar silenciosamente em runtime).
RUN apk add --no-cache openssl

COPY package.json package-lock.json ./
RUN npm ci

COPY prisma ./prisma
RUN npx prisma generate

COPY tsconfig.json tsconfig.build.json nest-cli.json ./
COPY src ./src
RUN npm run build

FROM node:20-alpine AS runtime
WORKDIR /app
ENV NODE_ENV=production
RUN apk add --no-cache openssl

COPY package.json package-lock.json ./
RUN npm ci --omit=dev && npm cache clean --force

COPY --from=build /app/dist ./dist
COPY --from=build /app/node_modules/.prisma ./node_modules/.prisma
COPY prisma ./prisma

EXPOSE 3000
CMD ["node", "dist/src/main.js"]
