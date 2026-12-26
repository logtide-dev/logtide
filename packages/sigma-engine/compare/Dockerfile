# Compares this engine with sigma-cli and RSigma on all the SigmaHQ rules.
# From packages/sigma-engine, after "pnpm build":
#   docker build -f compare/Dockerfile -t sigma-compare .
#   docker run --rm --network none sigma-compare
#   docker run --rm --network none --cpuset-cpus 0 sigma-compare speed
FROM node:24-bookworm-slim AS files
ADD --checksum=sha256:5725c91b5813587ad6a4b0b8e0233fa44348b1595f818d8b7fd39d6033385085 \
  https://github.com/SigmaHQ/sigma/releases/download/r2026-07-01/sigma_all_rules.zip /rules.zip
ADD --checksum=sha256:f5bcca611c60134e1e51691674a94207468711eef5e3e0663699086b31c054ad \
  https://github.com/timescale/rsigma/releases/download/v0.31.0/rsigma-x86_64-unknown-linux-gnu.tar.gz /rsigma.tar.gz
RUN apt-get update -qq && apt-get install -qq -y unzip >/dev/null \
  && unzip -q /rules.zip -d /rules && mkdir /rsigma && tar xzf /rsigma.tar.gz -C /rsigma \
  && find /rsigma -type f -name rsigma -exec install -m 755 {} /usr/local/bin/rsigma \;

FROM python:3.13-slim-trixie
RUN pip install -q --no-cache-dir --root-user-action ignore sigma-cli==4.2.0 pysigma==2.5.0
COPY --from=files /usr/local/bin/node /usr/local/bin/rsigma /usr/local/bin/
COPY --from=files /rules /rules
COPY --from=files /usr/local/lib/node_modules/npm /opt/npm
WORKDIR /engine
COPY package.json ./
COPY dist ./dist
COPY compare ./compare
RUN node /opt/npm/bin/npm-cli.js install --omit=dev --no-audit --no-fund --silent \
  && node compare/events.mjs /rules /events.ndjson
ENTRYPOINT ["node", "compare/compare.mjs"]
