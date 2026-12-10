# TutorSeekers

This Next.js app uses TypeScript, App Router and Tailwind CSS.

## Run locally

Use Node.js 24 and run these commands from the repository root.

```sh
npm ci
npm run dev
```

Open http://localhost:3000. Edit `src/app/page.tsx` to change the home page.

## Check the production build

```sh
npm run lint
npm run build
npm start
```

## Deploy on Railway

Connect this GitHub repository to a Railway service using the `main` branch and the repository root. Railway can use the package scripts to build with `npm run build` and start with `npm start`. The server listens on Railway's assigned `PORT`.

After deployment, open the service's **Settings → Networking → Generate Domain** to get a public URL.
