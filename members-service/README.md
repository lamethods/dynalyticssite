# Members service

Membership applications for Dynalytics. People sign in with ORCID on
**https://dynasite.org/apply**, write a short bio, add their position, affiliation and a photo, and
the application waits for review. Approved members appear on **https://dynasite.org/#/members**
within a minute, without a site rebuild.

```
dynasite.org/apply  ──fetch (credentials)──▶  pak.dynasite.org/members/api/*  ──▶ dynasite-members.service (127.0.0.1:4060)
dynasite.org/#/members ──fetch──▶ /members/api/members                          └ /opt/data/dynasite-members/
ORCID ◀── /members/api/orcid/start … /callback                                       members.json + photos/
Mac ──SSH tunnel──▶ 127.0.0.1:4061  review page (never proxied, token required)
```

Node built-ins only, no dependencies. Code: `server.mjs` (HTTP, ORCID, review page), `lib.mjs`
(checks, signed cookies, photo check, ORCID record, store). Tests: `test/members.test.mjs`
(`npm test`, through mini-ci).

## What is stored, and who sees it

| | public (Members page) | review page | stored |
|---|---|---|---|
| name, position, affiliation, short bio, website, photo, ORCID iD | approved entries | yes | `members.json`, `photos/` |
| email (required; filled in from a public ORCID email) | never | yes | `members.json` |
| name on the ORCID record | never | yes (flagged when it differs) | `members.json` |
| newsletter email address, date, page it came from | never | yes | `subscribers.json` |

- ORCID sign-in uses the `/authenticate` scope: the service learns the iD and reads the public
  record (name, employments) to fill in the form. It cannot write to anyone's ORCID record.
- The browser crops every photo to a square and re-encodes it as a JPEG (at most 512 px), which drops
  its EXIF data (camera, location); the server accepts nothing but a JPEG of 160–2048 px, ≤ 450 KB.
- A member can change their entry (the change waits for review; the published one stays until then)
  or delete it: **Withdraw / Remove my entry** deletes the record and its photos at once.
- Applicants agree, with a checkbox, to the public fields being shown; the time is kept (`consentAt`).

## Security

- **Only the Apply page.** Every signed-in request (`/me`, application, withdrawal, sign-out) must carry
  an `Origin` from `MEMBERS_SITE_ORIGIN` (or `MEMBERS_EXTRA_ORIGINS`). Browsers always send it on the
  Apply page's cross-origin calls; a page on pak.dynasite.org itself (package sites, Shiny apps) sends
  none on a GET, or its own, so it cannot read a signed-in applicant's details.
- **Sessions** last two hours. **Sign out** ends that session and every earlier one of the same
  applicant (`signedOutAt` on the record). Changing `MEMBERS_SESSION_SECRET` ends them all.
- **Writes** are one at a time and atomic; a write that fails is undone in memory too. A
  `members.json` that does not parse stops the service with a message: restore it from the backup.
- **Backup:** `/opt/data/dynasite-members` is in the nightly `backup-to-disk.sh config` archive (deploy
  repo, since 2026-12-06), with its settings through `/etc`.
- **Newsletter:** with SMTP settings an address joins or leaves the list only through a signed link
  emailed to it (valid 7 days, at most 3 emails a day to one address); the page asks for a press of a
  button before the link acts, so a mail scanner that opens links changes nothing. Without SMTP
  settings it is single opt-in, and a script can add or remove an address (10 an hour from one IP).
  `/members/api/health` says which: `"mail": true`.
- **nginx** serves `/members/` from this service and hides the checkout's dot-files and source folders
  (`/members-service/`, `/build/`, `/studio/`, `/test/`, `server.mjs`, `package.json`).
- The **Studio** (`npm run studio`) is for the Mac: it refuses to start without a password on any
  address but 127.0.0.1, and never serves a dot-file. It does not run on the server.

## Reviewing applications

```bash
npm run members-admin      # from this repo on the Mac: opens the tunnel and the review page
```

Approve, Not accept (with a reason the applicant sees), Unpublish, Delete. New applications are also
logged: `journalctl -u dynasite-members | grep application`.

## Newsletter

The newsletter box on the home page, the News page and the Join page (`/apply#newsletter`) posts to
`/members/api/subscribe`; the list is kept in `subscribers.json`, one entry per address (any case).
The server emails only the confirmation and unsubscribe links (below); the newsletter itself you send.

1. `npm run members-admin`, then **Copy all addresses** under *Newsletter subscribers*: one
   comma-separated line.
2. Paste it into the **Bcc** field of your email, so subscribers do not see each other.
3. End every newsletter with the unsubscribe link `https://dynasite.org/apply#unsubscribe`.

People unsubscribe themselves there; you can also **Remove** an address on the review page.
**Import** adds every address found in pasted text (for example the CSV export of the old
EmailOctopus list); imported addresses need no confirmation. The site answers the same whether an
address was new or already listed, and a hidden field turns bots away.

### Confirmation emails (SMTP)

With SMTP settings in `/etc/dynasite-members.env`, subscribing emails a confirmation link and the
unsubscribe form emails a removal link to the address, if it is on the list. The link opens the Join
page, which shows the address and a Confirm (or Unsubscribe) button. To set or change the settings,
on the server (it asks for each one, the password without showing it, then restarts the service and
sends a test email):

```bash
ssh -t -i ~/.ssh/id_ed25519_server saqr@192.168.50.39 sudo sh /opt/dynasite/members-service/set-smtp.sh
```

It writes `SMTP_HOST`, `SMTP_PORT` (587 with STARTTLS, or 465), `SMTP_USER`, `SMTP_PASS_B64` (the
password, base64) and `MAIL_FROM` (e.g. `Dynalytics <news@dynasite.org>`). The client
(`smtp.mjs`, Node built-ins) sends the password only over TLS. A failed send is logged
(`journalctl -u dynasite-members | grep newsletter`) and the form asks the person to try later. To go
back to single opt-in, delete those lines and restart `dynasite-members`.

## Setup on the server (done once)

1. Data and settings:
   ```bash
   sudo install -d -o saqr -g saqr -m 750 /opt/data/dynasite-members
   # /etc/dynasite-members.env, root:saqr 640:
   MEMBERS_PORT=4060
   MEMBERS_ADMIN_PORT=4061
   MEMBERS_DATA=/opt/data/dynasite-members
   MEMBERS_PUBLIC_ORIGIN=https://pak.dynasite.org
   MEMBERS_SITE_ORIGIN=https://dynasite.org
   MEMBERS_SESSION_SECRET=<openssl rand -base64 48>
   MEMBERS_ADMIN_TOKEN=<openssl rand -hex 24>
   ORCID_CLIENT_ID=
   ORCID_CLIENT_SECRET=
   ```
2. `sudo cp members-service/dynasite-members.service /etc/systemd/system/ && sudo systemctl enable --now dynasite-members`
3. nginx, in `pak-dynasite.conf` (deploy repo):
   ```nginx
   location /members/ {
       proxy_pass http://127.0.0.1:4060;
       proxy_set_header Host $host;
       proxy_set_header X-Real-IP $http_cf_connecting_ip;
       client_max_body_size 2m;
   }
   ```
4. `sites.conf`: `RESTART_dynasite="sudo systemctl restart dynastudio dynasite-members"`, so a pushed
   change restarts the service with the hub (update-sites.sh, every 10 minutes).

Without ORCID credentials the service runs, the Members page works, and the Apply page says that
applications are not open yet.

## ORCID credentials (the owner, once)

1. Sign in at https://orcid.org, open **Developer tools** (https://orcid.org/developer-tools),
   verify your email if asked, and register for the free **Public API**.
2. Application name `Dynalytics membership`, website `https://dynasite.org`, a one-line description,
   and the redirect URI, exactly:
   `https://pak.dynasite.org/members/api/orcid/callback`
3. Store the client ID and secret on the server (the secret is typed, not echoed):
   ```bash
   ssh -t -i ~/.ssh/id_ed25519_server saqr@192.168.50.39 sudo sh /opt/dynasite/members-service/set-orcid.sh
   ```
   It restarts the service and prints `orcid:true` when applications are open.

## Local work

```bash
MEMBERS_SESSION_SECRET=$(openssl rand -base64 48) MEMBERS_ADMIN_TOKEN=$(openssl rand -hex 24) \
MEMBERS_PUBLIC_ORIGIN=http://localhost:4060 MEMBERS_SITE_ORIGIN=http://localhost:8777 \
MEMBERS_APPLY_URL='http://localhost:8777/apply.html?api=http://localhost:4060/members' \
npm run members                     # data in ./.members-data (gitignored)
npm run serve                       # then http://localhost:8777/apply.html?api=http://localhost:4060/members
```
`?api=` is honoured only on localhost. ORCID sign-in needs credentials whose redirect URI is the
local callback (ORCID's sandbox, https://sandbox.orcid.org, with `ORCID_BASE` and `ORCID_API` set
to the sandbox), or a stand-in like the fake ORCID in `test/members.test.mjs`.
