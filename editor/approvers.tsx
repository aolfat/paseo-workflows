import { useEffect, useId, useRef, useState } from "react";
import { directoryResult, type DirectoryResult, type Person } from "../shared/people";
import { approverEmails, type CheckpointStep, type Step } from "../shared/workflow";

const empty: string[] = [];
const embedded = window.parent !== window;

function PersonLabel({ email, person }: { email: string; person?: Person }) {
  const [failed, setFailed] = useState<string>();
  const name = person?.name || email;
  return <>
    {person?.avatar && failed !== person.avatar
      ? <img className="person-avatar" src={person.avatar} alt="" referrerPolicy="no-referrer" onError={() => setFailed(person.avatar)} />
      : <span className="person-avatar" aria-hidden>{name.slice(0, 1).toUpperCase()}</span>}
    <span className="person-name">{name}{name !== email && <small>{email}</small>}</span>
  </>;
}

export function ApproversField({ step, update }: { step: CheckpointStep; update: (step: Step, group?: HTMLElement) => void }) {
  const selected = step.approvers ?? empty;
  const [text, setText] = useState<string>();
  const [query, setQuery] = useState("");
  const [active, setActive] = useState(-1);
  const [directory, setDirectory] = useState<DirectoryResult>();
  const [status, setStatus] = useState<"idle" | "loading" | "ready" | "error">("idle");
  const search = useRef<HTMLInputElement>(null);
  const listId = useId();
  const term = query.trim();

  useEffect(() => {
    if (!embedded || (!term && !selected.length)) {
      setStatus("idle");
      return;
    }
    setStatus("loading");
    const requestId = crypto.randomUUID();
    function receive({ source, data }: MessageEvent) {
      if (source !== window.parent || data?.type !== "approvers.result" || data.requestId !== requestId) return;
      clearTimeout(timeout);
      const parsed = directoryResult.safeParse(data.result);
      if (data.error || !parsed.success) {
        setStatus("error");
        return;
      }
      setDirectory(parsed.data);
      setStatus("ready");
    }
    window.addEventListener("message", receive);
    const timer = window.setTimeout(() => window.parent.postMessage({
      type: "approvers.search", requestId, query: term, selected,
    }, "*"), 200);
    const timeout = window.setTimeout(() => setStatus("error"), 15000);
    return () => {
      clearTimeout(timer);
      clearTimeout(timeout);
      window.removeEventListener("message", receive);
    };
  }, [term, selected]);

  const people = new Map(directory?.selected.map((person) => [person.email.toLowerCase(), person]));
  const matches = term && status === "ready" ? directory?.matches ?? [] : [];
  function change(approvers: string[], group?: HTMLElement) {
    update({ ...step, approvers: approvers.length ? approvers : undefined,
      requireEveryone: approvers.length ? step.requireEveryone : undefined }, group);
  }
  function add(person: Person) {
    setQuery("");
    setActive(-1);
    setDirectory({ matches: [], more: false, selected: [...people.values(), person] });
    change([...selected, person.email]);
    search.current?.focus();
  }
  function highlight(index: number) {
    setActive(index);
    document.getElementById(`${listId}-${index}`)?.scrollIntoView({ block: "nearest" });
  }
  return <>
    <div className="people-picker">
      {embedded && <label className="field">Ask in Slack
        <input ref={search} role="combobox" aria-autocomplete="list" autoComplete="off" maxLength={254}
          placeholder="Search by name or email" value={query} aria-expanded={matches.length > 0}
          aria-controls={matches.length ? listId : undefined}
          aria-activedescendant={matches[active] ? `${listId}-${active}` : undefined}
          onChange={(event) => {
            setQuery(event.target.value);
            if (event.target.value.trim() !== term) setStatus("loading");
            setActive(-1);
          }}
          onKeyDown={(event) => {
            if (event.key === "Escape") {
              event.stopPropagation();
              setQuery("");
              setActive(-1);
            }
            if (!matches.length) return;
            if (event.key === "ArrowDown" || event.key === "ArrowUp") {
              event.preventDefault();
              highlight(event.key === "ArrowDown" ? (active + 1) % matches.length : active <= 0 ? matches.length - 1 : active - 1);
            }
            if (event.key === "Enter" && !event.nativeEvent.isComposing && (matches[active] || matches.length === 1)) {
              event.preventDefault();
              add(matches[active] ?? matches[0]);
            }
          }} />
      </label>}
      {status === "error" && <p className="help" role="status">People search is unavailable. Enter emails manually below.</p>}
      {term && status === "loading" && <p className="help" role="status">Searching Slack…</p>}
      {term && status === "ready" && !matches.length && <p className="help" role="status">No other matches. Try a different name or enter an email manually.</p>}
      {matches.length > 0 && <div className="people-results" role="listbox" aria-label="Slack members" id={listId}>
        {matches.map((person, i) => <button type="button" role="option" key={person.email} id={`${listId}-${i}`}
          aria-selected={i === active} tabIndex={-1} onMouseDown={(e) => e.preventDefault()} onClick={() => add(person)}>
          <PersonLabel email={person.email} person={person} />
        </button>)}
        {directory?.more && <p className="help">Type more to narrow the results.</p>}
      </div>}
      {!!selected.length && <div className="people-selected" aria-label="Selected approvers" role="list">
        {selected.map((email, index) => <div key={`${index}-${email}`} role="listitem">
          <PersonLabel email={email} person={people.get(email.toLowerCase())} />
          <button type="button" className="icon-button" aria-label={`Remove ${email}`}
            onClick={() => change(selected.filter((_, i) => i !== index))}>×</button>
        </div>)}
      </div>}
      <details open={!embedded || undefined}>
        <summary>{embedded ? "Enter emails manually" : "Ask in Slack"}</summary>
        <label className="field">Approver emails
          <textarea rows={2} value={text ?? selected.join(", ")} placeholder="ada@example.com, bob@example.com"
            onBlur={() => setText(undefined)} onChange={(event) => {
              setText(event.target.value);
              change(approverEmails(event.target.value), event.currentTarget);
            }} />
        </label>
        <p className="help">Separate addresses with commas. Leave blank to approve in Paseo only.</p>
      </details>
    </div>
    <label className="switch"><input type="checkbox" checked={step.requireEveryone ?? false}
      disabled={!step.requireEveryone && (!selected.length || Boolean(step.inputSchema))}
      onChange={(event) => update({ ...step, requireEveryone: event.target.checked || undefined }, event.currentTarget)} />
      Require everyone{selected.length > 0 && ` (${selected.length})`}</label>
    {step.requireEveryone && <p className="help">Everyone must approve in Slack. One decline takes the Decline path.</p>}
  </>;
}
