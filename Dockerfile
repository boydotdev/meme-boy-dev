FROM node:20-alpine AS build
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci
COPY . .
RUN npm run build
FROM nginx:1.27-alpine
COPY nginx.conf /etc/nginx/conf.d/default.conf
# Deliberately not under conf.d/, which nginx globs into the http context itself.
COPY security-headers.conf /etc/nginx/security-headers.conf
COPY --from=build /app/dist /usr/share/nginx/html
RUN printf 'ok\n' > /usr/share/nginx/html/healthz && chmod -R a+rX /usr/share/nginx/html
EXPOSE 80
