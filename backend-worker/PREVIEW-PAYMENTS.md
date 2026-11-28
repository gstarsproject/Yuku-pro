# MAVO Preview payment setup

This file applies only to the Preview Worker:

- Worker: `mavo-api-preview`
- Base URL: `https://mavo-api-preview.gstars-business.workers.dev`
- Checkout endpoint: `POST /api/v1/payments/checkout`
- Midtrans notification URL: `https://mavo-api-preview.gstars-business.workers.dev/api/v1/payments/midtrans/webhook`

## Required Cloudflare Worker secrets

Add these in the **Preview Worker only** under Settings → Variables and Secrets:

- `MIDTRANS_SERVER_KEY` — Midtrans Sandbox Server Key (secret text).
- `MIDTRANS_IS_PRODUCTION` — do not set to `true` for Preview. Omit it or set it to `false`.

Never put a Server Key in GitHub source, a mobile app, a committed configuration file, or a chat message.

## Midtrans Sandbox dashboard

Configure the notification URL above in the Midtrans Sandbox dashboard. Use BCA bank transfer for the current checkout flow.

## Verification

1. Create a booking from a published service.
2. Provider accepts it.
3. Customer opens Bookings and taps **Bayar sekarang**.
4. Midtrans returns a BCA virtual account instruction.
5. Midtrans sends a signed notification to the webhook URL.
6. The Worker validates the SHA-512 signature and the exact IDR amount before marking the payment as succeeded and the booking as paid.

The current flow is Preview/Sandbox only. It does not authorize deployment to the Production Worker or use of live payment credentials.
