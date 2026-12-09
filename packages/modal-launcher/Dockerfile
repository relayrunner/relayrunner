# The Modal launcher container (src/server.ts). The API's ModalLauncher Durable Object starts it to
# start, check and stop runner sandboxes in a workspace's own Modal account, with the token the
# workspace connected. It needs internet access to reach Modal.
#
# Modal's JS SDK is pinned here, so the image only rebuilds when the version changes
# (apps/api/scripts/deploy.ts tags images by their contents).
FROM node:24-bookworm-slim

ARG MODAL_VERSION=0.12.0
WORKDIR /app
RUN set -eu; \
  echo '{"type":"module","private":true}' > package.json; \
  npm install --no-fund --no-audit --omit=dev "modal@${MODAL_VERSION}"; \
  npm cache clean --force
COPY src/ ./src/
COPY images/ ./images/
USER node
EXPOSE 8080
CMD ["node", "src/server.ts"]
