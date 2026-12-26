"use client";
import { useEffect, useMemo, useRef, useState } from "react";
import { canUseButton } from "../../lib/access.mjs";
import { checkMenu } from "../../lib/menus.mjs";
import { loadMenuData } from "./api.mjs";
import { PublishDialog, PutBackDialog, ViewDialog } from "./Dialogs";
import { Portal } from "./Dialog";
import MenuPage from "./MenuPage";
import { sameContent, savedContent, workingContent } from "./model.mjs";
import useMenuActions from "./useMenuActions";
import "./menu.css";

function LoadingSection({ children }) {
  return (
    <section className="section menu-section" aria-labelledby="phone-menu-title">
      <div className="between section-head menu-head">
        <div className="menu-heading">
          <h2 id="phone-menu-title">Phone menu</h2>
        </div>
      </div>
      {children}
    </section>
  );
}

function checkResult(content, lines) {
  if (!content) return { problems: [], warnings: [] };
  try {
    const result = checkMenu(content, { lines });
    return {
      problems: Array.isArray(result?.problems) ? result.problems : [],
      warnings: Array.isArray(result?.warnings) ? result.warnings : [],
    };
  } catch (err) {
    return {
      problems: [
        {
          code: "check_failed",
          key: null,
          message: String(err?.message || "Could not check the menu."),
        },
      ],
      warnings: [],
    };
  }
}

function PhoneMenuInner({ dirtyRef, canChange }) {
  const [data, setData] = useState(null);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState("");
  const [reloadCount, setReloadCount] = useState(0);
  const [selectedNumber, setSelectedNumber] = useState("");
  const selectedRef = useRef("");
  const [content, setContent] = useState(null);
  const [selectedIndex, setSelectedIndex] = useState(-1);

  useEffect(() => {
    let alive = true;
    setLoading(true);
    setLoadError("");
    loadMenuData()
      .then((res) => {
        if (!alive) return;
        const lines = Array.isArray(res?.lines) ? res.lines : [];
        const numbers = Array.isArray(res?.numbers) ? res.numbers : [];
        setData({ canEdit: Boolean(res?.canEdit), lines, numbers });
        const pick = numbers.some((item) => item.number === selectedRef.current)
          ? selectedRef.current
          : numbers[0]?.number ?? "";
        selectedRef.current = pick;
        setSelectedNumber(pick);
        const found = numbers.find((item) => item.number === pick) || null;
        setContent(found ? workingContent(found) : null);
        setSelectedIndex(-1);
        setLoading(false);
      })
      .catch((err) => {
        if (!alive) return;
        setLoading(false);
        setLoadError(String(err?.message || "Could not load the phone menu."));
      });
    return () => {
      alive = false;
    };
  }, [reloadCount, canChange]);

  const number = useMemo(
    () => data?.numbers.find((item) => item.number === selectedNumber) || null,
    [data, selectedNumber],
  );
  const lines = data?.lines ?? [];
  const canEdit = Boolean(data?.canEdit) && canChange;
  const checks = useMemo(() => checkResult(content, lines), [content, lines]);
  const dirty = Boolean(number && content && !sameContent(content, savedContent(number)));

  useEffect(() => {
    if (!dirty) return;
    if (dirtyRef) dirtyRef.current = true;
    const warn = (event) => {
      event.preventDefault();
      event.returnValue = "";
    };
    window.addEventListener("beforeunload", warn);
    return () => {
      window.removeEventListener("beforeunload", warn);
      if (dirtyRef) dirtyRef.current = false;
    };
  }, [dirty, dirtyRef]);

  function applyNumber(updated) {
    setData((current) =>
      current
        ? {
            ...current,
            numbers: current.numbers.map((item) =>
              item.number === updated.number ? updated : item,
            ),
          }
        : current,
    );
  }

  const actions = useMenuActions({
    number,
    content,
    canEdit,
    applyNumber,
    setContent,
    setSelectedIndex,
    reloadData: () => setReloadCount((count) => count + 1),
  });

  function changeContent(next) {
    setContent(next);
    actions.editStarted();
  }

  function chooseNumber(nextNumber) {
    if (!data || nextNumber === selectedNumber) return;
    if (dirty && !window.confirm("Discard unsaved changes to this menu?")) return;
    const target = data.numbers.find((item) => item.number === nextNumber) || null;
    selectedRef.current = nextNumber;
    setSelectedNumber(nextNumber);
    setContent(target ? workingContent(target) : null);
    setSelectedIndex(-1);
    actions.resetForNumber();
  }

  if (loading) {
    return (
      <LoadingSection>
        <p role="status">Loading phone menu…</p>
      </LoadingSection>
    );
  }
  if (loadError) {
    return (
      <LoadingSection>
        <div className="menu-notice menu-error" role="alert">
          <p>{loadError}</p>
          <button type="button" onClick={actions.reload}>
            Try again
          </button>
        </div>
      </LoadingSection>
    );
  }
  if (!data?.numbers?.length || !number || !content) {
    return (
      <LoadingSection>
        <p className="quiet">No phone numbers are set up yet. Add a number before building its menu.</p>
      </LoadingSection>
    );
  }

  return (
    <>
      <MenuPage
        number={number}
        numbers={data.numbers}
        lines={lines}
        canEdit={canEdit}
        content={content}
        checks={checks}
        dirty={dirty}
        busy={actions.busy}
        status={actions.status}
        conflict={actions.conflict}
        actionError={actions.actionError}
        putBackStopped={actions.putBackStopped}
        selectedIndex={selectedIndex}
        onSelectNumber={chooseNumber}
        onSelectKey={setSelectedIndex}
        onChange={changeContent}
        onSaveDraft={actions.saveDraft}
        onDiscardDraft={actions.discardDraft}
        onPublish={actions.openPublish}
        onReload={actions.reload}
        onPutBack={actions.openPutBack}
        onView={actions.openView}
        onCloseStopped={actions.closeStopped}
      />
      {actions.dialog?.type === "publish" ? (
        <Portal>
          <PublishDialog
            number={number}
            content={content}
            lines={lines}
            dirty={dirty}
            busy={actions.busy}
            error={actions.dialogError}
            onCancel={actions.closeDialog}
            onConfirm={actions.confirmPublish}
          />
        </Portal>
      ) : null}
      {actions.dialog?.type === "putBack" ? (
        <Portal>
          <PutBackDialog
            number={number}
            version={actions.dialog.version}
            lines={lines}
            busy={actions.busy}
            error={actions.dialogError}
            onCancel={actions.closeDialog}
            onConfirm={() => actions.confirmPutBack(actions.dialog.version)}
          />
        </Portal>
      ) : null}
      {actions.dialog?.type === "view" ? (
        <Portal>
          <ViewDialog
            version={actions.dialog.version}
            lines={lines}
            onClose={actions.closeDialog}
          />
        </Portal>
      ) : null}
    </>
  );
}

export default function PhoneMenu({ access, dirtyRef }) {
  if (!access) return null;
  const allowed = (button) => canUseButton(access.permissions, button);
  if (!allowed("menuView")) return null;
  return <PhoneMenuInner dirtyRef={dirtyRef} canChange={allowed("menuEdit")} />;
}
