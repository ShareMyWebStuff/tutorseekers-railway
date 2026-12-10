"use client";

import { useState, type FormEvent } from "react";
import { useRouter } from "next/navigation";
import { Button } from "@/components/ui/button";
import { authClient } from "@/lib/auth-client";
import { publicRoles, roleLabels } from "@/lib/roles";

const field = "mt-1 block w-full rounded-md border border-input bg-background px-3 py-2";

export function AccountForm() {
  const router = useRouter();
  const [register, setRegister] = useState(false);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState("");

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setPending(true);
    setError("");
    const form = new FormData(event.currentTarget);
    const email = String(form.get("email")).trim();
    const password = String(form.get("password"));
    try {
      const registration = { email, password, name: String(form.get("name")).trim(), accountType: form.get("accountType") };
      const result = register
        ? await authClient.signUp.email(registration)
        : await authClient.signIn.email({ email, password });
      if (result.error) {
        setError(result.error.message || "Unable to complete your request.");
      } else {
        router.refresh();
      }
    } catch {
      setError("We couldn’t reach TutorSeekers. Please try again.");
    } finally {
      setPending(false);
    }
  }

  return (
    <>
      <h1 className="text-3xl font-semibold">{register ? "Create an account" : "Sign in"}</h1>
      <form key={String(register)} onSubmit={submit} className="space-y-4">
        {register && (
          <>
            <label className="block">Name<input name="name" autoComplete="name" required className={field} /></label>
            <label className="block">Account type
              <select name="accountType" defaultValue="student" className={field}>
                {publicRoles.map((role) => <option key={role} value={role}>{roleLabels[role]}</option>)}
              </select>
            </label>
          </>
        )}
        <label className="block">Email<input name="email" type="email" autoComplete="email" required className={field} /></label>
        <label className="block">Password
          <input name="password" type="password" autoComplete={register ? "new-password" : "current-password"}
            minLength={register ? 8 : undefined} required className={field} />
        </label>
        {error && <p role="alert" className="text-destructive">{error}</p>}
        <Button disabled={pending} type="submit">{register ? "Create account" : "Sign in"}</Button>
      </form>
      <Button type="button" variant="link" className="self-start px-0" disabled={pending}
        onClick={() => { setError(""); setRegister(!register); }}>
        {register ? "Already have an account? Sign in" : "Create an account"}
      </Button>
    </>
  );
}

export function SignOutButton() {
  const router = useRouter();
  const [error, setError] = useState("");
  async function signOut() {
    try {
      const result = await authClient.signOut();
      if (result.error) throw new Error();
      router.refresh();
    } catch {
      setError("Sign-out failed. Please try again.");
    }
  }
  return (
    <div>
      <Button variant="outline" onClick={signOut}>Sign out</Button>
      {error && <p role="alert">{error}</p>}
    </div>
  );
}
