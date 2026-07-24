# Developer Handover — Team Goals & Performance CRM

Hi — please deploy this small web app on our DigitalOcean droplet under our domain.
It's a self-contained Node.js + SQLite app. No external database or paid service needed.
Everything you need is in this folder. Follow the steps below top to bottom.

---

## 1. What it is

A team performance CRM. Each team logs in with their own username/password, sets monthly
goals (spend / revenue / profit), and enters weekly actuals. The admin sees an overview of all
teams and an appraisal view. Data isolation is enforced on the server — a member can only ever
read/write their own data (verified: cross-team API access returns HTTP 403).

**Tech stack**
- Node.js (18+; use 20 LTS)
- Express (HTTP server + REST API)
- SQLite via `better-sqlite3` (single-file DB, needs `build-essential` to compile)
- Auth: bcrypt-hashed passwords + JWT in an httpOnly cookie

**Folder contents**
```
server.js          → the whole backend + API
public/index.html  → the entire frontend (single file)
package.json       → dependencies
.env.example       → environment variables reference
README.md          → shorter deploy notes
DEVELOPER-HANDOVER.md → this file
```
On first run the app auto-creates:
```
data/crm.db        → the database (all app data lives here)
data/secret.key    → auto-generated token signing key (if JWT_SECRET not provided)
```

---

## 2. Prerequisites

- Ubuntu 22.04+ droplet with SSH access.
- A domain/subdomain whose DNS **A record** points to the droplet's public IP.
  Suggested: `crm.ourdomain.com` (please confirm the exact subdomain with me).

---

## 3. Test it locally first (optional, 1 minute)

```bash
cd team-crm
npm install
npm start
```
Open http://localhost:3000. The terminal prints a seeded admin username/password on first run.
Stop with Ctrl+C when done.

---

## 4. Deploy on the droplet

### 4.1 Install runtime + tools
```bash
sudo apt update && sudo apt upgrade -y
curl -fsSL https://deb.nodesource.com/setup_20.x | sudo -E bash -
sudo apt install -y nodejs build-essential nginx
sudo npm install -g pm2
```
`build-essential` is required so `better-sqlite3` compiles.

### 4.2 Upload the app
Put the `team-crm` folder at `/var/www/team-crm` (use `scp`, `rsync`, or git). Then:
```bash
cd /var/www/team-crm
npm install --omit=dev
```

### 4.3 Set secrets and start with pm2
Generate a strong signing secret and set an admin password. **Only the first boot uses these to
create the admin account** — note the password and send it to me, then it can be rotated in-app.
```bash
export NODE_ENV="production"
export PORT="3000"
export JWT_SECRET="$(openssl rand -hex 48)"
export ADMIN_USER="admin"
export ADMIN_PASS="<pick-a-strong-password>"

pm2 start server.js --name team-crm --update-env
pm2 save
pm2 startup     # run the exact command it prints, so the app auto-starts after reboot
```
> Note: `JWT_SECRET` is also persisted to `data/secret.key` on first run, so logins survive
> restarts even if the env var isn't set next time. Setting it explicitly is preferred.

### 4.4 nginx reverse proxy
Create `/etc/nginx/sites-available/team-crm` (replace the domain):
```nginx
server {
    listen 80;
    server_name crm.ourdomain.com;

    location / {
        proxy_pass http://127.0.0.1:3000;
        proxy_http_version 1.1;
        proxy_set_header Host $host;
        proxy_set_header X-Real-IP $remote_addr;
        proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
        proxy_set_header X-Forwarded-Proto $scheme;
    }
}
```
Enable it:
```bash
sudo ln -s /etc/nginx/sites-available/team-crm /etc/nginx/sites-enabled/
sudo nginx -t && sudo systemctl reload nginx
```

### 4.5 HTTPS (required)
Cookies are marked `secure` in production, so the site **must** run over HTTPS or logins won't stick.
```bash
sudo apt install -y certbot python3-certbot-nginx
sudo certbot --nginx -d crm.ourdomain.com
```
Certbot installs the certificate and auto-renews it.

Done — the app is live at `https://crm.ourdomain.com`.

---

## 5. After deploy — hand back to me

1. Confirm the URL loads over HTTPS.
2. Send me the **admin username and password** (privately). I'll log in, change the password,
   and create the team accounts myself from the **Users** tab.
3. That's it — no ongoing work needed from you unless we ask for changes.

---

## 6. Backups (please set up)

All data is the single file `/var/www/team-crm/data/crm.db`. A nightly copy is enough:
```bash
# example: crontab -e
0 2 * * * cp /var/www/team-crm/data/crm.db /var/backups/crm-$(date +\%F).db
```
To restore: stop the app, replace `crm.db`, start again (`pm2 restart team-crm`).
Keep the `data/` folder OUT of any public git repo (it holds the DB and signing key).

---

## 7. Updating the app later

If we send a new `server.js` / `public/index.html`:
```bash
cd /var/www/team-crm
# copy in the new files (do NOT touch the data/ folder)
npm install --omit=dev      # only if package.json changed
pm2 restart team-crm
```
The `data/` folder is never overwritten, so all accounts and history are preserved.

---

## 8. Troubleshooting

- **`better-sqlite3` build fails** → `build-essential` not installed, or wrong Node version. Reinstall
  with Node 20 and `sudo apt install -y build-essential`, then `npm install` again.
- **Login doesn't persist / immediately logged out** → site isn't on HTTPS. Complete step 4.5.
- **502 Bad Gateway** → app isn't running or wrong port. Check `pm2 status` and `pm2 logs team-crm`.
- **Can't reach the domain** → DNS A record not pointing to the droplet, or firewall blocking 80/443
  (`sudo ufw allow 'Nginx Full'`).

## Useful commands
```bash
pm2 status
pm2 logs team-crm
pm2 restart team-crm
```
