# My Handwriting Studio

A React/Vite handwriting editor. Extracted character samples are stored locally in the browser using IndexedDB and rendered into a print preview.

## Run locally

```bash
npm install
npm run dev
```

## Build

```bash
npm run build
```

## Deployment

GitHub Actions builds the site and deploys it to GitHub Pages whenever changes are pushed to the `main` branch.

## Backend status

This repository contains the migrated frontend. The original photo-analysis endpoint used AppDeploy's private AI service and has not yet been replaced. Therefore, the editor and local sample library can be built and hosted as a static site, but photo analysis will remain unavailable until a compatible API is added. The existing AppDeploy site is unchanged.
