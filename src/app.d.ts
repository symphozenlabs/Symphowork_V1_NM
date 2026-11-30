import type { Context } from '$lib/auth/policy';
import type { AccountAccessStatus } from '$lib/server/account-status';
declare global {
 namespace App { interface Locals { requestCache?: import("$lib/server/request-cache").RequestCacheStore; context?: Promise<Context | null>; accountStatus?: AccountAccessStatus | null; } }
}
export {};

