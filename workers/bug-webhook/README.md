# Bug Webhook - Cloudflare Worker

Receives bug reports from the Sorting History iOS app and creates GitHub Issues.

## Features

- Input validation (description 10-5000 chars)
- HTML/XSS sanitization
- Device info formatting
- Screenshot support (base64)
- GitHub Issue creation with labels
- Retry logic (3x exponential backoff)
- Always returns success to app (graceful degradation)

## Local Development

1. Install dependencies:
   ```bash
   npm install
   ```

2. Create `.dev.vars` with your GitHub token:
   ```bash
   echo "GITHUB_TOKEN=$(gh auth token)" > .dev.vars
   ```

3. Start local server:
   ```bash
   npm run dev
   ```

4. Test:
   ```bash
   curl -X POST http://localhost:8787 \
     -H "Content-Type: application/json" \
     -d '{
       "description": "Test bug report",
       "category": "Testing",
       "deviceInfo": {
         "model": "iPhone 16 Pro",
         "osVersion": "18.3.1",
         "appVersion": "1.1.0"
       }
     }'
   ```

## Deployment

1. Login to Cloudflare:
   ```bash
   npx wrangler login
   ```

2. Set the GitHub token secret:
   ```bash
   npx wrangler secret put GITHUB_TOKEN
   ```

3. Deploy:
   ```bash
   npm run deploy
   ```

4. (Optional) Configure custom domain in `wrangler.toml`

## API

### POST /

Submit a bug report.

**Request Body:**
```json
{
  "description": "string (required, 10-5000 chars)",
  "category": "string (optional)",
  "screenshot": "string (optional, base64)",
  "email": "string (optional)",
  "deviceInfo": {
    "model": "string",
    "osVersion": "string",
    "appVersion": "string",
    "buildNumber": "string",
    "currentScreen": "string",
    "locale": "string",
    "networkStatus": "string",
    "availableMemoryMB": "number"
  }
}
```

**Response (201 Created):**
```json
{
  "success": true,
  "confirmation_id": "BUG-XXXXXX-YYYY",
  "issue_number": 123,
  "issue_url": "https://github.com/...",
  "message": "Bug report submitted successfully"
}
```

**Response (400 Bad Request):**
```json
{
  "error": "Validation failed",
  "details": [
    {"field": "description", "message": "Description must be at least 10 characters"}
  ]
}
```

### POST /api/case-report

Send a branded cause-and-fix summary email to `OWNER_EMAIL` after the local Mac bug runner finishes a case. Requires `Authorization: Bearer <CASE_REPORT_TOKEN>` (missing server secret returns `503`, missing/wrong token returns `401`). Request body is capped at 64 KB (`413`). Idempotent per `(issue, outcome)` in `PIPELINE_KV` (`case-report:<issue>:<outcome>`, 90-day TTL; repeats return `200` without resending). Pass `?preview=1` to receive `text/html` without sending or writing KV.

## Environment Variables

| Variable | Description | Required |
|----------|-------------|----------|
| `GITHUB_TOKEN` | Fine-grained PAT with `issues:write` | Yes (secret) |
| `GITHUB_REPO` | Repository in `owner/repo` format | Yes (wrangler.toml) |
| `CASE_REPORT_TOKEN` | Bearer token for `POST /api/case-report` | Optional (secret; 503 if unset) |
