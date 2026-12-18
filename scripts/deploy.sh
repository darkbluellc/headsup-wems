#!/usr/bin/env bash
#
# deploy.sh — build the crew board image, push it to GHCR, and trigger a Coolify
# redeploy of the app (which re-pulls the new image).
#
# The redeploy fires automatically once the image is pushed. Pass --no-deploy to
# build and push without deploying.
#
#   image   ghcr.io/<owner>/headsup-wems:prod
#
# The image is also tagged with the git short SHA so you can roll back to an
# exact commit.
#
# Usage:
#   scripts/deploy.sh [--no-build] [--no-deploy] [--no-push]
#
#   --no-build   skip the build; just trigger the Coolify redeploy
#   --no-deploy  build and push, but do not redeploy
#   --no-push    build for this machine only, to check the image builds;
#                nothing is pushed or deployed
#
# Configuration: copy scripts/.deploy.env.example to scripts/.deploy.env and
# fill it in (it is gitignored). All values can also come from the environment.
#
# Prereqs: Docker running, `docker buildx`, logged in to ghcr.io (or set
# GHCR_USER + GHCR_TOKEN), and a Coolify API token with deploy permission.
#
# The app creates and migrates its own tables at start, so there is no separate
# database step. It needs DATABASE_URL, ADMIN_PASSWORD and PUBLIC_URL set on the
# Coolify app (see .env.example).

set -euo pipefail

REPO_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
# shellcheck source=/dev/null
[ -f "$REPO_ROOT/scripts/.deploy.env" ] && source "$REPO_ROOT/scripts/.deploy.env"

# ---- Configuration (override via scripts/.deploy.env or the environment) ----
GHCR_OWNER="${GHCR_OWNER:-darkbluellc}"
PLATFORM="${PLATFORM:-linux/amd64}"           # server arch (you build on arm64 macOS)
COOLIFY_URL="${COOLIFY_URL:-}"                 # e.g. https://coolify.example.com
COOLIFY_TOKEN="${COOLIFY_TOKEN:-}"            # Coolify API token (Bearer)

IMAGE="ghcr.io/${GHCR_OWNER}/headsup-wems"
TAG="${IMAGE_TAG:-prod}"
DOCKERFILE="Dockerfile"

# Coolify application UUID — find it in the app's Coolify URL (…/application/<uuid>).
UUID="${COOLIFY_APP_UUID:-}"

BUILDER="${BUILDX_BUILDER:-headsup-deploy}"

# ---- Args -------------------------------------------------------------------
DO_BUILD=1
DO_DEPLOY=1
DO_PUSH=1
for arg in "$@"; do
  case "$arg" in
    app|prod|production) ;;  # the only target; accepted so the reflex habit still works
    --no-build)  DO_BUILD=0 ;;
    --no-deploy) DO_DEPLOY=0 ;;
    --no-push)   DO_PUSH=0; DO_DEPLOY=0 ;;
    --yes|-y)    ;;  # no-op: deploying is automatic (use --no-deploy to skip)
    -h|--help)   sed -n '3,31p' "${BASH_SOURCE[0]}" | sed 's/^# \{0,1\}//'; exit 0 ;;
    *) echo "Unknown argument: $arg" >&2; exit 2 ;;
  esac
done

die() { echo "✗ $*" >&2; exit 1; }

cd "$REPO_ROOT"
SHA="$(git rev-parse --short HEAD 2>/dev/null || echo nogit)"
git diff --quiet HEAD 2>/dev/null || SHA="${SHA}-dirty"

echo
echo "  image       $IMAGE:$TAG  (+ :$SHA)"
echo "  dockerfile  $DOCKERFILE"
if [ "$DO_PUSH" -eq 1 ]; then echo "  platform    $PLATFORM"; else echo "  platform    this machine (--no-push: nothing leaves it)"; fi
if [ "$DO_DEPLOY" -eq 1 ]; then echo "  coolify     ${COOLIFY_URL:-<unset>}  app=${UUID:-<unset>}"; fi
if [ "${SHA##*-}" = "dirty" ]; then echo "  ⚠ working tree is dirty — the build includes uncommitted changes"; fi
echo

# Fail before a long build, not after it, when the redeploy could not be sent.
if [ "$DO_DEPLOY" -eq 1 ]; then
  [ -n "$COOLIFY_URL" ]   || die "COOLIFY_URL is not set (scripts/.deploy.env)"
  [ -n "$COOLIFY_TOKEN" ] || die "COOLIFY_TOKEN is not set (scripts/.deploy.env)"
  [ -n "$UUID" ]          || die "COOLIFY_APP_UUID is not set (scripts/.deploy.env)"
fi

# ---- Build & push -----------------------------------------------------------
if [ "$DO_BUILD" -eq 1 ]; then
  command -v docker >/dev/null || die "docker not found"
  docker buildx version >/dev/null 2>&1 || die "docker buildx not available"
  docker system info >/dev/null 2>&1 || die "Docker daemon not running (start Docker Desktop)"

  if [ "$DO_PUSH" -eq 1 ]; then
    # Authenticate to GHCR if credentials are provided; otherwise assume an
    # existing `docker login ghcr.io`.
    if [ -n "${GHCR_TOKEN:-}" ] && [ -n "${GHCR_USER:-}" ]; then
      echo "$GHCR_TOKEN" | docker login ghcr.io -u "$GHCR_USER" --password-stdin >/dev/null
    fi

    # A docker-container builder reliably supports cross-arch + --push.
    docker buildx inspect "$BUILDER" >/dev/null 2>&1 \
      || docker buildx create --name "$BUILDER" --driver docker-container >/dev/null

    echo "▶ Building and pushing $IMAGE …"
    docker buildx build \
      --builder "$BUILDER" \
      --platform "$PLATFORM" \
      --provenance=false --sbom=false \
      -f "$DOCKERFILE" \
      -t "$IMAGE:$TAG" \
      -t "$IMAGE:$SHA" \
      --push \
      .
    echo "✓ Pushed $IMAGE:$TAG and $IMAGE:$SHA"
  else
    echo "▶ Building $IMAGE locally (not pushing) …"
    docker build -f "$DOCKERFILE" -t "$IMAGE:$SHA" .
    echo "✓ Built $IMAGE:$SHA on this machine only"
  fi
else
  echo "↷ Skipping build (--no-build)"
fi

# ---- Trigger Coolify redeploy ----------------------------------------------
if [ "$DO_DEPLOY" -eq 1 ]; then
  echo "▶ Triggering Coolify deploy …"
  out="$(mktemp)"
  trap 'rm -f "$out"' EXIT
  http_code="$(curl -sS -o "$out" -w '%{http_code}' \
    -X POST "${COOLIFY_URL%/}/api/v1/deploy?uuid=${UUID}&force=true" \
    -H "Authorization: Bearer ${COOLIFY_TOKEN}" \
    -H "Accept: application/json")"
  echo "  HTTP $http_code"
  cat "$out"; echo
  case "$http_code" in
    2*) echo "✓ Deploy queued — watch progress in the Coolify dashboard." ;;
    *)  die "Coolify deploy failed (HTTP $http_code)" ;;
  esac
elif [ "$DO_PUSH" -eq 1 ]; then
  echo "↷ Skipping deploy (--no-deploy)"
fi
