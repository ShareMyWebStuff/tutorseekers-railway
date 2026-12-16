import { getAccountPrivacyApi } from "@/lib/account-privacy/service";

export async function GET(request: Request) { return getAccountPrivacyApi().get(request); }
export async function PATCH(request: Request) { return getAccountPrivacyApi().patch(request); }
