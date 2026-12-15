import { createSession, sessionCookieHeader, verifyCredential } from "@/lib/auth";
import { readForm, route, safeRedirectPath, seeOther } from "@/lib/http";

/** Form login. Failed attempts are limited per IP and globally (see verifyCredential). */
export const POST = route(async (req: Request) => {
  const form = await readForm(req);
  const key = String(form?.get("key") ?? "");
  const safeNext = safeRedirectPath(String(form?.get("next") ?? "/admin"), "/admin");
  const keepNext = `&next=${encodeURIComponent(safeNext)}`;
  let ok: boolean;
  try {
    ok = await verifyCredential(req, key);
  } catch {
    return seeOther(`/admin/login?error=locked${keepNext}`);
  }
  if (!ok) return seeOther(`/admin/login?error=1${keepNext}`);
  const s = await createSession();
  return new Response(null, { status: 303, headers: { location: safeNext, "set-cookie": sessionCookieHeader(s.value, s.maxAge) } });
});
