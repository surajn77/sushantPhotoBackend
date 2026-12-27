# Photography studio: backend

Node.js (Express) API with PostgreSQL for the [frontend](https://github.com/surajn77/sushantPhotoFrontend):
shoots, packages, offers, enquiries and private client galleries that unlock after payment.

## Start

You need Node.js 22.12 or newer and a PostgreSQL database.

1. `npm install`
2. Copy `.env.example` to `.env`. Set `DATABASE_URL` and a long `ADMIN_PASSWORD`.
   For Supabase, also set `DATABASE_CA=./certs/supabase-ca.crt`.
3. `npm start`. The API runs at http://localhost:5000. Tables and demo content are created on first start.

Never commit `.env`.

## Storage

Text data is in PostgreSQL. Photos are in `data/`, which is not in Git: back it up, and use hosting with
permanent file storage. On Hostinger, a relative `DATA_DIR` is placed in `/home/USER/photo-data`, because each deploy gets a new folder.
Client originals are sent only after the studio unlocks a gallery.

## Going live

Set `NODE_ENV=production`, `FRONTEND_URL` to the website address, and `TRUST_PROXY=1` behind one proxy.
Use HTTPS, and keep the website and API on the same domain (for example `www.` and `api.`),
otherwise the admin login will not work.

## Tests

Point `TEST_DATABASE_URL` to an empty throwaway database, set `DATABASE_CA` to empty if it is local, then run `npm test`.

Demo photos in `seed-photos` are from Unsplash.
