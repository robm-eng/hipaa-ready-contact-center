"use client";
import CallerScript from "./CallerScript";
import Dialog from "./Dialog";
import ProblemList from "./ProblemList";
import {
  KEEP_NOTE,
  changeSentences,
  formatDateTime,
  nextVersion,
  phoneNumberLabel,
  versionMeta,
} from "./model.mjs";

function ErrorBlock({ error }) {
  if (!error) return null;
  return (
    <div className="menu-dialog-error" role="alert">
      {error.message ? <p className="menu-problem">{error.message}</p> : null}
      <ProblemList problems={error.problems || []} />
    </div>
  );
}

function ChangeList({ before, after, lines, emptyText }) {
  const changes = changeSentences(before, after, lines);
  if (!changes.length) return <p>{emptyText}</p>;
  return (
    <ul className="menu-changes">
      {changes.map((line, index) => (
        <li key={index}>{line}</li>
      ))}
    </ul>
  );
}

export function PublishDialog({
  number,
  content,
  lines,
  dirty,
  busy,
  error,
  onCancel,
  onConfirm,
}) {
  const version = nextVersion(number);
  return (
    <Dialog
      title="Publish this menu?"
      onClose={busy ? undefined : onCancel}
      actions={
        <>
          <button type="button" onClick={onCancel} disabled={Boolean(busy)}>
            Cancel
          </button>
          <button
            type="button"
            className="primary"
            onClick={onConfirm}
            disabled={Boolean(busy)}
          >
            {busy === "publish" ? "Publishing…" : `Publish version ${version}`}
          </button>
        </>
      }
    >
      <p>This changes what new callers hear on {phoneNumberLabel(number)}.</p>
      <ChangeList
        before={number?.live?.content}
        after={content}
        lines={lines}
        emptyText="This is the same menu as the live one."
      />
      <p>{KEEP_NOTE}</p>
      {dirty ? <p className="quiet">Your draft is saved first.</p> : null}
      <ErrorBlock error={error} />
    </Dialog>
  );
}

export function PutBackDialog({
  number,
  version,
  lines,
  busy,
  error,
  onCancel,
  onConfirm,
}) {
  return (
    <Dialog
      title={`Put back version ${version.version}?`}
      onClose={busy ? undefined : onCancel}
      actions={
        <>
          <button type="button" onClick={onCancel} disabled={Boolean(busy)}>
            Cancel
          </button>
          <button
            type="button"
            className="primary"
            onClick={onConfirm}
            disabled={Boolean(busy)}
          >
            {busy === "putBack" ? "Putting back…" : `Put back version ${version.version}`}
          </button>
        </>
      }
    >
      <p>
        Version {version.version} would be saved as a new version for new callers on{" "}
        {phoneNumberLabel(number)}.
      </p>
      <ChangeList
        before={number?.live?.content}
        after={version?.content}
        lines={lines}
        emptyText="This version has the same menu as the live one."
      />
      <p>{KEEP_NOTE}</p>
      <ErrorBlock error={error} />
    </Dialog>
  );
}

export function ViewDialog({ version, lines, onClose }) {
  return (
    <Dialog
      title={`Version ${version.version}`}
      onClose={onClose}
      actions={
        <button type="button" onClick={onClose}>
          Close
        </button>
      }
    >
      <p className="quiet menu-version-view-meta">
        {versionMeta(version)}
        {version.at ? ` · ${formatDateTime(version.at)}` : ""}
      </p>
      <CallerScript content={version.content} lines={lines} />
    </Dialog>
  );
}
