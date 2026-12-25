# Real Chromium and Firefox ESR with the freshly built extension.
# Built and started by run.js; the build context is the repo root.
FROM node:24-trixie-slim AS build
WORKDIR /repo
COPY package.json ./
COPY scripts/build.js scripts/
COPY src src
COPY ui ui
COPY icons icons
RUN npm run build

FROM node:24-trixie-slim
RUN apt-get update \
  && apt-get install -y --no-install-recommends \
    ca-certificates chromium chromium-sandbox firefox-esr fonts-noto-core \
    openbox scrot xdotool xvfb zip \
  && rm -rf /var/lib/apt/lists/*
WORKDIR /work
COPY test/browser/package.json ./
RUN npm install --omit=dev --no-audit --no-fund
COPY --from=build /repo/src src
COPY --from=build /repo/dist/chrome extension/chrome
COPY --from=build /repo/dist/firefox extension/firefox
# Firefox installs a packed add-on, as a user would. Its id is the file name it expects.
RUN cd extension/firefox && zip -qr ../firefox.xpi .
ENV HOME=/tmp/home
USER node
# run.js mounts lib/ and scenarios/ read-only under /work/test/browser.
CMD ["node", "/work/test/browser/lib/entry.js"]
