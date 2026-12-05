#!/bin/sh
# Stores the ORCID client ID and secret of the members service and restarts it. Run on the server:
#   ssh -t -i ~/.ssh/id_ed25519_server saqr@192.168.50.39 sudo sh /opt/dynasite/members-service/set-orcid.sh
# The secret is typed without echo and goes only into /etc/dynasite-members.env (root:saqr, 640).
set -e
ENV=/etc/dynasite-members.env
[ -f "$ENV" ] || { echo "$ENV is missing: set up the service first (members-service/README.md)"; exit 1; }
printf 'ORCID client ID (APP-...): '; read -r ID
printf 'ORCID client secret (not shown): '; stty -echo; read -r SECRET; stty echo; echo
case "$ID" in APP-*) ;; *) echo "An ORCID client ID starts with APP-; nothing changed."; exit 1 ;; esac
[ -n "$SECRET" ] || { echo "No secret given; nothing changed."; exit 1; }
tmp=$(mktemp)
grep -v -E '^ORCID_CLIENT_(ID|SECRET)=' "$ENV" > "$tmp" || true
printf 'ORCID_CLIENT_ID=%s\nORCID_CLIENT_SECRET=%s\n' "$ID" "$SECRET" >> "$tmp"
install -m 640 -o root -g saqr "$tmp" "$ENV"
rm -f "$tmp"
systemctl restart dynasite-members
sleep 1
echo "health: $(curl -s http://127.0.0.1:4060/members/api/health)  (orcid:true means applications are open)"
