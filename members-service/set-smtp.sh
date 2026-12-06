#!/bin/sh
# Stores the SMTP settings the members service uses to email newsletter confirmation and
# unsubscribe links, restarts it and sends a test email. Run on the server:
#   ssh -t -i ~/.ssh/id_ed25519_server saqr@192.168.50.39 sudo sh /opt/dynasite/members-service/set-smtp.sh
# The password is typed without echo and goes only into /etc/dynasite-members.env (root:saqr, 640),
# base64-encoded so no character in it can break the file's quoting.
set -e
ENV=/etc/dynasite-members.env
[ -f "$ENV" ] || { echo "$ENV is missing: set up the service first (members-service/README.md)"; exit 1; }
printf 'SMTP server (e.g. smtp.gmail.com, smtp.office365.com): '; read -r HOST
printf 'Port [587; 465 for TLS from the start]: '; read -r PORT; PORT=${PORT:-587}
printf 'User name (usually the full email address): '; read -r USER_NAME
printf 'Password (not shown; for Gmail an app password): '; stty -echo; read -r PASS; stty echo; echo
printf 'Sender, as it should appear [Dynalytics <%s>]: ' "$USER_NAME"; read -r FROM; FROM=${FROM:-"Dynalytics <$USER_NAME>"}
printf 'Send the test email to: '; read -r TEST_TO
case "$PORT" in *[!0-9]*|'') echo "The port must be a number; nothing changed."; exit 1 ;; esac
for v in "$HOST" "$USER_NAME" "$FROM" "$TEST_TO"; do
  case "$v" in *\"*|*\\*|*\$*|*\`*) echo "Quotes, backslashes, \$ and backticks are not accepted in these fields; nothing changed."; exit 1 ;; esac
done
[ -n "$HOST" ] && [ -n "$USER_NAME" ] && [ -n "$PASS" ] || { echo "Server, user and password are all needed; nothing changed."; exit 1; }
B64=$(printf '%s' "$PASS" | base64 | tr -d '\n')
tmp=$(mktemp)
grep -v -E '^(SMTP_HOST|SMTP_PORT|SMTP_USER|SMTP_PASS|SMTP_PASS_B64|MAIL_FROM)=' "$ENV" > "$tmp" || true
printf 'SMTP_HOST=%s\nSMTP_PORT=%s\nSMTP_USER=%s\nSMTP_PASS_B64=%s\nMAIL_FROM="%s"\n' "$HOST" "$PORT" "$USER_NAME" "$B64" "$FROM" >> "$tmp"
install -m 640 -o root -g saqr "$tmp" "$ENV"
rm -f "$tmp"
systemctl restart dynasite-members
sleep 2
echo "health: $(curl -s http://127.0.0.1:4060/members/api/health)  (mail:true means the newsletter confirms by email)"
TOKEN=$(grep -E '^MEMBERS_ADMIN_TOKEN=' "$ENV" | cut -d= -f2-)
printf '{"to":"%s"}' "$TEST_TO" > "$tmp"
echo "test email: $(curl -s -X POST -H "Cookie: dm_admin=$TOKEN" -H 'Content-Type: application/json' --data-binary @"$tmp" http://127.0.0.1:4061/api/mail-test)"
rm -f "$tmp"
echo "If the test failed, run this again with corrected settings. To go back to single opt-in, delete the SMTP_ and MAIL_FROM lines from $ENV and restart dynasite-members."
