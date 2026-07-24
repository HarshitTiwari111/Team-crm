# Team Goals & Performance CRM

Self-hosted dashboard where each team logs in with their own username/password, sets monthly
goals (spend / revenue / profit), and fills weekly actuals. You (admin) see everyone and get an
appraisal view; each team member sees **only their own data** — enforced on the server, so one
team can never open another team's numbers.

Stack: Node.js + Express + SQLite (single file DB, nothing extra to install). Passwords are hashed
with bcrypt. Login uses a signed httpOnly cookie.

---

## 1. Run locally (test first)

```bash
cd team-crm
npm install
npm start
```

Open http://localhost:3000 — log in with the seeded admin (printed in the terminal on first run;
default `admin` / `changeme123`). Change that password immediately from the **Password** button.

---

## 2. Deploy on a DigitalOcean droplet

Assumes Ubuntu 22.04+ and your domain's DNS **A record** points to the droplet's IP.

### a) Install Node + tools
```bash
sudo apt update && sudo apt upgrade -y
curl -fsSL https://deb.nodesource.com/setup_20.x | sudo -E bash -
sudo apt install -y nodejs build-essential nginx
sudo npm install -g pm2
```
(`build-essential` is needed so `better-sqlite3` compiles.)

### b) Upload the app
Copy the `team-crm` folder to the server, e.g. `/var/www/team-crm` (use `scp`, `git`, or `rsync`).
```bash
cd /var/www/team-crm
npm install --omit=dev
```

### c) Set secrets and start with pm2
```bash
export ADMIN_USER="admin"
export ADMIN_PASS="a-strong-password"
export JWT_SECRET="$(openssl rand -hex 48)"
export NODE_ENV="production"

pm2 start server.js --name team-crm --update-env
pm2 save
pm2 startup            # run the command it prints, so it survives reboots
```
Note the admin password printed on first boot, then remove/rotate the env values.

### d) Point your domain at it (nginx reverse proxy)
Create `/etc/nginx/sites-available/team-crm`:
```nginx
server {
    listen 80;
    server_name crm.yourdomain.com;   # <-- your domain / subdomain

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
```bash
sudo ln -s /etc/nginx/sites-available/team-crm /etc/nginx/sites-enabled/
sudo nginx -t && sudo systemctl reload nginx
```

### e) Free HTTPS (required — cookies are marked secure in production)
```bash
sudo apt install -y certbot python3-certbot-nginx
sudo certbot --nginx -d crm.yourdomain.com
```
Certbot adds the SSL config and auto-renews. Done — visit `https://crm.yourdomain.com`.

---

## 3. Day-to-day

- **Add a team:** log in as admin → **Users** tab → *Add team account* (name, username, password, role `member`).
- **Team logs in** with that username/password, picks the month, sets goals, fills weekly numbers.
- **You** switch teams from the top **Team** dropdown; **Appraisal** tab scores everyone across months.
- **Backups:** the whole database is the file `data/crm.db`. Back it up (e.g. `cp` to another location
  or a nightly cron). To restore, just replace the file and restart (`pm2 restart team-crm`).

## Useful commands
```bash
pm2 logs team-crm       # view logs
pm2 restart team-crm    # restart after updating files
pm2 status              # is it running
```

## Security notes
- Always run behind HTTPS (step e). Passwords are bcrypt-hashed; the DB never stores plain text.
- Set a strong `JWT_SECRET` and admin password. Rotate a team's password anytime from the Users tab.
- Keep `data/` out of any public git repo (it holds the DB and signing key). A `.gitignore` is included.
