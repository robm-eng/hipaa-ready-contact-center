"use client";
import { useState } from "react";
import { menuAction } from "./api.mjs";
import { workingContent } from "./model.mjs";

export default function useMenuActions({
  number,
  content,
  canEdit,
  applyNumber,
  setContent,
  setSelectedIndex,
  reloadData,
}) {
  const [busy, setBusy] = useState("");
  const [status, setStatus] = useState("");
  const [actionError, setActionError] = useState(null);
  const [conflict, setConflict] = useState("");
  const [dialog, setDialog] = useState(null);
  const [dialogError, setDialogError] = useState(null);
  const [putBackStopped, setPutBackStopped] = useState(null);

  function resetForNumber() {
    setStatus("");
    setActionError(null);
    setConflict("");
    setDialog(null);
    setDialogError(null);
    setPutBackStopped(null);
  }

  function reload() {
    resetForNumber();
    reloadData?.();
  }

  function editStarted() {
    setStatus("");
    setActionError(null);
  }

  function handleError(err, kind, extra = {}) {
    const message = String(err?.message || "Try again.");
    const problems = Array.isArray(err?.problems) ? err.problems : [];
    if (Number(err?.status) === 409) {
      setDialog(null);
      setDialogError(null);
      setConflict(message || "Someone else changed this menu. Reload to see it.");
      setActionError(null);
      setStatus("");
      return;
    }
    if (Number(err?.status) === 400) {
      if (kind === "publish") {
        setDialogError({ message, problems });
        return;
      }
      if (kind === "putBack") {
        setDialog(null);
        setDialogError(null);
        setActionError(null);
        setPutBackStopped({ version: extra.version, message, problems });
        setStatus("");
        return;
      }
      setDialogError(null);
      setActionError({ message, problems });
      setStatus("");
      return;
    }
    if (kind === "publish") {
      setDialogError({ message, problems: [] });
      return;
    }
    setDialog(null);
    setDialogError(null);
    setActionError({
      message:
        kind === "putBack"
          ? `Put back did not run. ${message} Nothing changed.`
          : message,
      problems: [],
    });
    setStatus("");
  }

  function failedDraft(err, verb) {
    if (Number(err?.status) === 409) {
      handleError(err, "draft");
      return;
    }
    const problems = Array.isArray(err?.problems) ? err.problems : [];
    const detail = String(err?.message || "").trim();
    setActionError({
      message: [`Could not ${verb} the draft.`, detail].filter(Boolean).join(" "),
      problems,
    });
    setStatus("");
  }

  async function saveDraft() {
    if (!canEdit || !number || !content || busy) return;
    setBusy("save");
    setStatus("");
    setActionError(null);
    try {
      const res = await menuAction({
        action: "saveDraft",
        number: number.number,
        rev: number.rev,
        content,
      });
      applyNumber(res.number);
      setConflict("");
      setStatus("Draft saved.");
    } catch (err) {
      failedDraft(err, "save");
    } finally {
      setBusy("");
    }
  }

  async function discardDraft() {
    if (!canEdit || !number || busy) return;
    setBusy("discard");
    setStatus("");
    setActionError(null);
    try {
      if (number.draft) {
        const res = await menuAction({
          action: "discardDraft",
          number: number.number,
          rev: number.rev,
        });
        applyNumber(res.number);
        setContent(workingContent(res.number));
      } else {
        setContent(workingContent(number));
      }
      setSelectedIndex(-1);
      setConflict("");
      setPutBackStopped(null);
      setStatus("Draft discarded.");
    } catch (err) {
      failedDraft(err, "discard");
    } finally {
      setBusy("");
    }
  }

  function openPublish() {
    if (!canEdit || !number || !content || busy) return;
    setDialogError(null);
    setDialog({ type: "publish" });
  }

  async function confirmPublish() {
    if (!canEdit || !number || !content || busy) return;
    setBusy("publish");
    setDialogError(null);
    setStatus("");
    setActionError(null);
    try {
      const saved = await menuAction({
        action: "saveDraft",
        number: number.number,
        rev: number.rev,
        content,
      });
      applyNumber(saved.number);
      const published = await menuAction({
        action: "publish",
        number: saved.number.number,
        rev: saved.number.rev,
      });
      applyNumber(published.number);
      setContent(workingContent(published.number));
      setSelectedIndex(-1);
      setConflict("");
      setPutBackStopped(null);
      setDialog(null);
      const version = published.number.live?.version;
      setStatus(
        version != null
          ? `Version ${version} is live. New callers hear it now.`
          : "Published. New callers hear it now.",
      );
    } catch (err) {
      handleError(err, "publish");
    } finally {
      setBusy("");
    }
  }

  function openPutBack(version) {
    if (!canEdit || busy) return;
    setDialogError(null);
    setPutBackStopped(null);
    setDialog({ type: "putBack", version });
  }

  async function confirmPutBack(sourceVersion) {
    if (!canEdit || !number || busy) return;
    setBusy("putBack");
    setDialogError(null);
    setStatus("");
    setActionError(null);
    try {
      const res = await menuAction({
        action: "putBack",
        number: number.number,
        rev: number.rev,
        version: sourceVersion.version,
      });
      applyNumber(res.number);
      setContent(workingContent(res.number));
      setSelectedIndex(-1);
      setConflict("");
      setPutBackStopped(null);
      setDialog(null);
      const liveVersion = res.number.live?.version;
      setStatus(
        liveVersion != null
          ? `Version ${liveVersion} is live. New callers hear it now.`
          : "Published. New callers hear it now.",
      );
    } catch (err) {
      handleError(err, "putBack", { version: sourceVersion.version });
    } finally {
      setBusy("");
    }
  }

  return {
    busy,
    status,
    actionError,
    conflict,
    dialog,
    dialogError,
    putBackStopped,
    resetForNumber,
    reload,
    editStarted,
    saveDraft,
    discardDraft,
    openPublish,
    confirmPublish,
    openPutBack,
    confirmPutBack,
    openView: (version) => setDialog({ type: "view", version }),
    closeDialog: () => {
      setDialog(null);
      setDialogError(null);
    },
    closeStopped: () => setPutBackStopped(null),
  };
}
