#!/bin/sh
# Opens the admin page through an SSH tunnel from this Mac (npm run members-admin): the fallback
# when ORCID sign-in at https://dynasite.org/admin is out of reach. The page listens only on the
# server's 127.0.0.1:4061 and is never proxied, so it is reached through an SSH tunnel; its token is
# read from the server's settings and passed once in the address (then kept as a cookie).
set -e
HOST=${MEMBERS_SERVER:-saqr@192.168.50.39}
KEY=${MEMBERS_SSH_KEY:-$HOME/.ssh/id_ed25519_server}
PORT=${MEMBERS_LOCAL_PORT:-4062}
TOKEN=$(ssh -i "$KEY" "$HOST" 'grep -E "^MEMBERS_ADMIN_TOKEN=" /etc/dynasite-members.env | cut -d= -f2-')
[ -n "$TOKEN" ] || { echo "Could not read the admin token from $HOST"; exit 1; }
URL="http://localhost:$PORT/?token=$TOKEN"
echo "Members review: $URL"
echo "(Ctrl-C closes the tunnel)"
if command -v open >/dev/null 2>&1; then (sleep 2; open "$URL") & fi
exec ssh -i "$KEY" -N -o ExitOnForwardFailure=yes -L "$PORT:127.0.0.1:4061" "$HOST"
