# 🍽 SmartBite - Smart Canteen

A real-time canteen ordering system built with HTML, CSS, JavaScript and Firebase.

## Features
- 🔐 Email & Phone (OTP) authentication
- 🛒 Real-time cart and order tracking
- 💳 UPI, Card and Cash payments
- 📱 Mobile UPI deep-link (auto-opens UPI app with exact amount)
- 🔒 Dynamic QR code with locked payment amount
- 👨‍💼 Admin panel with live order management

## Tech Stack
- HTML, CSS, JavaScript
- Firebase Authentication
- Firebase Firestore (real-time database)
- Firebase Hosting

## Existing browser prototype

The root `index.html` and `admin.html` are the original browser prototype. They
still contain the old personal-QR payment and client-side Firestore operations;
do not use those flows with real customers or deploy the prototype as a
production ordering system. They will be replaced after the security and
customer/seller/admin UI phases are approved.

## Local Firebase emulator foundation

The root `firebase.json`, `firestore.rules`, and `functions/` setup is for local
development only so far. Nothing in this repository has been deployed. Do not
deploy these files until the project owner approves it; deploying Cloud
Functions requires the Firebase Blaze plan.

1. Install Node.js 22 and run `npm install` in the repository root and
   `npm install` in `functions/`.
2. To exercise Cashfree requests, create `functions/.secret.local` with
   `CASHFREE_APP_ID`, `CASHFREE_SECRET_KEY`, and `CASHFREE_WEBHOOK_SECRET`
   populated only from Cashfree **Sandbox** credentials. The file is ignored by
   Git. Never put production credentials in this file or in client code.
3. Start local Auth, Firestore, Functions, and Pub/Sub emulators with
   `npm run emulators`.
   The Emulator Suite UI is available at `http://127.0.0.1:4000`.
4. In another terminal, seed sample data using
   `FIREBASE_PROJECT_ID=demo-smartbite FIRESTORE_EMULATOR_HOST=127.0.0.1:8080 npm run seed:emulator`.
   The script refuses to run outside the `demo-smartbite` project or without
   the Firestore emulator host set.
5. Create a test user in the Auth Emulator UI. To grant that emulator user the
   admin claim, run
   `FIREBASE_PROJECT_ID=demo-smartbite FIREBASE_AUTH_EMULATOR_HOST=127.0.0.1:9099 npm run bootstrap:admin:emulator -- <user-uid>`.
   This helper refuses to run against any other project or without the Auth
   emulator.
6. To bootstrap the first admin in a real Firebase project, install trusted
   Firebase Admin credentials outside the repository, then run from
   `functions/`:
   `GOOGLE_APPLICATION_CREDENTIALS=/secure/path/admin-service-account.json FIREBASE_PROJECT_ID=<project-id> npm run bootstrap:admin -- <user-uid> --confirm-project=<project-id>`.
   The command requires an explicit matching project confirmation, refuses
   emulator/demo projects, and only assigns an account with no existing role.
   Never commit the credentials file.
7. Run `npm run test:unit` for Cashfree signature/payment helpers,
   `npm run test:rules` for Firestore authorization, and
   `npm run test:integration` for stock reservation, duplicate payment, and
   one-time collection scenarios.

The emulator seed contains one clearly labelled Sample canteen, two Sample
shops, four Sample menu items, and immediate/scheduled Sample pickup slots.
Client writes to prices, stock, orders, payments, bills, and pickup slots are
denied by Firestore Rules. Seller scope comes from the `shopId` custom claim;
only trusted server code can assign roles. The backend reserves stock and slot
capacity transactionally, creates Cashfree sandbox orders from server-priced
items, verifies signed/idempotent webhooks, and checks provider payment status
before releasing expired reservations. A late successful payment with no
available stock becomes Refund Pending. The customer, seller, and admin
screens are not yet connected to these endpoints.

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
