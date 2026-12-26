import {
  ArrowLeft,
  ArrowRight,
  Check,
  Database,
  Eye,
  EyeOff,
  HardDrive,
  KeyRound,
  LockKeyhole,
  Plug,
  UserRound,
} from "lucide-react";
import { type ReactNode, useEffect, useState } from "react";
import {
  databasePassword,
  defaultWorkspace,
  displayName,
  type SetupAction,
  type SetupState,
} from "../shared/model";
import { Connections } from "./connections";
import { api, errorText, initials } from "./ui";
import "./onboarding.css";

const steps = [
  {
    label: "Local database",
    title: "Welcome to Kestrel",
    icon: Database,
    description:
      "Keep your ideas, issues and project notes together in a private workspace on this Mac.",
  },
  {
    label: "Password",
    title: "Protect your database",
    icon: KeyRound,
    description:
      "Choose a password to encrypt your database and its backups. You’ll need it each time you open Kestrel.",
  },
  {
    label: "MCP clients",
    title: "Connect your AI tools",
    icon: Plug,
    description:
      "Give trusted apps access through MCP. You can also set this up later from the sidebar.",
  },
  {
    label: "Your profile",
    title: "What’s your name?",
    icon: UserRound,
    description:
      "Your name and initials appear on assignments and reviews. You can change them in My profile.",
  },
  {
    label: "Locked",
    title: "Welcome back",
    icon: LockKeyhole,
    description: "Enter your database password to unlock Kestrel on this Mac.",
  },
];
export function Onboarding({ children }: { children: ReactNode }) {
  const [state, setState] = useState<SetupState>();
  const [step, setStep] = useState(0);
  const [name, setName] = useState("");
  const [examples, setExamples] = useState(false);
  const [password, setPassword] = useState("");
  const [confirm, setConfirm] = useState("");
  const [visible, setVisible] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  function change(next: number) {
    setError("");
    setVisible(false);
    setPassword("");
    setConfirm("");
    setStep(next);
  }
  useEffect(() => {
    api<SetupState>(defaultWorkspace, "setup")
      .then((value) => {
        setState(value);
        setStep(value.stage === "unlock" ? 4 : value.stage === "profile" ? 2 : 0);
      })
      .catch((e) => setError(errorText(e)));
  }, []);
  async function save(input: SetupAction) {
    setBusy(true);
    setError("");
    try {
      const value = await api<SetupState>(defaultWorkspace, "setup", input);
      setState(value);
      change(value.stage === "profile" ? 2 : 0);
    } catch (e) {
      setError(errorText(e));
    } finally {
      setBusy(false);
    }
  }
  if (state?.stage === "ready") return children;
  if (!state)
    return (
      <div className="splash">
        {error ? (
          <>
            <span role="alert">{error}</span>
            <button className="control" onClick={() => location.reload()}>
              Retry
            </button>
          </>
        ) : (
          "Opening Kestrel…"
        )}
      </div>
    );
  const unlock = step === 4;
  const { title, description, icon: Icon } = steps[step];
  function next() {
    if (busy) return;
    if (step === 0 || step === 2) return change(step + 1);
    if (step === 3) {
      if (!displayName.safeParse(name).success) return setError("Enter a name of up to 60 characters.");
      return save({ action: "finish", name });
    }
    const result = databasePassword.safeParse(password);
    if (!result.success) return setError(result.error.issues[0].message);
    if (unlock) return save({ action: "unlock", password });
    if (confirm !== password) return setError("The passwords don’t match. Enter them again.");
    return save({ action: "create", password, examples });
  }
  return (
    <div className="setup-page">
      <div className={`setup-sheet ${unlock ? "unlock" : ""}`}>
        <div className="setup-rail">
          <div className="setup-brand">
            <img src="/kestrel.svg" width={34} height={34} alt="" />
            Kestrel
          </div>
          {!unlock && (
            <ol aria-label="Setup progress">
              {steps.slice(0, 4).map(({ label }, index) => (
                <li
                  key={label}
                  aria-current={index === step ? "step" : undefined}
                  data-done={index < step}
                >
                  <span>{index < step ? <Check size={14} /> : index + 1}</span>
                  {label}
                </li>
              ))}
            </ol>
          )}
        </div>
        <div className="setup-content" key={step}>
          <div className="setup-symbol">
            <Icon size={23} />
          </div>
          <h1>{title}</h1>
          <p>{description}</p>
          <form
            onSubmit={(e) => {
              e.preventDefault();
              next();
            }}
          >
            {step === 0 && (
              <>
                <div className="setup-location">
                  <HardDrive size={20} />
                  <div>
                    <strong>Local SQLite database</strong>
                    <code>{state.database}</code>
                  </div>
                </div>
                <label className="setup-check">
                  <input
                    type="checkbox"
                    checked={examples}
                    onChange={(e) => setExamples(e.target.checked)}
                  />
                  <span>
                    Include example issues
                    <small>Try example issues in Personal. Remove them later in Settings.</small>
                  </span>
                </label>
                <p>
                  You’ll start in Personal. When you connect a project, click <strong>Allow</strong> if
                  macOS asks to access the folder or drive you selected.
                </p>
              </>
            )}
            {(step === 1 || unlock) && (
              <>
                <label>
                  Database password
                  <span className="setup-password">
                    <input
                      type={visible ? "text" : "password"}
                      aria-label="Database password"
                      autoComplete={unlock ? "current-password" : "new-password"}
                      placeholder={unlock ? "Enter your password" : "At least 12 characters"}
                      maxLength={256}
                      value={password}
                      onChange={(e) => setPassword(e.target.value)}
                      disabled={busy}
                    />
                    <button
                      type="button"
                      aria-label={visible ? "Hide password" : "Show password"}
                      onClick={() => setVisible(!visible)}
                    >
                      {visible ? <EyeOff size={17} /> : <Eye size={17} />}
                    </button>
                  </span>
                </label>
                {!unlock && (
                  <label>
                    Confirm password
                    <input
                      type={visible ? "text" : "password"}
                      autoComplete="new-password"
                      placeholder="Repeat your password"
                      maxLength={256}
                      value={confirm}
                      onChange={(e) => setConfirm(e.target.value)}
                      disabled={busy}
                    />
                  </label>
                )}
                <p className="setup-hint">
                  <LockKeyhole size={15} />
                  {unlock
                    ? "Quit Kestrel to lock your database again."
                    : "Save this password somewhere safe. Kestrel can’t recover it."}
                </p>
              </>
            )}
            {step === 2 && <Connections initial={state} changed={setState} pending={setBusy} />}
            {step === 3 && (
              <>
                <label>
                  Display name
                  <span className="setup-name">
                    <span aria-hidden="true">{initials(name) || <UserRound size={18} />}</span>
                    <input
                      autoComplete="name"
                      maxLength={60}
                      value={name}
                      placeholder="Your name"
                      onChange={(e) => setName(e.target.value)}
                      disabled={busy}
                    />
                  </span>
                </label>
                <p className="setup-hint">
                  <LockKeyhole size={15} />
                  Database encrypted · MCP {state.enabled ? "enabled" : "off"}
                </p>
              </>
            )}
            {error && <p role="alert">{error}</p>}
            <div className="setup-actions">
              {(step === 1 || step === 3) && (
                <button type="button" disabled={busy} onClick={() => change(step - 1)}>
                  <ArrowLeft size={16} />
                  Back
                </button>
              )}
              <button className="primary push" type="submit" disabled={busy}>
                {busy
                  ? "Please wait…"
                  : [
                      "Continue",
                      "Create database",
                      state.enabled ? "Continue" : "Skip for now",
                      "Launch Kestrel",
                      "Unlock Kestrel",
                    ][step]}
                <ArrowRight />
              </button>
            </div>
          </form>
        </div>
      </div>
    </div>
  );
}
