// Extra sign-ins for a coding agent, each picked per chat from the model
// picker. Adapted from T3 Code's "Add account" flow and its provider docs
// (https://github.com/pingdotgg/t3code, MIT; see THIRD_PARTY_NOTICES.md). How
// an account signs in comes from the agent's row in `ACCOUNT_PROVIDERS`: its
// own CLI against the account's folder, a key handed to a private agent
// server for that folder, or an API key Bridge keeps in the macOS Keychain.

import { useCallback, useEffect, useRef, useState } from "react";
import { CircleAlert } from "lucide-react";
import { bridgeApi } from "../../api";
import { friendlyError } from "../../errors";
import { ProviderLoginPane } from "../ProviderLoginPane";
import { loginOutputFailed } from "../ProviderSignInDialog";
import {
  ACCOUNT_PROVIDERS, accountIdFromLabel, folderError, suggestedFolder,
  type AccountHarness, type AccountProvider, type ProviderAccount,
} from "../../providerAccounts";
import {
  Field, GhostButton, PrimaryButton, SettingsBlockRow, SettingsGroup, SettingsRow, StatusPill, Switch, TextButton,
} from "./kit";

/** A row of the Accounts group: the own login (no id) or an extra account. */
type LoginRow = { id?: string; label: string };
const OWN_LOGIN: LoginRow = { label: "Your own login" };
/** The email each row's login was last signed in with, by account id; the
 *  own login's under `own`. Absent where the agent's CLI recorded none. */
export type SignIns = { own?: string; accounts: Record<string, string> };

/** The first other row holding the same sign-in as `row`, compared without
 *  case. Two rows on one sign-in share one subscription and its limits. */
export function sameSignInAs(row: LoginRow, rows: LoginRow[], signIns: SignIns): LoginRow | undefined {
  const emailOf = (item: LoginRow) => (item.id ? signIns.accounts[item.id] : signIns.own)?.toLowerCase();
  const mine = emailOf(row);
  if (!mine) return undefined;
  return rows.find(other => other.id !== row.id && emailOf(other) === mine);
}

/** Hand an account's key to wherever its agent keeps it. */
async function saveAccountKey(harness: string, provider: AccountProvider, account: string, key: string): Promise<void> {
  if (provider.signIn === "apiKey") {
    await bridgeApi.setAccountApiKey(harness, account, key);
  } else if (provider.key?.opencodeProvider) {
    await bridgeApi.setOpenCodeProviderApiKey(provider.key.opencodeProvider, key, undefined, account);
  }
}

export function ProviderAccountsSettings({ harness, label, accounts, providerOverride, disabled, onChange }: {
  harness: string;
  label: string;
  accounts: ProviderAccount[];
  providerOverride?: AccountProvider;
  disabled?: boolean;
  onChange: (next: ProviderAccount[]) => Promise<void>;
}) {
  const provider: AccountProvider = providerOverride ?? ACCOUNT_PROVIDERS[harness as AccountHarness];
  const [adding, setAdding] = useState(false);
  const [saving, setSaving] = useState(false);
  const [keyFor, setKeyFor] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [savedKey, setSavedKey] = useState<string | null>(null);
  const [loginAccount, setLoginAccount] = useState<LoginRow | null>(null);
  // The last sign-in's verdict, so the pane closing is never silent.
  const [loginResult, setLoginResult] = useState<{ account: LoginRow; ok: boolean } | null>(null);
  const startLogin = (account: LoginRow) => { setLoginResult(null); setLoginAccount(account); };
  const busy = disabled || saving;

  // Which sign-in each row holds. A sign-in ends the same way whichever
  // account the browser picked, so without this two rows can hold one
  // subscription, or each other's, and nothing says so.
  const [signIns, setSignIns] = useState<SignIns>({ accounts: {} });
  const ticket = useRef(0);
  /** Answers whether this read landed. */
  const readSignIns = useCallback(async (): Promise<boolean> => {
    if (provider.signIn !== "cli") return false;
    const mine = ++ticket.current;
    // Best effort: a failed read leaves the rows as they were before this.
    const view = await bridgeApi.getSharedCapabilities(harness).catch(() => undefined);
    if (!view || mine !== ticket.current) return false;
    setSignIns({
      own: view.signedInAs ?? undefined,
      accounts: Object.fromEntries(view.accounts.flatMap(account => account.signedInAs ? [[account.id, account.signedInAs]] : [])),
    });
    return true;
  }, [harness, provider.signIn]);
  // A row that just signed in and could not be read back holds an unknown
  // sign-in, not the one it held before.
  const forgetSignIn = (row: LoginRow) => setSignIns(current => row.id
    ? { ...current, accounts: Object.fromEntries(Object.entries(current.accounts).filter(([id]) => id !== row.id)) }
    : { ...current, own: undefined });
  const accountKey = accounts.map(account => `${account.id}:${account.homePath ?? ""}:${account.shadowHomePath ?? ""}`).join("|");
  useEffect(() => {
    void readSignIns();
    return () => { ticket.current += 1; };
  }, [readSignIns, accountKey]);
  const rows: LoginRow[] = [OWN_LOGIN, ...accounts];
  const emailOf = (row: LoginRow) => row.id ? signIns.accounts[row.id] : signIns.own;
  const describe = (row: LoginRow, folder: string) => {
    const email = emailOf(row);
    if (!email) return folder;
    const twin = sameSignInAs(row, rows, signIns);
    return <>
      <span className="block truncate font-mono text-caption">{folder}</span>
      <span className="block truncate text-meta">
        Signed in as {email}
        {twin && <span className="text-foreground"> · Same sign-in as {twin.label}</span>}
      </span>
    </>;
  };

  const save = async (next: ProviderAccount[]) => {
    setSaving(true);
    setError(null);
    try { await onChange(next); return true; }
    catch { return false; }
    finally { setSaving(false); }
  };

  const storeKey = async (account: ProviderAccount, key: string) => {
    setSaving(true);
    setError(null);
    try {
      await saveAccountKey(harness, provider, account.id, key);
      setSavedKey(account.id);
      return true;
    } catch (caught) {
      setError(`${account.label}: ${friendlyError(caught, "Couldn't save the key. Try again.")}`);
      return false;
    } finally {
      setSaving(false);
    }
  };

  return <SettingsGroup label="Accounts" note="Use another subscription, chosen per chat">
    <SettingsRow label={OWN_LOGIN.label} description={describe(OWN_LOGIN, provider.ownLogin)} mono={!signIns.own}
      control={<span className="flex items-center gap-2">
        {provider.signIn === "cli" && <TextButton disabled={busy} ariaLabel="Sign in to your own login"
          onClick={() => startLogin(OWN_LOGIN)}>Sign in</TextButton>}
        <StatusPill>Default</StatusPill>
      </span>} />
    {accounts.map(account => keyFor === account.id && provider.key
      ? <KeyEntry key={account.id} label={`${account.label}: ${provider.key.label}`} help={provider.key.help} disabled={busy}
          onCancel={() => setKeyFor(null)}
          onSave={async key => { if (await storeKey(account, key)) setKeyFor(null); }} />
      : <SettingsRow
          key={account.id}
          label={account.label}
          description={describe(account, accountDescription(provider, account))}
          mono={!signIns.accounts[account.id]}
          saved={savedKey === account.id}
          control={<span className="flex items-center gap-1">
            {provider.signIn === "cli" && <TextButton disabled={busy} ariaLabel={`Sign in to ${account.label}`}
              onClick={() => startLogin(account)}>Sign in</TextButton>}
            {provider.key && <TextButton disabled={busy} ariaLabel={`Set ${provider.key.label} for ${account.label}`}
              onClick={() => { setSavedKey(null); setKeyFor(account.id); }}>Set key</TextButton>}
            <TextButton tone="destructive" disabled={busy} ariaLabel={`Remove ${account.label}`}
              onClick={() => void save(accounts.filter(item => item.id !== account.id))}>Remove</TextButton>
          </span>}
        />)}
    {error && <SettingsBlockRow><p role="alert" className="text-meta text-destructive">{error}</p></SettingsBlockRow>}
    {adding
      ? <AddAccountForm harness={harness} provider={provider} label={label} accounts={accounts} disabled={busy}
          onCancel={() => setAdding(false)}
          onAdd={async (account, key) => {
            if (!(await save([...accounts, account]))) return;
            setAdding(false);
            if (key) await storeKey(account, key);
            if (provider.signIn === "cli") startLogin(account);
          }} />
      : <SettingsRow
          label="Add an account"
          description={`Sign a second ${label} subscription in once, then pick it from the model picker in any chat.`}
          control={<GhostButton disabled={busy} onClick={() => setAdding(true)}>Add account</GhostButton>}
        />}
    {loginAccount && <ProviderLoginPane
      provider={harness}
      label={loginAccount.id ? `${label} · ${loginAccount.label}` : label}
      account={loginAccount.id}
      onClose={() => setLoginAccount(null)}
      onExited={async output => {
        const ok = !loginOutputFailed(output);
        // Read who it signed in as before the verdict, so the verdict names
        // the sign-in and never says "signed in" and then changes its mind.
        if (ok && !(await readSignIns())) forgetSignIn(loginAccount);
        setLoginResult({ account: loginAccount, ok });
        setLoginAccount(null);
        // A new login has limits of its own; read them now rather than at
        // the next background tick.
        if (ok) void bridgeApi.refreshProviderUsageOverviews().catch(() => undefined);
      }}
    />}
    {!loginAccount && loginResult && <SettingsBlockRow>
      <LoginVerdict
        row={loginResult.account}
        ok={loginResult.ok}
        email={emailOf(loginResult.account)}
        twin={sameSignInAs(loginResult.account, rows, signIns)}
        disabled={busy}
        onAgain={() => startLogin(loginResult.account)}
        onDone={() => setLoginResult(null)}
      />
    </SettingsBlockRow>}
  </SettingsGroup>;
}

/** How a sign-in ended: who it signed in as, and whether another row already
 *  holds that sign-in, which is how two rows end up on one subscription. */
function LoginVerdict({ row, ok, email, twin, disabled, onAgain, onDone }: {
  row: LoginRow;
  ok: boolean;
  email?: string;
  twin?: LoginRow;
  disabled?: boolean;
  onAgain: () => void;
  onDone: () => void;
}) {
  const pick = row.id ? " Pick it from the model picker in any chat." : "";
  if (!ok) return <div role="status" className="flex items-center justify-between gap-3">
    <p className="text-meta text-destructive">{row.label}'s sign-in didn't finish.</p>
    <TextButton disabled={disabled} onClick={onAgain}>Try again</TextButton>
  </div>;
  if (email && twin) return <div role="alert" className="flex items-center justify-between gap-3">
    <p className="flex gap-2 text-meta leading-relaxed text-foreground">
      <CircleAlert size={14} aria-hidden className="mt-0.5 shrink-0" />
      <span>
        {row.label} signed in as {email}, the same sign-in as {twin.label}. They share one subscription and its limits.
        To use another one, sign in again and pick the other account in your browser.
      </span>
    </p>
    <span className="flex shrink-0 items-center gap-1">
      <TextButton disabled={disabled} onClick={onAgain}>Sign in again</TextButton>
      <TextButton onClick={onDone}>Keep it</TextButton>
    </span>
  </div>;
  return <div role="status" className="flex items-center justify-between gap-3">
    <p className="text-meta text-foreground">
      {email ? `${row.label} is signed in as ${email}.` : `${row.label} is signed in.`}{pick}
    </p>
    <TextButton onClick={onDone}>Done</TextButton>
  </div>;
}

function accountDescription(provider: AccountProvider, account: ProviderAccount): string {
  if (provider.signIn === "apiKey") return "Signs in with its own API key";
  if (provider.sharedHome && account.shadowHomePath) {
    return `${account.shadowHomePath} · shares chats with ${account.homePath || "your main login"}`;
  }
  return account.homePath ?? "";
}

function KeyEntry({ label, help, disabled, onSave, onCancel }: {
  label: string;
  help: string;
  disabled?: boolean;
  onSave: (key: string) => Promise<void>;
  onCancel: () => void;
}) {
  const [key, setKey] = useState("");
  return <SettingsBlockRow label={label} description={help}>
    <div className="flex flex-wrap items-center gap-2">
      <Field label={label} type="password" value={key} disabled={disabled} mono placeholder="Paste the key" width="w-72" onChange={setKey} />
      <TextButton disabled={disabled} onClick={onCancel}>Cancel</TextButton>
      <PrimaryButton disabled={disabled || !key.trim()} onClick={() => void onSave(key.trim())}>Save key</PrimaryButton>
    </div>
  </SettingsBlockRow>;
}

function AddAccountForm({ harness, provider, label, accounts, disabled, onAdd, onCancel }: {
  harness: string;
  provider: AccountProvider;
  label: string;
  accounts: ProviderAccount[];
  disabled?: boolean;
  onAdd: (account: ProviderAccount, key: string) => Promise<void>;
  onCancel: () => void;
}) {
  const usesFolder = provider.signIn !== "apiKey";
  const [name, setName] = useState("Personal");
  const id = accountIdFromLabel(name, harness, accounts.map(account => account.id));
  const [folderEdited, setFolderEdited] = useState<string | null>(null);
  const folder = folderEdited ?? suggestedFolder(harness, id);
  // Codex can share one home's sessions and settings between logins, so a chat
  // can move to the other account and keep its thread. Others cannot.
  const [shared, setShared] = useState(true);
  const [key, setKey] = useState("");
  // A required key starts empty; say so only once the field has been used,
  // while Add stays disabled either way.
  const [keyTouched, setKeyTouched] = useState(false);

  const account: ProviderAccount = !usesFolder
    ? { id, label: name.trim() }
    : provider.sharedHome && shared
      ? { id, label: name.trim(), shadowHomePath: folder.trim() }
      : { id, label: name.trim(), homePath: folder.trim() };
  const missingKey = !!provider.key?.required && !key.trim();
  const error = (name.trim() ? null : "Give the account a name.")
    ?? (usesFolder ? folderError(folder) : null)
    ?? (missingKey && keyTouched ? `Paste the ${provider.key?.label}.` : null);
  const description = usesFolder
    ? `Each account signs in from its own folder. Your own ${label} login is not changed.`
    : `Each account signs in with its own API key. Your own ${label} login is not changed.`;

  return <SettingsBlockRow label="Add an account" description={description}>
    <div className="grid gap-3">
      <div className="flex flex-wrap items-center gap-3">
        <span className="w-36 shrink-0 text-meta text-muted-foreground">Name</span>
        <Field label="Account name" value={name} disabled={disabled} placeholder="e.g. Personal or Work" onChange={setName} />
      </div>
      {usesFolder && <div className="flex flex-wrap items-center gap-3">
        <span className="w-36 shrink-0 text-meta text-muted-foreground">{provider.variable}</span>
        <Field label="Account folder" value={folder} disabled={disabled} mono placeholder={suggestedFolder(harness, "work")} onChange={value => setFolderEdited(value)} />
      </div>}
      {provider.sharedHome && <div className="flex flex-wrap items-center gap-3">
        <span className="min-w-0 flex-1 text-meta leading-relaxed text-muted-foreground">
          <span className="block text-ui text-foreground">Share chats with your main {label}</span>
          {shared
            ? "Keeps this login separate but shares sessions and settings, so a chat can switch accounts and keep its thread."
            : `A separate ${label} home with its own sessions and settings. Switching a chat to it starts a fresh thread.`}
        </span>
        <Switch label={`Share chats with your main ${label}`} checked={shared} disabled={disabled} onChange={setShared} />
      </div>}
      {provider.key && <div className="grid gap-1.5">
        <div className="flex flex-wrap items-center gap-3">
          <span className="w-36 shrink-0 text-meta text-muted-foreground">{provider.key.required ? "API key" : "API key (optional)"}</span>
          <Field label={provider.key.label} type="password" value={key} disabled={disabled} mono placeholder="Paste the key" width="w-72" onChange={value => { setKey(value); setKeyTouched(true); }} />
        </div>
        <span className="text-caption text-muted-foreground">{provider.key.help}</span>
      </div>}
      {provider.signIn === "cli" && <p className="text-meta leading-relaxed text-muted-foreground">
        Bridge will create this folder, start {label}'s sign-in, then ask you to finish in your browser.
      </p>}
      {provider.loginNote && <span className="text-caption text-muted-foreground">{provider.loginNote}</span>}
      {error && <p role="alert" className="text-meta text-destructive">{error}</p>}
      <div className="flex items-center justify-end gap-2">
        <TextButton disabled={disabled} onClick={onCancel}>Cancel</TextButton>
        <PrimaryButton disabled={disabled || !!error || missingKey} onClick={() => void onAdd(account, key.trim())}>{provider.signIn === "cli" ? "Add & sign in" : "Add account"}</PrimaryButton>
      </div>
    </div>
  </SettingsBlockRow>;
}
