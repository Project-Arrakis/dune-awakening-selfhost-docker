# Both node stages and the Go builder are pinned by digest (S15): a moved tag cannot change what is built. The node tag names the patch release (24.24.0, past the Brotli fix in 24.22.1), so the level can be read from the file. Dependabot's
# docker ecosystem proposes the digest updates; to update by hand, resolve the tag's multi-platform digest
# (`docker buildx imagetools inspect <tag>`), change tag and digest together and run the image scan.
FROM node:24.24.0-trixie-slim@sha256:dba4ec110a0d6a2f5c030319586a231e634325e344b80577e25f9cbf303aa6f7 AS web-build
WORKDIR /app/web
COPY console/web/package.json ./
COPY console/web/package-lock.json ./
RUN npm ci
COPY runtime/data/augment-compatibility.json /runtime/data/augment-compatibility.json
COPY runtime/data/admin-skill-modules.json /runtime/data/admin-skill-modules.json
COPY runtime/data/admin-items.json /runtime/data/admin-items.json
COPY console/web ./
RUN npm run build \
    && node -e 'const fs=require("fs"),path=require("path"),zlib=require("zlib");const dir="/app/web/dist/assets";if(fs.existsSync(dir)){for(const f of fs.readdirSync(dir)){if(/\.(js|css|svg|json)$/i.test(f)){const p=path.join(dir,f),b=fs.readFileSync(p);if(b.length>=1024){fs.writeFileSync(p+".br",zlib.brotliCompressSync(b,{params:{[zlib.constants.BROTLI_PARAM_QUALITY]:11}}));fs.writeFileSync(p+".gz",zlib.gzipSync(b,{level:9}));}}}}'

# Docker Compose plugin, built from its release tag with golang.org/x/net raised to the fixed version
# (#1574). The published v5.8.1 binary embeds golang.org/x/net v0.60.0 (CVE-2026-78661, fixed in 0.62.0)
# and no Compose release carries the fix. The tag is checked against its commit id, so a moved tag or a
# changed source stops the build (the downloaded-binary hashes this replaces guarded the same thing).
# klauspost/compress is already at v1.20.5 in this tag (fixed in 1.20.2). To update: change the tag and
# the commit id together, read what `go get` changes (`git diff go.mod`), and run the image scan.
FROM --platform=$BUILDPLATFORM golang:1.27.5-alpine3.25@sha256:5f45016684b61f62471a0fb44e9f5db16a4583df2cd2897c8e601123415c124d AS compose-build
ARG TARGETARCH
ARG COMPOSE_VERSION=v5.8.1
ARG COMPOSE_COMMIT=60046ef6022f64924562cb01806aaee0353ea5a1
ARG X_NET_VERSION=v0.64.0
RUN apk add --no-cache git \
    && git clone --quiet --depth 1 --branch "${COMPOSE_VERSION}" https://github.com/docker/compose /src
WORKDIR /src
RUN test "$(git rev-parse HEAD)" = "${COMPOSE_COMMIT}" \
    && GOFLAGS=-mod=mod go get "golang.org/x/net@${X_NET_VERSION}" \
    && CGO_ENABLED=0 GOOS=linux GOARCH="${TARGETARCH}" GOFLAGS=-mod=mod go build -trimpath \
        -ldflags "-w -X github.com/docker/compose/v5/internal.Version=${COMPOSE_VERSION}" \
        -o /out/docker-compose ./cmd

FROM node:24.24.0-trixie-slim@sha256:dba4ec110a0d6a2f5c030319586a231e634325e344b80577e25f9cbf303aa6f7
LABEL io.github.red-blink.dune-selfhost.component="console"
WORKDIR /app
ENV NODE_ENV=production

# Runtime tools required by RedBlink dune scripts when the web admin runs in a container.
# We install small OS tools through apt, then install Docker CLI + Compose plugin
# as standalone binaries to avoid pulling the heavy docker.io Debian package.
# The Docker CLI is checked against a pinned sha256 per architecture, and fetched https-only (review #1197).
# Docker publishes no checksums for its static CLI, so those two were computed from download.docker.com
# over TLS when the version was bumped: they stop a later change at the source, not a compromise at the
# time of the bump. Update the hashes with the version. Compose is built in the compose-build stage above.
# The psql client is what decides how the console's publisher loops reach the
# database. runtime/scripts/lib/postgres.sh and runtime/scripts/dune_psql.py
# prefer a TCP connection to the port start-postgres.sh publishes on loopback
# and fall back to `docker exec dune-postgres psql` when no client is installed
# -- and this image had none, so every query from here took the fallback.
# publish-deepdesert-overrides.sh alone re-queries every ten seconds and fans
# out over every partition, and each exec spawns a conmon pair that lingers for
# the engine's exit delay. The container runs with network_mode: host (see
# docker-compose.web.yml), so 127.0.0.1 here really is the host's loopback and
# really does reach the published port.
# gnupg (gpg) is required by `dune db backup-system`'s authenticated
# (AEAD/OCB) archive encryption when the backup is triggered from the
# Web Console rather than a host shell. The VERSION is what matters, not
# just the package: --aead-algo landed in GnuPG 2.3, and bookworm caps at
# 2.2.40, which rejects the flag outright -- so this image could install
# gnupg and still fail every system backup, after dumping the whole
# database. bookworm-backports carries the same 2.2.40, so the base is
# trixie (Debian 13), whose gnupg 2.4.7 supports it. db.sh preflights the
# capability and refuses to downgrade to an unauthenticated cipher, so an
# older base fails loudly rather than silently weakening the archive.
#
# python3 must be installed EXPLICITLY, not inherited. It used to arrive for
# free: the previous base was node:20-bookworm, whose full Debian image ships
# python3-minimal. Commit c248780e (2026-08-20, issue #54's Trivy-driven base
# bump) swapped that for node:24-trixie-slim, which does not -- silently
# removing an interpreter this image genuinely needs, with no build-time or CI
# failure to show for it (issue #489).
#
# It is needed because the console does NOT shell out to the host: runner.js
# spawns `dune` locally (plain spawn, cwd=/repo), so runtime-env.sh's python3
# calls and runner.js's own `usersettings` python3 spawn all execute in THIS
# image. Without it `dune status` exits 127 with empty stdout and the Home
# panel shows only "Server status is unavailable".
#
# Everything under runtime/scripts/*.py is pure stdlib, so the bare interpreter
# is enough -- no python3-yaml, no pip packages.
#
# libpcre2-8-0 is targeted for an explicit --only-upgrade (2026-09-15,
# issue #934's trivy-image-scan run, CVE-2026-86145/CVE-2026-89161): it's a
# base-image package we never install ourselves, so `apt-get update` alone
# refreshes the index but does not pull the newer, already-fixed
# 10.46-1~deb13u2 that a fresh index makes available -- a real version bump
# per .trivyignore's own policy, not a suppression, so it's applied here
# rather than added to that file. zlib1g is targeted the same way (2026-11-11,
# trivy-image-scan on #1312: a fixed trixie-security version exists, CVE-2026-85091).
# libzstd1 is targeted the same way (2026-11-27, trivy-image-scan: trixie-security
# has 1.5.7+dfsg-1+deb13u1, DSA-6657-1, CVE-2026-124851; the base image still
# carries 1.5.7+dfsg-1).
# libssl3t64, openssl and openssl-provider-legacy are targeted the same way (2026-12-05, renewal of
# the .trivyignore entries for CVE-2026-107494 and CVE-2026-124709: the Debian tracker lists
# openssl 3.5.10-1~deb13u1 in trixie-security as fixed, DSA-6682-1; the base image carries 3.5.9-1~deb13u1).
# libc6 and libc-bin are targeted the same way (2026-12-09, trivy-image-scan: CVE-2026-136270, HIGH,
# OUTPUT_CHARSET not sanitized; fixed in trixie as 2.41-12+deb13u6, the base image carries 2.41-12+deb13u5).
# login.defs and passwd (both from the shadow source package) are targeted the same way (2026-12-16, trivy-image-scan:
# a HIGH finding in login.defs; trixie-security carries the fixed 1:4.17.5-0+deb13u1, the base image 1:4.17.4-2).
# Deliberately NOT a blanket `apt-get
# upgrade` (hadolint DL3005, and see .hadolint.yaml's own note on why
# OS-package freshness is handled via targeted fixes/base-image bumps, not
# a full-system upgrade every build).
RUN apt-get update \
    && apt-get install -y --no-install-recommends --only-upgrade \
        libpcre2-8-0 \
        zlib1g \
        libzstd1 \
        libssl3t64 \
        openssl \
        openssl-provider-legacy \
        libc6 \
        libc-bin \
        login.defs \
        passwd \
    && apt-get install -y --no-install-recommends \
        iproute2 \
        ca-certificates \
        curl \
        bash \
        unzip \
        procps \
        netcat-openbsd \
        gnupg \
        python3 \
        postgresql-client \
    && rm -rf /var/lib/apt/lists/* \
    && arch="$(dpkg --print-architecture)" \
    && case "$arch" in \
        amd64) docker_arch="x86_64"; \
               docker_sha="6813af07af22b513006ef8c5a06ce9de8e19342274fdd300999ebd11ef5501d9" ;; \
        arm64) docker_arch="aarch64"; \
               docker_sha="99b00c61e432feedd1c723fb95c9d8b639e7d46948d527346764f467611d205f" ;; \
        *) echo "Unsupported architecture for Docker CLI: $arch" >&2; exit 1 ;; \
       esac \
    && curl -fsSL --proto '=https' --proto-redir '=https' "https://download.docker.com/linux/static/stable/${docker_arch}/docker-29.10.2.tgz" -o /tmp/docker.tgz \
    && printf '%s  %s\n' "${docker_sha}" /tmp/docker.tgz >/tmp/docker.sha256 \
    && sha256sum -c /tmp/docker.sha256 \
    && tar -xzf /tmp/docker.tgz -C /tmp \
    && mv /tmp/docker/docker /usr/local/bin/docker \
    && chmod +x /usr/local/bin/docker \
    && rm -rf /tmp/docker /tmp/docker.tgz /tmp/docker.sha256 \
    && docker --version

COPY --from=compose-build --chmod=0755 /out/docker-compose /usr/local/lib/docker/cli-plugins/docker-compose
RUN docker compose version

COPY console/api/package.json ./
COPY console/api/package-lock.json ./
RUN npm ci --omit=dev
COPY console/api/src ./src
COPY console/api/data/i18n-translations-db.json ./data/i18n-translations-db.json
COPY console/api/data/i18n-reviewed ./data/i18n-reviewed
COPY --from=web-build /app/web/dist /app/web-dist
COPY console/api/entrypoint.sh /usr/local/bin/entrypoint.sh
# Builds can inherit private file modes from the checkout. The Console can run
# as any host UID/GID, so make the packaged application accessible to that user.
RUN chmod 0755 /usr/local/bin/entrypoint.sh \
    && find /app -type d ! -perm -0555 -exec chmod a+rx {} + \
    && find /app -type f ! -perm -0444 -exec chmod a+r {} + \
    && find /app -type f -perm /111 ! -perm -0111 -exec chmod a+x {} + \
    && useradd -m -s /bin/bash dune \
    && mkdir -p /repo /app \
    && chmod 755 /app /repo
# The runtime image only ever runs `node /app/src/server.js`; npm/npx are build-time
# tools. Their bundled packages (brace-expansion, undici, ...) are scanned by
# trivy-image-scan and re-flag every time the Node base image lags an advisory.
RUN rm -rf /usr/local/lib/node_modules/npm /usr/local/bin/npm /usr/local/bin/npx
ENV HOME=/tmp/dune-console-home
ENV DOCKER_CONFIG=/tmp/dune-console-home/.docker
USER dune
WORKDIR /repo
ENTRYPOINT ["/usr/local/bin/entrypoint.sh"]
CMD ["node", "/app/src/server.js"]
