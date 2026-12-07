interface Env {
  BETTER_AUTH_SECRET?: string;
  CONFIRMATION_SECRET?: string;
  EMBED_MODE?: string;
  STRIPE_SECRET_KEY?: string;
  STRIPE_WEBHOOK_SECRET?: string;
  STRIPE_PRICE_PRO?: string;
  STRIPE_PRICE_TEAM?: string;
  LISTING_MODE?: string;
  ALLOWED_BILLING_ORIGIN?: string;
}

declare namespace Cloudflare {
  interface Env {
    BETTER_AUTH_SECRET?: string;
    CONFIRMATION_SECRET?: string;
    EMBED_MODE?: string;
    STRIPE_SECRET_KEY?: string;
    STRIPE_WEBHOOK_SECRET?: string;
    STRIPE_PRICE_PRO?: string;
    STRIPE_PRICE_TEAM?: string;
    LISTING_MODE?: string;
    ALLOWED_BILLING_ORIGIN?: string;
  }
}
