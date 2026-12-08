# VPS Deployment Guide (Docker + HTTPS Reverse Proxy)

## 1. Prepare `.env` and `credentials.json` on the VPS

1. Copy `.env.example` to `.env`:
   ```bash
   cp .env.example .env
   ```
2. Generate a strong `APP_SECRET_KEY` (used for Fernet encryption of SMTP/IMAP passwords and signed session cookies):
   ```bash
   python3 -c "import secrets; print(secrets.token_urlsafe(32))"
   ```
   Paste the output into `APP_SECRET_KEY=` in `.env`.
3. Set `SPREADSHEET_ID=` to the ID from your `techmire-uk-education-leads-2015-data` Google Sheet URL, and set `GEMINI_API_KEY=` and `ADMIN_USERNAME` / `ADMIN_PASSWORD`.
4. Place your Google service account JSON key at `./credentials.json` and ensure that service account email has **Editor** access to the shared Google Sheet.

## 2. Build & Start the Container

```bash
mkdir -p data
docker compose up -d --build
```

Verify the container is running:
```bash
docker compose logs -f
```

## 3. Seed the 3 Teammate Accounts

You can either create accounts in the **Admin** modal inside the web UI (after logging in as the bootstrap admin), or run the CLI seeder inside the container:

```bash
docker compose exec outreach python seed_users.py --default-pass "StrongTempPass123!"
```

Each teammate should then sign in, open **My Settings**, enter their own `Display Name` (matching the `Weekly scorecard` Intern column), `Assigned Tab`, `Sender Name`, `Sender Email`, and Hostinger `SMTP` / `IMAP` credentials, and click **Test SMTP & IMAP**.

---

## 4. HTTPS Reverse Proxy (Choose Caddy or Nginx)

### Option A: Caddy (Automatic Let's Encrypt HTTPS)

`/etc/caddy/Caddyfile`:
```caddyfile
outreach.yourdomain.com {
    reverse_proxy 127.0.0.1:8000
}
```
Reload Caddy: `sudo systemctl reload caddy`

### Option B: Nginx + Certbot

`/etc/nginx/sites-available/uk-school-outreach`:
```nginx
server {
    listen 80;
    server_name outreach.yourdomain.com;

    location / {
        proxy_pass http://127.0.0.1:8000;
        proxy_http_version 1.1;
        proxy_set_header Host $host;
        proxy_set_header X-Real-IP $remote_addr;
        proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
        proxy_set_header X-Forwarded-Proto $scheme;

        # Required for live SSE job logs (/api/jobs/stream)
        proxy_buffering off;
        proxy_cache off;
        proxy_read_timeout 3600s;
    }
}
```
Enable and issue TLS certificate:
```bash
sudo ln -s /etc/nginx/sites-available/uk-school-outreach /etc/nginx/sites-enabled/
sudo nginx -t && sudo systemctl reload nginx
sudo certbot --nginx -d outreach.yourdomain.com
```
