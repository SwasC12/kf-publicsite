# Kauā Fragrances — storefront

Public shop for **Kauā Fragrances** (www.kauafragrances.co.za). Customers browse
fragrances, add to cart, and check out — payment is by **card through Yoco**
(EFT is no longer accepted). Orders and the product catalogue live in the same
Firebase project as the **Oil Tracker** admin app, so managing stock/prices and
seeing orders all happens from there.

- Angular 19 (standalone + signals), SCSS
- Firebase Firestore (`products` read, `orders` create)
- Cart in localStorage; branding: crow mark, Montserrat wordmark, Playfair italic tagline

## Run locally

```bash
npm install
npm start        # http://localhost:4200
```

Products only appear once you've (a) published the Firestore rules and (b) added
products from the Oil Tracker admin app — see setup below.

## Deploy to Cloudflare Pages (free)

1. [dash.cloudflare.com](https://dash.cloudflare.com) → **Workers & Pages** →
   **Create** → **Pages** → **Connect to Git** → pick `SwasC12/kf-publicsite`.
2. Build settings:
   - **Build command:** `npm run build`
   - **Deploy command:** `npx wrangler deploy` (default)
   - (Node version is pinned to 22 by the `.node-version` file.)
3. **Save and Deploy.** Every push to `main` redeploys automatically.
4. `wrangler.jsonc` serves `dist/kf-shop/browser` and sets
   `not_found_handling: "single-page-application"` so deep links (`/cart`,
   `/checkout`, `/product/:id`) resolve to the app instead of 404ing.
   (Don't use a `_redirects` `/* /index.html 200` rule here — the Workers
   static-assets deploy rejects it as an infinite loop.)

### Custom domain

In the Pages project → **Custom domains** → add **kauafragrances.co.za** (and
`www`). Easiest if the domain's DNS is on Cloudflare (Cloudflare auto-configures
the records); otherwise add the CNAME it shows you at your registrar.

## Email (Amazon SES, pay-as-you-go)

Every email — sign-up, password reset, order receipts and status updates, the
"new order" heads-up to orders@, restock notices, test sends and newsletters —
is sent by the Worker (`worker/index.js` → `worker/ses.js`) through the Amazon
SES v2 API. The AWS keys are Worker **secrets**, never in the browser.

### Spend guard (so the card can never run away)

Every email goes through one function, `sendEmail()`, which **reserves** the
email on two Firestore counters before anything is handed to SES:
`counters/email-day-YYYY-MM-DD` and `counters/email-month-YYYY-MM` (SAST).

- Limits: `EMAIL_DAILY_LIMIT` (default **300**) and `EMAIL_MONTHLY_LIMIT`
  (default **3000**). Hard ceilings in the code that no setting can exceed:
  **1000/day** and **10000/month**. 10,000 SES emails ≈ US$1 (~R18).
- Over a limit → the email is **not sent**, the error says which limit, and
  `counters/email-blocked` records when and why (shown on the admin Emails page).
- If the counters can't be updated (Firestore down / not configured) → **nothing
  is sent** (fails closed).
- A newsletter is refused up front if it has more subscribers than the month has
  emails left. It goes out one email at a time, at most `NEWSLETTER_PER_RUN`
  (default 40, hard max 200) per run, ≤ 5/second; the 10-minute cron sends the
  rest. Progress (`sendCursor`, `stats`) is on the newsletter doc, and a lease
  (`sendLeaseUntil`) stops two runs from ever mailing the same person.
- The admin Emails page shows "Emails sent: today x/300 · this month y/3000"
  (from `GET /api/email/usage`).

Extra belt-and-braces in AWS (recommended): **Billing → Budgets → Create budget**
with an email alert at US$1, and keep SES's own account sending quota low.

### One-time setup

1. AWS console → switch to the region you'll send from (default in
   `wrangler.jsonc`: **eu-north-1**, Stockholm — the region the AWS account is
   set up for). `SES_REGION` **must** be the region where the domain is verified.
2. **SES → Identities → Create identity → Domain** → `kauafragrances.co.za`,
   Easy DKIM (RSA 2048). Add the 3 DKIM CNAME records in **Cloudflare → DNS**
   (DNS only, grey cloud). Leave the Zoho MX/TXT records alone. Add a DMARC TXT
   record if there isn't one yet. Wait for **Verified**.
3. New SES accounts are in the **sandbox** (can only send to verified addresses).
   **SES → Account dashboard → Request production access** (transactional +
   opt-in newsletter, explain the unsubscribe link).
4. **IAM → Users → Create user** `kf-worker-ses` (no console access) with only
   this inline policy (replace ACCOUNT_ID; if you set `SES_CONFIGURATION_SET`
   also add `arn:aws:ses:eu-north-1:ACCOUNT_ID:configuration-set/NAME`):

   ```json
   {
     "Version": "2012-10-17",
     "Statement": [{
       "Effect": "Allow",
       "Action": "ses:SendEmail",
       "Resource": "arn:aws:ses:eu-north-1:ACCOUNT_ID:identity/kauafragrances.co.za",
       "Condition": { "StringLike": { "ses:FromAddress": ["hello@kauafragrances.co.za", "orders@kauafragrances.co.za"] } }
     }]
   }
   ```

   While still in the sandbox, SES may also check the (verified) recipient
   identities — add their identity ARNs to `Resource` for testing.
   Then **Security credentials → Create access key** (application outside AWS).
5. Worker secrets (Cloudflare → Workers & Pages → kf-publicsite → Settings →
   Variables and Secrets, type **Secret**), or:

   ```bash
   npx wrangler secret put AWS_ACCESS_KEY_ID
   npx wrangler secret put AWS_SECRET_ACCESS_KEY
   ```

   `SES_REGION` is a plain var in `wrangler.jsonc`. Optional plain vars:
   `EMAIL_DAILY_LIMIT`, `EMAIL_MONTHLY_LIMIT`, `NEWSLETTER_PER_RUN`,
   `SES_CONFIGURATION_SET`.
6. Delete the old `RESEND_API_KEY` secret — it is no longer used.

Until the AWS secrets are set, the email endpoints return 503 and the site
simply skips sending — nothing breaks.

### After deploying

Add the live URLs (the `*.pages.dev` one **and** your custom domain) to
**Firebase → Authentication → Settings → Authorized domains** so Firebase works
from the hosted site.

## Fill these in before going live

- **Worker secrets** — `YOCO_SECRET_KEY`, `YOCO_WEBHOOK_SECRET`, `FIREBASE_SERVICE_ACCOUNT`,
  `AWS_ACCESS_KEY_ID`, `AWS_SECRET_ACCESS_KEY`, `NEWSLETTER_SECRET` (Cloudflare → Workers & Pages → kf-publicsite → Settings → Variables and Secrets).

## Shared Firebase setup (do once, for BOTH apps)

The shop can't read products or take orders until the security rules are live and
you have an admin login. Full steps are in the Oil Tracker repo
(`Perfume/firestore.rules` + its README), summarised here:

1. Firebase console → **Authentication** → enable **Email/Password**; add your
   admin user and copy its **User UID**.
2. Paste that UID into `firestore.rules` (`PASTE_ADMIN_UID`) and publish the rules
   (Firestore Database → Rules).
3. In the Oil Tracker app → **Admin** → sign in → **Products** → add fragrances.
   They appear here instantly.

## Security setup (checkout, email, promo codes)

Checkout is now server-authoritative: the browser sends only product IDs and
quantities, and the Cloudflare Worker re-reads the catalogue, recomputes the
subtotal, delivery fee, promo discount and total, checks/decrements stock, and
writes the order with the Firebase Admin SDK. Order and status emails are sent
by the Worker, not the browser.

Set these Worker secrets before deploying:

```bash
# Firebase service account JSON (Project settings → Service accounts → generate key)
npx wrangler secret put FIREBASE_SERVICE_ACCOUNT

# The public Firebase web API key (used to verify signed-in customers)
npx wrangler secret put FIREBASE_API_KEY

# The admin user's Firebase UID (same value as isAdmin() in firestore.rules).
# Used to verify the admin app's ID token for status/restock emails.
npx wrangler secret put ADMIN_UID

# Optional: only for server-side scripts; the browser admin app uses its ID token.
npx wrangler secret put ADMIN_API_KEY

# Amazon SES keys (all emails; see "Email (Amazon SES)" above)
npx wrangler secret put AWS_ACCESS_KEY_ID
npx wrangler secret put AWS_SECRET_ACCESS_KEY
```

Until `FIREBASE_SERVICE_ACCOUNT` is set, `/api/place-order` and
`/api/validate-promo` return 503 and checkout stays closed rather than falling
back to untrusted browser totals.

Then merge `firestore.rules` and the two indexes in
`firestore.indexes.json` into the canonical copies in the Oil Tracker repo,
replace `PASTE_ADMIN_UID`, and deploy from **that** repo (so you never overwrite
the admin rules with the placeholder copy):

```bash
# run in the Oil Tracker repo
firebase deploy --only firestore:rules,firestore:indexes
```

The rules make `discounts` admin-only (promo codes are checked by the Worker),
make `orders` read-only for their owner, and expose only approved reviews.
If the admin app uses the client SDK, its user must be the UID in
`PASTE_ADMIN_UID`; an Admin SDK/service account bypasses rules automatically.

Run the Worker regression tests with:

```bash
npm run test:worker
```
