#!/usr/bin/env bash
# Deploy Schwarzweiß to the Pi in one go, run by Julian on the laptop (same approach as Werkstatt's deploy.sh):
#   1. back up the database and keep the running image for a rollback, both named after the date and commit
#      (skipped on the very first deploy, when nothing runs yet)
#   2. unpack the released commit (DEPLOY_COMMIT, else HEAD; git archive: only what is committed travels) into /srv/himbeersche/schwarzweiss
#   3. put group and modes back (nothing group-writable, .env 600), rebuild and restart the container
#   4. wait until the app answers, and note which commit runs (DEPLOYED in the app folder)
#
# Usage:  ./deploy.sh     (over the VPN, alias himbeersche-vpn; the Pi is only reachable through it)
#
# The SSH key has a passphrase. All steps share one SSH connection, so it is asked once.
# Rollback, on the Pi in the app folder: image AND database of the same deploy. Older code can't work with a newer
# database (a migration may have removed a table it needs), so the image alone leaves the app broken.
# What was written since the deploy is lost; the newer database stays in /data/before-rollback-<label>. The script prints these commands with
# the label filled in when the app doesn't answer:
#   docker compose -f docker-compose.yml -f docker-compose.pi.yml stop schwarzweiss
#   docker run --rm -v schwarzweiss_schwarzweiss-data:/data schwarzweiss-rollback:<label> sh -c 'set -e; cd /data; test -s backups/deploy-<label>.db;
#     test ! -e before-rollback-<label>; cp backups/deploy-<label>.db rollback-<label>.db || { rm -f rollback-<label>.db; exit 1; };
#     mkdir before-rollback-<label>; mv schwarzweiss.db* before-rollback-<label>/; mv rollback-<label>.db schwarzweiss.db'
#   docker tag schwarzweiss-rollback:<label> schwarzweiss-schwarzweiss:latest
#   docker compose -f docker-compose.yml -f docker-compose.pi.yml up -d
# The backup is copied under a new name first, then swapped in. If the copy fails (disk full), schwarzweiss.db with its -wal and -shm is still in place:
# make room and run it again, or `up -d` alone starts the newer version again. Should it stop later, during the mv, don't start the app (it
# would make an empty database): the newer database is in before-rollback-<label>/ and the whole copy in rollback-<label>.db; finish the mv by hand.
set -euo pipefail

HOST="${PI_HOST:-himbeersche-vpn}"
DIR=/srv/himbeersche/schwarzweiss
COMPOSE="docker compose -f docker-compose.yml -f docker-compose.pi.yml"
URL=https://schwarzweiss.fokus-pokus.com/api/health
HERE="$(cd "$(dirname "$0")" && pwd)"
# The commit to deploy: deploy-all names the released one in DEPLOY_COMMIT, otherwise HEAD.
REF="${DEPLOY_COMMIT:-HEAD}"
if [ -n "${DEPLOY_COMMIT:-}" ]; then
  if ! [[ "$REF" =~ ^[0-9a-f]{40}$ ]] || ! git -C "$HERE" cat-file -e "$REF^{commit}" 2>/dev/null; then
    echo "DEPLOY_COMMIT is not the full id of a commit in this repository; nothing was changed."; exit 1
  fi
fi

COMMIT="$(git -C "$HERE" rev-parse --short "$REF")"
LABEL="vor-$(date +%Y-%m-%d)-$COMMIT"   # the state before this deploy

if [ -n "$(git -C "$HERE" status --porcelain --untracked-files=no)" ]; then
  echo "Note: there are uncommitted changes; they are NOT deployed (only commit $COMMIT is)."
fi

SOCK="$(mktemp -u /tmp/schwarzweiss-deploy.XXXXXX)"
SSH="ssh -o ControlMaster=auto -o ControlPath=$SOCK -o ControlPersist=300"
trap '$SSH -O exit "$HOST" 2>/dev/null || true' EXIT

# Without these nobody could get in or be approved, so stop before anything on the Pi changes. Looks for the names only, prints no value.
$SSH "$HOST" "test -f $DIR/.env && grep -Eq '^ADMIN_API_TOKEN=[^[:space:]]' $DIR/.env && grep -Eq '^SMTP_HOST=[^[:space:]]' $DIR/.env" || {
  echo "ADMIN_API_TOKEN or SMTP_HOST is missing or empty in $DIR/.env on $HOST (see .env.example), the file is missing, or the Pi did not answer; stopping, nothing was changed."; exit 1; }

echo "== 1/4 backup and rollback image on $HOST ($LABEL)"
$SSH "$HOST" "if docker inspect schwarzweiss > /dev/null 2>&1; then
  docker exec schwarzweiss node --disable-warning=ExperimentalWarning -e 'const {DatabaseSync}=require(\"node:sqlite\"); new DatabaseSync(\"/data/schwarzweiss.db\").exec(\"VACUUM INTO \x27/data/backups/deploy-$LABEL.db\x27\"); console.log(\"  backup ok: /data/backups/deploy-$LABEL.db\")' &&
  docker tag \"\$(docker inspect --format '{{.Image}}' schwarzweiss)\" schwarzweiss-rollback:$LABEL && echo '  rollback image: schwarzweiss-rollback:$LABEL'
else echo '  first deploy: nothing to back up'; mkdir -p $DIR; fi"

echo "== 2/4 unpack commit $COMMIT"
git -C "$HERE" archive --format=tar "$REF" | $SSH "$HOST" "tar --no-overwrite-dir -xf - -C $DIR"

echo "== 3/4 modes, rebuild, restart"
$SSH "$HOST" "cd $DIR && test -f .env || { echo '  .env is missing in $DIR (see .env.example); stopping.'; exit 1; }
  chgrp -R himbeersche . && find . -type d -exec chmod g+rxs,g-w,o-rwx {} + && find . -type f ! -name '.env*' -exec chmod g+r,g-w,o-rwx {} + && find . -path ./backups -prune -o -type f -name '.env*' ! -name .env.example -exec chmod 600 {} + && { [ ! -e .env.example ] || chmod 640 .env.example; } &&
  $COMPOSE build && APP_COMMIT=$COMMIT $COMPOSE up -d && echo '$COMMIT $(date -Iseconds)' > DEPLOYED && chmod g+r,g-w,o-rwx DEPLOYED &&
  if find . -perm -0020 ! -type l | grep -q .; then echo '  WARNING: group-writable files:'; find . -perm -0020 ! -type l; fi"

echo "== 4/4 check"
for _ in $(seq 1 90); do
  if curl -fsS --max-time 5 "$URL" > /dev/null 2>&1; then
    echo "  → Schwarzweiß is up with $COMMIT: ${URL%api/health}"
    $SSH "$HOST" "cd $DIR && $COMPOSE logs --tail 5 schwarzweiss"
    exit 0
  fi
  sleep 2
done
echo "  → no answer from $URL after three minutes. Logs:"
$SSH "$HOST" "cd $DIR && $COMPOSE logs --tail 30 schwarzweiss"
echo "  Rollback (image and database of the same deploy; what was written since is lost; see the top of deploy.sh). On the Pi:"
cat <<ROLLBACK
    cd $DIR && $COMPOSE stop schwarzweiss &&
    docker run --rm -v schwarzweiss_schwarzweiss-data:/data schwarzweiss-rollback:$LABEL sh -c 'set -e; cd /data; test -s backups/deploy-$LABEL.db; test ! -e before-rollback-$LABEL; cp backups/deploy-$LABEL.db rollback-$LABEL.db || { rm -f rollback-$LABEL.db; exit 1; }; mkdir before-rollback-$LABEL; mv schwarzweiss.db* before-rollback-$LABEL/; mv rollback-$LABEL.db schwarzweiss.db' &&
    docker tag schwarzweiss-rollback:$LABEL schwarzweiss-schwarzweiss:latest && $COMPOSE up -d
ROLLBACK
exit 1
