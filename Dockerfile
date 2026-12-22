# DeadFresh for CI. The base image matches node_modules/playwright (1.66.0) and ships its browsers.
#   docker build -t deadfresh .
#   docker run --rm --init --ipc=host --user "$(id -u):$(id -g)" -e HOME=/tmp -v "$PWD:/work" deadfresh ci
# The app under test runs inside this container too, so it needs Node (included) or whatever else it runs on.
FROM mcr.microsoft.com/playwright:v1.66.0-noble

RUN apt-get update \
 && apt-get install -y --no-install-recommends ffmpeg \
 && rm -rf /var/lib/apt/lists/*

WORKDIR /opt/deadfresh
COPY package.json package-lock.json ./
RUN npm ci --omit=dev --no-audit --no-fund
COPY bin ./bin
COPY src ./src
RUN chmod +x bin/deadfresh.mjs && ln -s /opt/deadfresh/bin/deadfresh.mjs /usr/local/bin/deadfresh

ENV NO_COLOR=1
WORKDIR /work
ENTRYPOINT ["deadfresh"]
CMD ["ci"]
