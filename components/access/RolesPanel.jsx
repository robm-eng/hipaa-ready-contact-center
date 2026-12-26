"use client";
import { Fragment, useEffect, useRef, useState } from "react";
import {
  NON_CHOICE_PERMISSIONS,
  PERMISSION_CHOICES,
  ROLES_ADMIN_NOTE,
  ROLE_STALE_MESSAGE,
  STARTING_ROLES,
  activePeopleForRole,
  checkedChoiceKeys,
  choiceGroups,
  permissionsFromChoices,
  roleChangeNotice,
  roleSummary,
  roleUseSummary,
  toggleChoice,
  toggleChoiceNote,
} from "../../lib/roles.mjs";
import "./access.css";

const STARTING_BY_ID = new Map(STARTING_ROLES.map((role) => [role.id, role]));
const STARTING_IDS = new Set(STARTING_ROLES.map((role) => role.id));

function roleList(roles) {
  return Array.isArray(roles) && roles.length > 0 ? roles : [...STARTING_ROLES];
}

function choiceList(choices) {
  return Array.isArray(choices) && choices.length > 0 ? choices : PERMISSION_CHOICES;
}

function preserveForRole(role) {
  if (!role || !STARTING_IDS.has(role.id)) return [];
  return (Array.isArray(role.permissions) ? role.permissions : []).filter((name) =>
    NON_CHOICE_PERMISSIONS.has(name),
  );
}

function differsFromStart(role) {
  const start = STARTING_BY_ID.get(role?.id);
  if (!start) return false;
  if ((role.name || "") !== start.name) return true;
  const current = [...(Array.isArray(role.permissions) ? role.permissions : [])].sort();
  const original = [...start.permissions].sort();
  return (
    current.length !== original.length ||
    current.some((name, index) => name !== original[index])
  );
}

function displayName(person) {
  return person?.display_name || person?.username || person?.id || "";
}

async function callRoles(method, body) {
  const init = { method };
  if (body) {
    init.headers = { "content-type": "application/json" };
    init.body = JSON.stringify(body);
  }
  const response = await fetch("/api/roles", init);
  let data = {};
  try {
    data = await response.json();
  } catch {
    data = {};
  }
  return { response, data };
}

function RoleChoices({ choices, selected, onToggle }) {
  const groups = choiceGroups(choices);
  return (
    <div className="access-role-choices-wrap">
      {groups.map((group) => (
        <fieldset className="access-role-group" key={group.name}>
          <legend>{group.name}</legend>
          <div className="access-role-choices">
            {group.choices.map((choice) => (
              <label className="check" key={choice.key}>
                <input
                  type="checkbox"
                  checked={selected.includes(choice.key)}
                  onChange={() => onToggle(choice.key)}
                />
                <span>{choice.label}</span>
              </label>
            ))}
          </div>
        </fieldset>
      ))}
    </div>
  );
}

export default function RolesPanel({ onSignedOut }) {
  const [roles, setRoles] = useState(() => [...STARTING_ROLES]);
  const [choices, setChoices] = useState(() => PERMISSION_CHOICES);
  const [people, setPeople] = useState([]);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState("");
  const [status, setStatus] = useState("");
  const [pageError, setPageError] = useState("");
  const [pageStale, setPageStale] = useState(false);
  const [busy, setBusy] = useState("");

  const [addOpen, setAddOpen] = useState(false);
  const [addName, setAddName] = useState("");
  const [addStart, setAddStart] = useState("");
  const [addSelected, setAddSelected] = useState([]);
  const [addNote, setAddNote] = useState("");
  const [addError, setAddError] = useState("");

  const [edit, setEdit] = useState(null);
  const [editFocus, setEditFocus] = useState(0);
  const [deleteConfirm, setDeleteConfirm] = useState(null);

  const addButtonRef = useRef(null);
  const addNameRef = useRef(null);
  const editNameRef = useRef(null);
  const headingRef = useRef(null);
  const changeButtonRefs = useRef(new Map());
  const deleteButtonRefs = useRef(new Map());

  function noteAuthError(response, data) {
    if (response.status === 401 && typeof onSignedOut === "function") onSignedOut(data);
  }

  function applyData(data) {
    if (Array.isArray(data.roles) && data.roles.length > 0) {
      setRoles(data.roles);
      if (typeof window !== "undefined") {
        window.dispatchEvent(
          new CustomEvent("aie:roles-changed", { detail: { roles: data.roles } }),
        );
      }
    }
    if (Array.isArray(data.permission_choices) && data.permission_choices.length > 0) {
      setChoices(data.permission_choices);
    }
    if (Array.isArray(data.people)) setPeople(data.people);
  }

  async function fetchRoles() {
    const { response, data } = await callRoles("GET");
    if (!response.ok) {
      noteAuthError(response, data);
      throw new Error(data.error || "Could not load roles. Try again.");
    }
    applyData(data);
    return data;
  }

  async function loadRoles() {
    setLoading(true);
    setLoadError("");
    try {
      await fetchRoles();
    } catch (failure) {
      setLoadError(
        failure instanceof Error && failure.message
          ? failure.message
          : "Could not load roles. Try again.",
      );
    } finally {
      setLoading(false);
    }
  }

  useEffect(() => {
    loadRoles();
    // Load once when the panel opens.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  useEffect(() => {
    if (addOpen) addNameRef.current?.focus();
  }, [addOpen]);

  useEffect(() => {
    if (edit && editFocus > 0) editNameRef.current?.focus();
    // Focus the name field after opening or loading the form fresh.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [editFocus]);

  function clearMessages() {
    setStatus("");
    setPageError("");
    setPageStale(false);
  }

  function resetAdd() {
    setAddName("");
    setAddStart("");
    setAddSelected([]);
    setAddNote("");
    setAddError("");
  }

  function openAdd() {
    clearMessages();
    setEdit(null);
    setDeleteConfirm(null);
    resetAdd();
    setAddOpen(true);
  }

  function closeAdd() {
    setAddOpen(false);
    resetAdd();
    addButtonRef.current?.focus();
  }

  function toggleAdd(key) {
    const result = toggleChoice(addSelected, key, choices);
    setAddSelected(result.selected);
    setAddNote(toggleChoiceNote(result, key, choices));
    setAddError("");
  }

  function startAddFrom(value) {
    setAddStart(value);
    setAddNote("");
    const template = roles.find((role) => role.id === value);
    setAddSelected(template ? checkedChoiceKeys(template.permissions, choices) : []);
    setAddError("");
  }

  async function saveAdd(event) {
    event.preventDefault();
    setAddError("");
    clearMessages();
    const name = addName.trim();
    if (!name) {
      setAddError("Enter a name for the role.");
      addNameRef.current?.focus();
      return;
    }
    setBusy("add");
    try {
      const { response, data } = await callRoles("POST", {
        kind: "create",
        name,
        permissions: permissionsFromChoices(addSelected, { choices }),
      });
      if (!response.ok) {
        noteAuthError(response, data);
        setAddError(data.error || "Could not save the role. Try again.");
        return;
      }
      applyData(data);
      const savedName = data.role?.name || name;
      setAddOpen(false);
      resetAdd();
      setStatus(`Added role ${savedName}.`);
      addButtonRef.current?.focus();
    } catch {
      setAddError("Could not save the role. Try again.");
    } finally {
      setBusy("");
    }
  }

  function openEdit(role) {
    clearMessages();
    setAddOpen(false);
    setDeleteConfirm(null);
    setAddError("");
    setEdit({
      id: role.id,
      name: role.name || "",
      selected: checkedChoiceKeys(role.permissions, choices),
      note: "",
      error: "",
      stale: false,
      version: Number(role.version ?? 0),
    });
    setEditFocus((n) => n + 1);
  }

  function cancelEdit() {
    const id = edit?.id;
    setEdit(null);
    if (id) changeButtonRefs.current.get(id)?.focus();
  }

  function toggleEdit(key) {
    setEdit((current) => {
      if (!current) return current;
      const result = toggleChoice(current.selected, key, choices);
      return {
        ...current,
        selected: result.selected,
        note: toggleChoiceNote(result, key, choices),
        error: "",
      };
    });
  }

  async function reloadEdit() {
    if (!edit) return;
    setBusy("reload");
    try {
      const data = await fetchRoles();
      const freshRoles = roleList(data.roles);
      const freshChoices = choiceList(data.permission_choices);
      const fresh = freshRoles.find((role) => role.id === edit.id);
      if (!fresh) {
        setEdit(null);
        setStatus("That role is no longer there.");
        return;
      }
      setEdit({
        id: fresh.id,
        name: fresh.name || "",
          selected: checkedChoiceKeys(fresh.permissions, freshChoices),
        note: "",
        error: "",
        stale: false,
        version: Number(fresh.version ?? 0),
      });
      setEditFocus((n) => n + 1);
      setStatus("Loaded the latest role.");
    } catch (failure) {
      setEdit((current) => ({
        ...current,
        error:
          failure instanceof Error && failure.message
            ? failure.message
            : "Could not load roles. Try again.",
      }));
    } finally {
      setBusy("");
    }
  }

  async function saveEdit(event) {
    event.preventDefault();
    if (!edit || edit.stale) return;
    const role = roles.find((item) => item.id === edit.id);
    const name = edit.name.trim();
    if (!name) {
      setEdit({ ...edit, error: "Enter a name for the role." });
      editNameRef.current?.focus();
      return;
    }
    setBusy(`change:${edit.id}`);
    clearMessages();
    try {
      const { response, data } = await callRoles("POST", {
        kind: "change",
        role_id: edit.id,
        name,
        permissions: permissionsFromChoices(edit.selected, {
          choices,
          preserve: preserveForRole(role),
        }),
        target_version: edit.version,
      });
      if (!response.ok) {
        noteAuthError(response, data);
        if (data.code === "CHANGE_STALE") {
          setEdit((current) => (current ? { ...current, error: "", stale: true } : current));
          return;
        }
        setEdit((current) =>
          current
            ? { ...current, error: data.error || "Could not save the role. Try again." }
            : current,
        );
        return;
      }
      applyData(data);
      const savedName = data.role?.name || name;
      const id = edit.id;
      setEdit(null);
      setStatus(`Saved role ${savedName}.`);
      changeButtonRefs.current.get(id)?.focus();
    } catch {
      setEdit((current) =>
        current ? { ...current, error: "Could not save the role. Try again." } : current,
      );
    } finally {
      setBusy("");
    }
  }

  async function putBackRole(role) {
    clearMessages();
    setBusy(`putback:${role.id}`);
    try {
      const { response, data } = await callRoles("POST", {
        kind: "put_back",
        role_id: role.id,
        target_version: Number(role.version ?? 0),
      });
      if (!response.ok) {
        noteAuthError(response, data);
        if (data.code === "CHANGE_STALE") {
          setPageStale(true);
          return;
        }
        setPageError(data.error || "Could not put the role back. Try again.");
        return;
      }
      applyData(data);
      setDeleteConfirm(null);
      if (edit?.id === role.id) setEdit(null);
      setStatus(`Put ${data.role?.name || role.name} back to its starting permissions.`);
    } catch {
      setPageError("Could not put the role back. Try again.");
    } finally {
      setBusy("");
    }
  }

  async function reloadPage() {
    setBusy("reload");
    try {
      await fetchRoles();
      setPageStale(false);
      setPageError("");
      setStatus("Loaded the latest roles.");
    } catch (failure) {
      setPageError(
        failure instanceof Error && failure.message
          ? failure.message
          : "Could not load roles. Try again.",
      );
    } finally {
      setBusy("");
    }
  }

  function startDelete(role) {
    clearMessages();
    setAddOpen(false);
    resetAdd();
    setEdit(null);
    setDeleteConfirm({ id: role.id, error: "", refusedNames: [] });
  }

  function cancelDelete(roleId) {
    setDeleteConfirm(null);
    deleteButtonRefs.current.get(roleId)?.focus();
  }

  function goToPeople() {
    setDeleteConfirm(null);
    if (typeof window === "undefined") return;
    window.location.hash = "#setup/people";
    const focusHeading = (tries = 0) => {
      const section = document.getElementById("access-people");
      const heading = section?.querySelector("h2");
      if (heading) {
        if (typeof section.scrollIntoView === "function") {
          section.scrollIntoView({ block: "start" });
        }
        heading.setAttribute("tabindex", "-1");
        heading.focus({ preventScroll: true });
      } else if (tries < 40) {
        setTimeout(() => focusHeading(tries + 1), 25);
      }
    };
    focusHeading();
  }

  async function deleteRole(role) {
    setBusy(`delete:${role.id}`);
    setDeleteConfirm((current) =>
      current && current.id === role.id ? { ...current, error: "" } : current,
    );
    try {
      const { response, data } = await callRoles("POST", {
        kind: "delete",
        role_id: role.id,
        target_version: Number(role.version ?? 0),
      });
      if (!response.ok) {
        noteAuthError(response, data);
        if (data.code === "ROLE_IN_USE") {
          setDeleteConfirm({
            id: role.id,
            error: data.error || "This role is still assigned to active people. Give them another role first.",
            refusedNames: Array.isArray(data.people) ? data.people : [],
          });
          return;
        }
        if (data.code === "CHANGE_STALE") {
          setDeleteConfirm(null);
          setPageStale(true);
          return;
        }
        setDeleteConfirm((current) =>
          current && current.id === role.id
            ? {
                ...current,
                error: data.error || "Could not delete the role. Try again.",
                refusedNames: [],
              }
            : current,
        );
        return;
      }
      applyData(data);
      if (edit?.id === role.id) setEdit(null);
      setDeleteConfirm(null);
      setStatus(`Deleted role ${role.name}.`);
      headingRef.current?.focus();
    } catch {
      setDeleteConfirm((current) =>
        current && current.id === role.id
          ? { ...current, error: "Could not delete the role. Try again.", refusedNames: [] }
          : current,
      );
    } finally {
      setBusy("");
    }
  }

  const editRole = edit ? roles.find((role) => role.id === edit.id) : null;
  const editPermissions = edit
    ? permissionsFromChoices(edit.selected, {
        choices,
        preserve: preserveForRole(editRole),
      })
    : [];
  const editNotice =
    edit && editRole
      ? roleChangeNotice({
          oldPermissions: editRole.permissions,
          newPermissions: editPermissions,
          ...roleUseSummary(editRole.id, people),
        })
      : null;

  return (
    <section className="section access-roles" aria-labelledby="access-roles-heading">
      <div className="between section-head">
        <h2 id="access-roles-heading" ref={headingRef} tabIndex={-1}>
          Roles
        </h2>
        {!addOpen ? (
          <button
            ref={addButtonRef}
            type="button"
            onClick={openAdd}
            aria-expanded={addOpen}
            aria-controls="access-role-add"
          >
            Add role
          </button>
        ) : null}
      </div>

      {status ? (
        <p className="access-status" role="status">
          {status}
        </p>
      ) : null}
      {pageError ? (
        <p className="access-error" role="alert">
          {pageError}
        </p>
      ) : null}
      {pageStale ? (
        <div className="access-load-error" role="alert">
          <p className="access-error">{ROLE_STALE_MESSAGE}</p>
          <button type="button" onClick={reloadPage} disabled={busy === "reload"}>
            {busy === "reload" ? "Loading..." : "Load it again"}
          </button>
        </div>
      ) : null}

      {addOpen ? (
        <form
          id="access-role-add"
          className="access-add-form access-role-form field-rows"
          onSubmit={saveAdd}
          aria-label="Add role"
          noValidate
        >
          <label>
            <span>Role name</span>
            <input
              ref={addNameRef}
              name="role_name"
              type="text"
              value={addName}
              onChange={(event) => {
                setAddName(event.target.value);
                setAddError("");
              }}
              autoComplete="off"
              required
            />
          </label>
          <label>
            <span>Start from</span>
            <select
              name="start_from"
              value={addStart}
              onChange={(event) => startAddFrom(event.target.value)}
            >
              <option value="">Blank</option>
              {roleList(roles)
                .filter((role) => role.id !== "admin")
                .map((role) => (
                  <option key={role.id} value={role.id}>
                    {role.name || role.id}
                  </option>
                ))}
            </select>
          </label>
          <RoleChoices choices={choices} selected={addSelected} onToggle={toggleAdd} />
          {addNote ? (
            <p className="access-role-note" role="status">
              {addNote}
            </p>
          ) : null}
          <p className="access-hint access-role-admin-note">{ROLES_ADMIN_NOTE}</p>
          {addError ? (
            <p className="access-error" role="alert">
              {addError}
            </p>
          ) : null}
          <div className="line">
            <button className="primary" type="submit" disabled={busy === "add"}>
              {busy === "add" ? "Saving..." : "Save role"}
            </button>
            <button type="button" onClick={closeAdd} disabled={busy === "add"}>
              Cancel
            </button>
          </div>
        </form>
      ) : null}

      {loading ? (
        <p className="quiet" role="status">
          Loading roles...
        </p>
      ) : loadError ? (
        <div className="access-load-error">
          <p className="access-error" role="alert">
            {loadError}
          </p>
          <button type="button" onClick={loadRoles}>
            Try again
          </button>
        </div>
      ) : (
        <div className="access-table-wrap">
          <table className="access-people-table access-roles-table">
            <thead>
              <tr>
                <th scope="col">Role</th>
                <th scope="col" className="num">Active people</th>
                <th scope="col">What it may do</th>
                <th scope="col">
                  <span className="sr-only">Actions</span>
                </th>
              </tr>
            </thead>
            <tbody>
              {roleList(roles).map((role) => {
                const isAdmin = role.id === "admin";
                const activeCount = activePeopleForRole(role.id, people).length;
                const rowOpen =
                  edit?.id === role.id || deleteConfirm?.id === role.id;
                const rowBusy = Boolean(busy);
                const roleLabel = role.name || role.id;
                return (
                  <Fragment key={role.id}>
                    <tr data-on={rowOpen ? "" : undefined}>
                      <td data-label="Role">{roleLabel}</td>
                      <td data-label="Active people" className="num">{activeCount}</td>
                      <td data-label="What it may do">{roleSummary(role, choices)}</td>
                      <td
                        data-label="Actions"
                        className={
                          isAdmin ? "access-actions access-role-empty" : "access-actions"
                        }
                      >
                        {!isAdmin ? (
                          <>
                            <button
                              ref={(node) => {
                                if (node) changeButtonRefs.current.set(role.id, node);
                                else changeButtonRefs.current.delete(role.id);
                              }}
                              type="button"
                              className="text"
                              onClick={() => openEdit(role)}
                              disabled={rowBusy}
                              aria-expanded={edit?.id === role.id}
                              aria-controls={`access-role-edit-${role.id}`}
                              aria-label={`Change role ${roleLabel}`}
                            >
                              Change
                            </button>
                            {STARTING_IDS.has(role.id) && differsFromStart(role) ? (
                              <button
                                type="button"
                                className="text"
                                onClick={() => putBackRole(role)}
                                disabled={rowBusy}
                                aria-label={`Put back ${roleLabel}`}
                              >
                                {busy === `putback:${role.id}` ? "Putting back..." : "Put back"}
                              </button>
                            ) : null}
                            {!STARTING_IDS.has(role.id) ? (
                              <button
                                ref={(node) => {
                                  if (node) deleteButtonRefs.current.set(role.id, node);
                                  else deleteButtonRefs.current.delete(role.id);
                                }}
                                type="button"
                                className="text"
                                onClick={() => startDelete(role)}
                                disabled={rowBusy}
                                aria-expanded={deleteConfirm?.id === role.id}
                                aria-label={`Delete role ${roleLabel}`}
                              >
                                Delete
                              </button>
                            ) : null}
                          </>
                        ) : null}
                      </td>
                    </tr>

                    {edit?.id === role.id ? (
                      <tr data-on>
                        <td colSpan={4}>
                          <form
                            id={`access-role-edit-${role.id}`}
                            className="access-add-form access-role-form field-rows"
                            onSubmit={saveEdit}
                            aria-label={`Change role ${roleLabel}`}
                            noValidate
                          >
                            <label>
                              <span>Role name</span>
                              <input
                                ref={editNameRef}
                                name="edit_role_name"
                                type="text"
                                value={edit.name}
                                onChange={(event) =>
                                  setEdit({
                                    ...edit,
                                    name: event.target.value,
                                    error: "",
                                  })
                                }
                                autoComplete="off"
                                required
                              />
                            </label>
                            <RoleChoices
                              choices={choices}
                              selected={edit.selected}
                              onToggle={toggleEdit}
                            />
                            {edit.note ? (
                              <p className="access-role-note" role="status">
                                {edit.note}
                              </p>
                            ) : null}
                            <p className="access-hint access-role-admin-note">
                              {ROLES_ADMIN_NOTE}
                            </p>
                            {editNotice &&
                            (editNotice.changeLine || editNotice.warnings.length > 0) ? (
                              <div className="access-role-notice">
                                {editNotice.changeLine ? (
                                  <p className="access-role-change-line">
                                    {editNotice.changeLine}
                                  </p>
                                ) : null}
                                {editNotice.warnings.map((line) => (
                                  <p key={line} className="access-role-warning">
                                    {line}
                                  </p>
                                ))}
                              </div>
                            ) : null}
                            {edit.stale ? (
                              <div className="access-load-error" role="alert">
                                <p className="access-error">{ROLE_STALE_MESSAGE}</p>
                                <button
                                  type="button"
                                  onClick={reloadEdit}
                                  disabled={busy === "reload"}
                                >
                                  {busy === "reload" ? "Loading..." : "Load it again"}
                                </button>
                              </div>
                            ) : null}
                            {edit.error ? (
                              <p className="access-error" role="alert">
                                {edit.error}
                              </p>
                            ) : null}
                            <div className="line">
                              <button
                                className="primary"
                                type="submit"
                                disabled={
                                  busy === `change:${edit.id}` ||
                                  busy === "reload" ||
                                  edit.stale
                                }
                              >
                                {busy === `change:${edit.id}` ? "Saving..." : "Save changes"}
                              </button>
                              <button
                                type="button"
                                onClick={cancelEdit}
                                disabled={busy === `change:${edit.id}` || busy === "reload"}
                              >
                                Cancel
                              </button>
                            </div>
                          </form>
                        </td>
                      </tr>
                    ) : null}

                    {deleteConfirm?.id === role.id ? (
                      <tr data-on>
                        <td colSpan={4}>
                          {(() => {
                            const activePeople = activePeopleForRole(role.id, people).map(displayName);
                            const names =
                              deleteConfirm.refusedNames.length > 0
                                ? deleteConfirm.refusedNames
                                : activePeople;
                            const refused = names.length > 0;
                            return (
                              <div
                                className="access-remove"
                                role="group"
                                aria-label={`Confirm delete ${roleLabel}`}
                              >
                                <div>
                                  {refused ? (
                                    <>
                                      <strong>Cannot delete {roleLabel} yet</strong>
                                      <p>
                                        This role is still assigned to active people:{" "}
                                        {names.join(", ")}. Give them another role first.
                                      </p>
                                      {deleteConfirm.error ? (
                                        <p className="access-error" role="alert">
                                          {deleteConfirm.error}
                                        </p>
                                      ) : null}
                                    </>
                                  ) : (
                                    <>
                                      <strong>Delete {roleLabel}?</strong>
                                      <p>
                                        The role is removed for good. No one can be given it
                                        after this.
                                      </p>
                                    </>
                                  )}
                                </div>
                                <span className="line">
                                  {refused ? (
                                    <button type="button" className="text" onClick={goToPeople}>
                                      Go to People
                                    </button>
                                  ) : (
                                    <button
                                      type="button"
                                      className="primary"
                                      onClick={() => deleteRole(role)}
                                      disabled={busy === `delete:${role.id}`}
                                    >
                                      {busy === `delete:${role.id}`
                                        ? "Deleting..."
                                        : "Delete role"}
                                    </button>
                                  )}
                                  <button
                                    type="button"
                                    onClick={() => cancelDelete(role.id)}
                                    disabled={busy === `delete:${role.id}`}
                                  >
                                    {refused ? "Close" : "Cancel"}
                                  </button>
                                </span>
                                {!refused && deleteConfirm.error ? (
                                  <p className="access-error" role="alert">
                                    {deleteConfirm.error}
                                  </p>
                                ) : null}
                              </div>
                            );
                          })()}
                        </td>
                      </tr>
                    ) : null}
                  </Fragment>
                );
              })}
            </tbody>
          </table>
        </div>
      )}
    </section>
  );
}
