# VPS Deployment Guide (Next.js + Docker + HTTPS)

## 1. Configure `.env` and `credentials.json`

1. Copy `.env.example` to `.env`:
   ```bash
   cp .env.example .env
   ```
2. Generate `APP_SECRET_KEY`:
   ```bash
   openssl rand -base64 32
   ```
3. Set `SPREADSHEET_ID` to your `techmire-uk-education-leads-2015-data` Google Sheet ID and `GEMINI_API_KEY` (and optional `GROQ_API_KEY`).
4. Place your Google service account JSON at `./credentials.json` and grant it **Editor** access on the spreadsheet.

## 2. Build & Start Container

```bash
mkdir -p data
docker compose up -d --build
```

## 3. Seed Admin & Teammate Accounts

Run the seed script inside the container (or locally before starting):
```bash
npx tsx scripts/seed.ts --admin-user you@techmiresolutions.com --admin-pass "StrongPass123!" --admin-name "Mir Mohib" --with-interns
```

## 4. HTTPS Reverse Proxy

### Caddy
```caddyfile
outreach.yourdomain.com {
    reverse_proxy 127.0.0.1:3000
}
```

### Nginx (with SSE streaming support)
```nginx
server {
    listen 80;
    server_name outreach.yourdomain.com;

    location / {
        proxy_pass http://127.0.0.1:3000;
        proxy_http_version 1.1;
        proxy_set_header Host $host;
        proxy_set_header X-Real-IP $remote_addr;
        proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
        proxy_set_header X-Forwarded-Proto $scheme;

        # Required for /api/jobs/stream SSE live terminal
        proxy_buffering off;
        proxy_cache off;
        proxy_read_timeout 3600s;
    }
}
```
