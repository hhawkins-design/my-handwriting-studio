# Handwriting AI backend (Cloudflare Workers)

This folder contains the photo-analysis API used by the GitHub Pages editor.

## What it does

- Receives the resized image from the browser.
- Sends the image to Cloudflare Workers AI using Google's Gemma 4 vision model.
- Returns the same transcription, overall_confidence, and per-character bbox structure that the editor already understands.
- Does not store uploaded photographs or handwriting samples on the Worker.

## One-time account setup

A Cloudflare account is needed to host and run the AI model. Use the Workers Free plan; Workers AI includes a limited free daily allocation, and requests stop when that allowance is exhausted. Review Cloudflare's and the model provider's terms with a parent/guardian before enabling the service.

1. Create or sign in to a Cloudflare account and enable Workers AI.
2. In Cloudflare, create an API token with the Edit Cloudflare Workers permission, scoped only to the account that will host this Worker.
3. Copy the Cloudflare account ID from the dashboard.
4. In this GitHub repository, open Settings, then Secrets and variables, then Actions. Add:
   - Repository secret CLOUDFLARE_API_TOKEN = the token from step 2.
   - Repository secret CLOUDFLARE_ACCOUNT_ID = the account ID from step 3.
   - Repository variable CLOUDFLARE_DEPLOY_ENABLED = true.

Never put the API token in source code, a commit, or a chat message.

## Deploy the backend

1. Open the repository's Actions tab.
2. Select Deploy Handwriting AI.
3. Choose Run workflow and run it on main.
4. When it succeeds, the Worker URL will be:
   https://my-handwriting-ai.<your-cloudflare-workers-subdomain>.workers.dev

The account-specific Workers subdomain is shown in Cloudflare's dashboard.

## Connect GitHub Pages to the backend

1. In Settings, then Secrets and variables, then Actions, add this repository variable:
   - VITE_HANDWRITING_API_URL = the Worker URL above, followed by /api/analyze-handwriting.
2. Open Actions, then Deploy Handwriting Studio, then Run workflow to rebuild the website using that URL.

The Pages build reads this variable. Until it is set, the site keeps its previous API address so existing behavior is not silently changed.

## Health check

After deployment, open the Worker URL followed by /api/_healthcheck. A healthy Worker returns JSON with ok: true.

## Free usage note

Cloudflare Workers Free currently includes up to 100,000 Worker requests per day. Workers AI includes 10,000 Neurons per day on the Free plan; AI requests fail after the included daily allocation is exhausted. This is a usage allowance, not an unlimited guarantee.
