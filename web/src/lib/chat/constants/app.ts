import { DEPLOYMENT } from "$lib/deployment";

// The app's name is the install's brand: brand.ts (BRAND_PRODUCT_NAME), read at runtime.

// Sent as User-Agent on outbound upstream calls (inference, search, rerank) so operators can
// attribute traffic to this installation (src/lib/deployment.ts).
export const APP_USER_AGENT: string = DEPLOYMENT.userAgent;
