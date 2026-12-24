#!/usr/bin/env bash
# Run the tests of the PostgreSQL adapter on its real drivers, `pg` and
# `postgres`, against a real server: a throwaway one in Docker, with the drivers
# installed in a temporary folder. Nothing is added to this repository.
#
#   scripts/test-postgres.sh
#   IMAGE=postgres:16 scripts/test-postgres.sh          # another server version
#   scripts/test-postgres.sh -t transactions            # arguments go to jest
set -euo pipefail
cd "$(dirname "$0")/.."
NAME="moro-test-postgres-$$"
DRIVERS="$(mktemp -d)"
trap 'docker rm -f -v "$NAME" >/dev/null 2>&1 || true; rm -rf "$DRIVERS"' EXIT

docker run -d --name "$NAME" -p 127.0.0.1::5432 -e POSTGRES_USER=moro -e POSTGRES_PASSWORD=moro \
  "${IMAGE:-postgres:18}" >/dev/null
npm install --prefix "$DRIVERS" --no-audit --no-fund --loglevel=error pg@8 postgres@4 drizzle-orm >/dev/null

# While the image sets itself up, its server is on the socket only
for _ in $(seq 60); do
  docker exec "$NAME" pg_isready -q -h 127.0.0.1 && break
  sleep 0.5
done
PORT="$(docker port "$NAME" 5432/tcp | sed 's/.*://')"

MORO_TEST_POSTGRES="postgres://moro:moro@127.0.0.1:$PORT/moro" MORO_TEST_POSTGRES_DRIVERS="$DRIVERS" \
  npx jest tests/integration/postgres-drivers.test.ts "$@"
