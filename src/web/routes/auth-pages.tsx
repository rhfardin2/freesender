import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useNavigate } from "@tanstack/react-router";
import { useEffect, useState, type FormEvent, type ReactNode } from "react";
import { Logo } from "@/components/logo";
import { Button, Field, Notice } from "@/components/ui";
import { api } from "@/lib/api";
import { authClient } from "@/lib/auth-client";
import { resetSession } from "@/lib/session";
import { settle } from "@/lib/settle";

export function useSetupStatus() {
  return useQuery({
    queryKey: ["setup-status"],
    queryFn: () => api<{ needsSetup: boolean; codeRequired?: boolean }>("/setup/status"),
    staleTime: 0,
  });
}

function AuthShell({ title, description, children }: { title: string; description: string; children: ReactNode }) {
  return (
    <main className="grid min-h-dvh place-items-center bg-[radial-gradient(60rem_30rem_at_50%_-10%,color-mix(in_oklch,var(--brand)_9%,transparent),transparent)] px-4 py-10">
      <div className="w-full max-w-sm">
        <div className="mb-6 flex items-center justify-center gap-2.5">
          <Logo className="size-9 rounded-xl" />
          <span className="text-lg font-semibold tracking-tight">FreeSender</span>
        </div>
        <div className="rounded-2xl border bg-card p-7 shadow-sm">
          <h1 className="text-lg font-semibold tracking-tight">{title}</h1>
          <p className="mt-1 text-sm text-muted-foreground">{description}</p>
          <div className="mt-6">{children}</div>
        </div>
        <p className="mt-6 text-center text-xs text-muted-foreground">Private workspace for one owner.</p>
      </div>
    </main>
  );
}

export function LoginPage() {
  const navigate = useNavigate();
  const queryClient = useQueryClient();
  const setup = useSetupStatus();
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [code, setCode] = useState("");
  const [needsCode, setNeedsCode] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    if (setup.data?.needsSetup) void navigate({ to: "/setup" });
  }, [setup.data, navigate]);

  async function submitPassword(e: FormEvent) {
    e.preventDefault();
    setBusy(true);
    setError(null);
    const { data, error } = await settle(authClient.signIn.email({ email, password }));
    setBusy(false);
    if (error) {
      setError(error.message ?? "Email or password is wrong.");
      return;
    }
    if (data && "twoFactorRedirect" in data && data.twoFactorRedirect) {
      setNeedsCode(true);
      return;
    }
    resetSession(queryClient);
    void navigate({ to: "/" });
  }

  async function submitCode(e: FormEvent) {
    e.preventDefault();
    setBusy(true);
    setError(null);
    const { error } = await settle(authClient.twoFactor.verifyTotp({ code: code.trim() }));
    setBusy(false);
    if (error) {
      setError(error.message ?? "That code did not work. Try the current one from your app.");
      return;
    }
    resetSession(queryClient);
    void navigate({ to: "/" });
  }

  if (needsCode) {
    return (
      <AuthShell title="Enter your code" description="Open your authenticator app and type the 6-digit code.">
        <form onSubmit={submitCode} className="grid gap-4">
          <Field
            label="Authenticator code"
            inputMode="numeric"
            autoComplete="one-time-code"
            autoFocus
            required
            value={code}
            onChange={(e) => setCode(e.target.value)}
          />
          {error ? <Notice>{error}</Notice> : null}
          <Button type="submit" disabled={busy}>
            {busy ? "Checking…" : "Verify"}
          </Button>
        </form>
      </AuthShell>
    );
  }

  return (
    <AuthShell title="Sign in" description="FreeSender">
      <form onSubmit={submitPassword} className="grid gap-4">
        <Field
          label="Email"
          type="email"
          autoComplete="username"
          autoFocus
          required
          value={email}
          onChange={(e) => setEmail(e.target.value)}
        />
        <Field
          label="Password"
          type="password"
          autoComplete="current-password"
          required
          value={password}
          onChange={(e) => setPassword(e.target.value)}
        />
        {error ? <Notice>{error}</Notice> : null}
        <Button type="submit" disabled={busy}>
          {busy ? "Signing in…" : "Sign in"}
        </Button>
      </form>
    </AuthShell>
  );
}

export function SetupPage() {
  const navigate = useNavigate();
  const queryClient = useQueryClient();
  const setup = useSetupStatus();
  const [name, setName] = useState("");
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [setupCode, setSetupCode] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const codeRequired = setup.data?.codeRequired === true;

  useEffect(() => {
    if (setup.data && !setup.data.needsSetup) void navigate({ to: "/login" });
  }, [setup.data, navigate]);

  async function submit(e: FormEvent) {
    e.preventDefault();
    if (password.length < 12) {
      setError("Use at least 12 characters for the password.");
      return;
    }
    setBusy(true);
    setError(null);
    const { error } = await settle(
      authClient.signUp.email({ name, email, password }, codeRequired ? { headers: { "x-setup-code": setupCode.trim() } } : undefined),
    );
    setBusy(false);
    if (error) {
      setError(error.message ?? "Could not create the account.");
      return;
    }
    resetSession(queryClient);
    void navigate({ to: "/" });
  }

  return (
    <AuthShell
      title="Create the owner account"
      description="This is the only account. After you create it, sign-up closes for good."
    >
      <form onSubmit={submit} className="grid gap-4">
        {codeRequired ? (
          <Field
            label="Setup code"
            autoComplete="off"
            spellCheck={false}
            hint="Set with wrangler secret put SETUP_CODE. Only needed once."
            required
            value={setupCode}
            onChange={(e) => setSetupCode(e.target.value)}
          />
        ) : null}
        <Field label="Your name" autoComplete="name" autoFocus required value={name} onChange={(e) => setName(e.target.value)} />
        <Field
          label="Email"
          type="email"
          autoComplete="username"
          required
          value={email}
          onChange={(e) => setEmail(e.target.value)}
        />
        <Field
          label="Password"
          type="password"
          autoComplete="new-password"
          hint="At least 12 characters."
          required
          minLength={12}
          value={password}
          onChange={(e) => setPassword(e.target.value)}
        />
        {error ? <Notice>{error}</Notice> : null}
        <Button type="submit" disabled={busy}>
          {busy ? "Creating…" : "Create account"}
        </Button>
      </form>
    </AuthShell>
  );
}
