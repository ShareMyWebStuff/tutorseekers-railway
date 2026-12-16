import { getEmailPreferenceApi } from "@/lib/email-notifications/api-runtime";

export async function GET(request: Request) { return getEmailPreferenceApi().get(request); }
export async function PATCH(request: Request) { return getEmailPreferenceApi().update(request); }
