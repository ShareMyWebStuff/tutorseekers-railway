# TutorSeekers

TutorSeekers runs on Next.js with Better Auth and PostgreSQL with PostGIS. Open **My account** to register, sign in or sign out.

## Run locally

Use Node.js 24 and start Docker Desktop or Docker Engine with Compose v2. From the repository root, run:

```sh
npm ci
npm run setup:local
npm run dev
```

Open http://localhost:3000/account. Setup creates a private `.env` with a random database password and auth secret, starts PostgreSQL 17 with PostGIS, waits for it to accept connections and applies the migrations. Re-running setup preserves the existing environment and database. If you already have a custom `.env`, use `.env.example` for the variable names. Keep the same database password when reusing a volume.

| Command | Purpose |
| --- | --- |
| `npm run db:up` | Start the local database on `127.0.0.1:5432` |
| `npm run db:down` | Stop and remove the container while retaining its data |
| `npm run db:migrate` | Apply pending SQL migrations to `DATABASE_URL` |
| `npm run lint` and `npm run build` | Check the application |

The named Docker volume `tutorseekers_postgis_data` is mounted at `/var/lib/postgresql/data`. Deleting that volume erases the local accounts and sessions.

## Account roles

Each account has one role. Public registration offers **Student** (default), **Tutor**, and **Parent / Guardian**. These roles identify the account type. **Admin** can manage accounts, sessions and roles through Better Auth's authenticated admin API. Tutor registration records the chosen role; tutor vetting, email delivery and guardian–student linking are separate features.

To provision the first Admin, register and sign in to your own account. Copy the **Account ID** shown under **My account**. From a trusted terminal connected to the intended database, run:

```sh
npm run admin:grant -- YOUR_ACCOUNT_ID
```

Refresh the account page to see the role. For a live site, run this command in the Railway web service's shell so it uses the private database connection. No default Admin account or password is seeded.

## Deploy on Railway

1. Add a PostgreSQL service that includes PostGIS. For a new database you can use the same `postgis/postgis:17-3.7` image as local development. Attach a Railway volume at `/var/lib/postgresql/data`. For a raw image, set `POSTGRES_DB`, `POSTGRES_USER` and a strong, unique `POSTGRES_PASSWORD` on the database service before first boot.
2. Connect the web service to this repository's `main` branch, using the repository root. Generate its public HTTPS domain or attach your custom domain.
3. Set the following variables on the **web service**.

| Variable | Railway value |
| --- | --- |
| `DATABASE_URL` | Reference the database service's private PostgreSQL URL. For example, use `${{PostGIS.DATABASE_URL}}` if the service is named `PostGIS` and exports that variable. For a raw image, construct a PostgreSQL URL using its user, URL-encoded password, Railway private hostname, port 5432 and database name. |
| `BETTER_AUTH_URL` | The exact public origin, such as `https://your-domain.example` |
| `BETTER_AUTH_SECRET` | A separate random secret for this environment. Keep it stable across releases. |

Generate the production auth secret locally, then paste the output into the Railway variable:

```sh
node -e "console.log(require('node:crypto').randomBytes(32).toString('hex'))"
```

4. Set the web service's **Pre-deploy Command** to `npm run db:migrate`. The database user needs permission to create the auth tables and enable PostGIS (or have the database administrator enable PostGIS first).
5. Deploy with `npm run build` and `npm start`. Register a test account through `/account` to verify the live connection.

Auth cookies and callback origins use the public website URL. Database traffic uses the private connection. Migrations under `db/migrations/` are applied transactionally, recorded once, and serialized across concurrent deploys. Add a new numbered SQL file for each future schema change.
