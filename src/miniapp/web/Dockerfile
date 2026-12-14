# Deploy unit for the Mini App: static frontend + /api proxy to the bot.
# Set API_UPSTREAM (e.g. http://172.17.0.1:8788) in the container environment.
FROM nginx:1.27-alpine
COPY nginx.conf.template /etc/nginx/templates/default.conf.template
COPY --chmod=0644 *.html *.css *.js /usr/share/nginx/html/
# Optional language overlays (locales/) are staged only when present in the build context.
COPY --chmod=0644 . /tmp/web/
RUN if [ -d /tmp/web/locales ]; then cp -r /tmp/web/locales /usr/share/nginx/html/locales; fi; rm -rf /tmp/web
COPY build-assets.sh /tmp/build-assets.sh
RUN cd /usr/share/nginx/html && sh /tmp/build-assets.sh
ENV API_UPSTREAM=http://host.docker.internal:8788
EXPOSE 80
