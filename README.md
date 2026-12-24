# 🍽 SmartBite - Smart Canteen

A real-time canteen ordering system built with HTML, CSS, JavaScript and Firebase.

## Features
- 🔐 Guest and email authentication
- 🛒 Live sample menu, cart, and private order tracking
- 💳 Cashfree Sandbox checkout for customer orders
- 📷 Seller order queue, pickup scanning, and walk-in billing

## Tech Stack
- HTML, CSS, JavaScript
- Firebase Authentication
- Firebase Firestore and local emulators
- Firebase Functions emulator

## Root app local integration

The root `index.html` customer screen and `admin.html` seller screen connect
only to the Firebase emulators. The old personal UPI QR and manual "I Have
Paid" flow are removed. Customer orders use Cashfree Sandbox, and order, stock,
payment, collection, and walk-in bill writes go through local Functions.
`smartbite/` is a separate prototype and is not part of this flow.

## Local Firebase emulator foundation

The root `firebase.json`, `firestore.rules`, and `functions/` setup is for local
development only so far. Nothing in this repository has been deployed. Do not
deploy these files until the project owner approves it; deploying Cloud
Functions requires the Firebase Blaze plan.

1. In Codespaces, install Node.js 22 and run `npm install` in the repository
   root and `npm install` in `functions/`.
2. To exercise the external Cashfree **Sandbox** API, create
   `functions/.secret.local` with
   `CASHFREE_APP_ID`, `CASHFREE_SECRET_KEY`, and `CASHFREE_WEBHOOK_SECRET`
   populated only from Cashfree **Sandbox** credentials. The file is ignored by
   Git. Never use production keys or put credentials in client code.
3. Start local Auth, Firestore, Functions, and Pub/Sub emulators with
   `npm run emulators`. Auth, Firestore, Functions, and the Emulator Suite UI
   bind to loopback only; do not forward their ports. Their browser
   requests are proxied locally by the root app, so no GitHub token is exposed
   to client code.
4. In another terminal, seed the sample canteen using
   `FIREBASE_PROJECT_ID=demo-smartbite FIRESTORE_EMULATOR_HOST=127.0.0.1:8080 npm run seed:emulator`.
   The script refuses to run outside the `demo-smartbite` project or without
   the Firestore emulator host set.
5. In another terminal, run `npm run dev:emulator`. Forward only port `5500` as
   **Private**, then open the app's Codespaces URL. The client sends Auth, Firestore,
   and Functions emulator traffic through that same forwarded HTTPS origin;
   the local server proxies it to `127.0.0.1`. Do not make any port public.
   The app stays blocked until all three emulators respond for `demo-smartbite`.
6. On the customer page, choose **Continue as guest** and place a sample
   account order later. To create the seller account, use the Sign Up form,
   then find its UID from the local Auth emulator and grant its seeded shop claim:
   `curl -sS http://127.0.0.1:9099/emulator/v1/projects/demo-smartbite/accounts`
   returns the emulator users and their `localId` values.
   `FIREBASE_PROJECT_ID=demo-smartbite FIREBASE_AUTH_EMULATOR_HOST=127.0.0.1:9099 FIRESTORE_EMULATOR_HOST=127.0.0.1:8080 npm run bootstrap:seller:emulator -- <seller-uid> sample-cafe`.
   Sign in to `admin.html` with that email/password (sign out and back in if
   already signed in so the custom claim refreshes). The seller page must stay
   open and online; ordering is paused when its presence lease expires.
7. Enter a real-looking phone number with country code in the customer cart,
   add **Sample Drop Burger**, choose an open pickup slot, and pay in the
   Cashfree Sandbox modal. On return, use **Check payment** if the live status
   has not updated. The Cashfree test card table currently documents Visa
   `4706131211212123`, expiry `03/2028`, CVV `123`, name `Test`, and OTP
   `111000`; use only Cashfree's current Sandbox test data if the provider
   changes it.
8. When the customer tracker says **Confirmed**, click **Ready** in the seller
   queue. Show the customer pickup QR to the seller camera, or copy/type its
   long code in **Scan pickup**. The order should transition once to
   **Collected**. **Walk-in bill** accepts Cash or Shop UPI paid outside the
   app and deducts the same unreserved stock through a server transaction.
9. Run `npm run test:unit` for Cashfree signature/payment helpers,
   `npm run test:rules` for Firestore authorization, and
   `npm run test:integration` for stock reservation, duplicate payment, and
   rate limits, offline seller pause, one-time collection, and walk-in billing.

The emulator seed contains one clearly labelled Sample canteen, two Sample
shops, four Sample menu items, and immediate/scheduled Sample pickup slots.
Client writes to prices, stock, orders, payments, bills, and pickup slots are
denied by Firestore Rules. Seller scope comes from the `shopId` custom claim;
only trusted server code can assign roles. The backend reserves stock and slot
capacity transactionally, creates Cashfree sandbox orders from server-priced
items, verifies signed/idempotent webhooks, and checks provider payment status
before releasing expired reservations. A late successful payment with no
available stock becomes Refund Pending. The root customer and seller screens
are connected to these local endpoints.

The local Functions emulator can run these handlers without deploying. A
production Cloud Functions deployment, including its scheduled expiry
reconciler, requires Firebase Blaze; do not enable billing or deploy without
separate approval.

Cloudflare Workers' free tier is a possible no-Firebase-billing demo host
(100,000 requests/day on the currently documented Workers Free plan). It is
not a drop-in host for Firebase Admin SDK's Firestore client; a deployment
would need a separately reviewed REST-based adapter and secret configuration.
That option has not been implemented or deployed.

## License
MIT
