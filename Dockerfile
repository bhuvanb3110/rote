# One image for the fleet's worker, API and mock bank (docs/history/plans/step-06.md section 5, D28).
#
# Pinned to the repo's Playwright version: the browsers baked into the base image match the npm
# package only when the versions are equal. The worker re-checks this at startup against
# PLAYWRIGHT_VERSION and refuses to run on a mismatch.
#
#   docker compose build            # or: docker build -t rote .
#
# Pinned by digest too (D82): the multi-arch index of v1.65.1-noble (pushed 2026-11-13). A tag can be
# re-pushed, a digest cannot. A Playwright bump changes both ARGs; `npm run check:playwright-pin` checks
# the form offline, and `-- --online` asks the registry whether the tag still points at this digest.
ARG PLAYWRIGHT_VERSION=1.65.1
ARG PLAYWRIGHT_DIGEST=sha256:1507cbfc550a63a6b7396791ca4f00df17beb56342d2447b3f106c306f525579

FROM mcr.microsoft.com/playwright:v${PLAYWRIGHT_VERSION}-noble@${PLAYWRIGHT_DIGEST} AS build
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci
COPY tsconfig.json ./
COPY src ./src
COPY mock-app ./mock-app
COPY scripts ./scripts
COPY examples ./examples
RUN npm run build

FROM mcr.microsoft.com/playwright:v${PLAYWRIGHT_VERSION}-noble@${PLAYWRIGHT_DIGEST}
ARG PLAYWRIGHT_VERSION
WORKDIR /app
ENV NODE_ENV=production \
    PLAYWRIGHT_VERSION=${PLAYWRIGHT_VERSION}
COPY package.json package-lock.json ./
# Runtime gets production dependencies only (tsx, vitest, typescript stay in the build stage).
RUN npm ci --omit=dev && npm cache clean --force
COPY --from=build /app/dist ./dist
# Resolved relative to the working directory by the code (artifacts/, overrides/, status/, db/migrations/).
COPY artifacts ./artifacts
COPY overrides ./overrides
COPY status ./status
COPY db ./db
# Worker evidence volume; created here so a fresh named volume inherits pwuser's ownership.
RUN mkdir -p /evidence && chown pwuser:pwuser /evidence
USER pwuser
CMD ["node", "dist/src/worker/main.js"]
