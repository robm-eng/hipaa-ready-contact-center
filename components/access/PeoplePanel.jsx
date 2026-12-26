"use client";
import { Fragment, useEffect, useRef, useState } from "react";
import {
  STARTING_ROLES,
  roleNeedsStaff,
  roleRecord,
  roleTakesCalls,
} from "../../lib/roles.mjs";
import "./access.css";

const STARTING_ROLE_ID = STARTING_ROLES[0].id;
const EMPTY_FORM = {
  display_name: "",
  username: "",
  role: STARTING_ROLE_ID,
  takesCalls: true,
  profile: "new",
  line_ids: [],
};

function roleList(roles) {
  return Array.isArray(roles) && roles.length > 0 ? roles : [...STARTING_ROLES];
}

function roleOptions(roles) {
  return roleList(roles).map((role) => [role.id, role.name || role.id]);
}

function roleLabel(roles, id) {
  const record = roleRecord(roles, id);
  return record?.name || id;
}

function needsStaffFor(roles, roleId) {
  return roleNeedsStaff(roleRecord(roles, roleId));
}

function canTakeCallsFor(roles, roleId) {
  return roleTakesCalls(roleRecord(roles, roleId));
}

function showAlsoTakesCalls(roles, roleId) {
  return canTakeCallsFor(roles, roleId) && !needsStaffFor(roles, roleId);
}

function defaultWork() {
  return { on_call: null, offered: false, wrap_up: false, available: false };
}

function mergePeople(people, changed) {
  const next = people.map((person) => ({ ...person }));
  for (const row of changed || []) {
    const index = next.findIndex((person) => person.id === row.id);
    if (index >= 0) {
      next[index] = { ...next[index], ...row, work: row.work || next[index].work || defaultWork() };
    } else {
      next.push({ ...row, work: row.work || defaultWork() });
    }
  }
  return next;
}

function profileForStaff(profiles, staffId) {
  if (!staffId) return null;
  return profiles.find((profile) => profile.id === staffId) || null;
}

function lineIdsForProfile(profile, lines) {
  if (!profile) return [];
  const skills = new Set(
    (profile.skills || []).map((entry) => (typeof entry === "string" ? entry : entry?.skill)).filter(Boolean),
  );
  return lines.filter((line) => skills.has(line.skill)).map((line) => line.id);
}

function lineNamesFor(person, profiles, lines) {
  const profile = profileForStaff(profiles, person.staff_id);
  if (!profile) return "";
  const ids = new Set(lineIdsForProfile(profile, lines));
  return lines
    .filter((line) => ids.has(line.id))
    .map((line) => line.name)
    .join(", ");
}

function accessCell(person) {
  if (!person.active) return <span className="state">Inactive</span>;
  const work = person.work || {};
  if (work.on_call === "callback")
    return <span className="state held">On a callback</span>;
  if (work.on_call === "outbound")
    return <span className="state held">On an outbound call</span>;
  if (work.on_call) return <span className="state held">On a call</span>;
  if (work.wrap_up) return <span className="state held">Wrap-up</span>;
  if (work.offered) return <span className="state ringing">Ringing</span>;
  return <span className="state live">Active</span>;
}

async function callPeople(method, body) {
  const response = await fetch("/api/people", {
    method,
    headers: body ? { "content-type": "application/json" } : undefined,
    body: body ? JSON.stringify(body) : undefined,
  });
  let data = {};
  try {
    data = await response.json();
  } catch {
    data = {};
  }
  return { response, data };
}

function ProfilePicker({ value, onChange, profiles, personId, label = "Staff profile" }) {
  return (
    <label>
      <span>{label}</span>
      <select value={value} onChange={onChange}>
        <option value="new">Create a new staff profile</option>
        {profiles.map((profile) => {
          const takenByOther = Boolean(
            profile.linked_person && profile.linked_person.id !== personId,
          );
          return (
            <option key={profile.id} value={profile.id} disabled={takenByOther}>
              {profile.display_name}
              {takenByOther ? " (already has a login)" : ""}
            </option>
          );
        })}
      </select>
    </label>
  );
}

function LineChoices({ lines, selected, onToggle }) {
  return (
    <fieldset className="access-lines">
      <legend>Lines</legend>
      <div className="access-lines-choices">
        {lines.length === 0 ? (
          <span className="quiet">No lines yet.</span>
        ) : (
          lines.map((line) => (
            <label className="check" key={line.id}>
              <input
                type="checkbox"
                checked={selected.includes(line.id)}
                onChange={() => onToggle(line.id)}
              />
              <span>{line.name}</span>
            </label>
          ))
        )}
      </div>
    </fieldset>
  );
}

function toggleId(list, id) {
  return list.includes(id) ? list.filter((item) => item !== id) : [...list, id];
}

export default function PeoplePanel({ onSignedOut }) {
  const [people, setPeople] = useState([]);
  const [lines, setLines] = useState([]);
  const [profiles, setProfiles] = useState([]);
  const [roles, setRoles] = useState(() => [...STARTING_ROLES]);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState("");
  const [status, setStatus] = useState("");
  const [pageError, setPageError] = useState("");
  const [busy, setBusy] = useState("");
  const [addOpen, setAddOpen] = useState(false);
  const [form, setForm] = useState(EMPTY_FORM);
  const [formError, setFormError] = useState("");
  const [roleEdit, setRoleEdit] = useState(null);
  const [roleError, setRoleError] = useState({ id: "", message: "" });
  const [lineEdit, setLineEdit] = useState(null);
  const [lineError, setLineError] = useState({ id: "", message: "" });
  const [renameEdit, setRenameEdit] = useState(null);
  const [renameError, setRenameError] = useState({ id: "", message: "" });
  const [confirmRemove, setConfirmRemove] = useState(null);
  const [removeError, setRemoveError] = useState({ id: "", message: "" });
  const [temp, setTemp] = useState(null);
  const [copyStatus, setCopyStatus] = useState("");
  const tempHeadingRef = useRef(null);
  const addNameRef = useRef(null);
  const addButtonRef = useRef(null);
  const renameNameRef = useRef(null);
  const renameButtonRefs = useRef(new Map());
  const removeButtonRefs = useRef(new Map());

  function applyLists(data) {
    if (Array.isArray(data.people)) {
      setPeople((current) => mergePeople(current, data.people));
    }
    if (Array.isArray(data.lines)) setLines(data.lines);
    if (Array.isArray(data.profiles)) setProfiles(data.profiles);
    if (Array.isArray(data.roles) && data.roles.length > 0) setRoles(data.roles);
  }

  async function loadPeople() {
    setLoading(true);
    setLoadError("");
    try {
      const { response, data } = await callPeople("GET");
      if (!response.ok) {
        if (response.status === 401 && typeof onSignedOut === "function") onSignedOut(data);
        setLoadError(data.error || "Could not load people. Try again.");
        return;
      }
      setPeople(data.people || []);
      setLines(data.lines || []);
      setProfiles(data.profiles || []);
      setRoles(roleList(data.roles));
    } catch {
      setLoadError("Could not load people. Try again.");
    } finally {
      setLoading(false);
    }
  }

  useEffect(() => {
    loadPeople();
    // Load once when the panel opens.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  useEffect(() => {
    const onRoles = (event) => {
      const list = event?.detail?.roles;
      if (Array.isArray(list) && list.length > 0) setRoles(list);
    };
    window.addEventListener("aie:roles-changed", onRoles);
    return () => window.removeEventListener("aie:roles-changed", onRoles);
  }, []);

  async function loadRoleChoices() {
    try {
      const { response, data } = await callPeople("GET");
      if (!response.ok) return null;
      if (Array.isArray(data.roles) && data.roles.length > 0) setRoles(data.roles);
      if (Array.isArray(data.lines)) setLines(data.lines);
      if (Array.isArray(data.profiles)) setProfiles(data.profiles);
      return data;
    } catch {
      // Keep what is already shown; the save will report any real failure.
      return null;
    }
  }

  useEffect(() => {
    if (addOpen) addNameRef.current?.focus();
  }, [addOpen]);

  useEffect(() => {
    if (renameEdit) renameNameRef.current?.focus();
  }, [renameEdit?.id]);

  useEffect(() => {
    if (temp) tempHeadingRef.current?.focus();
  }, [temp]);

  function clearMessages() {
    setPageError("");
    setStatus("");
    setFormError("");
    setRoleError({ id: "", message: "" });
    setLineError({ id: "", message: "" });
    setRenameError({ id: "", message: "" });
    setRemoveError({ id: "", message: "" });
    setCopyStatus("");
  }

  function noteAuthError(response, data) {
    if (response.status === 401 && typeof onSignedOut === "function") onSignedOut(data);
  }

  function openAdd() {
    clearMessages();
    setTemp(null);
    setRoleEdit(null);
    setLineEdit(null);
    setRenameEdit(null);
    setConfirmRemove(null);
    setForm(EMPTY_FORM);
    setFormError("");
    setAddOpen(true);
    loadRoleChoices();
  }

  function closeAdd() {
    setAddOpen(false);
    setFormError("");
    setForm(EMPTY_FORM);
    addButtonRef.current?.focus();
  }

  function cancelRemove(personId) {
    setConfirmRemove(null);
    removeButtonRefs.current.get(personId)?.focus();
  }

  async function savePerson(event) {
    event.preventDefault();
    setFormError("");
    setPageError("");
    setStatus("");
    const displayName = form.display_name.trim();
    const username = form.username.trim().toLowerCase();
    const role = form.role;
    const needsProfile = needsStaffFor(roles, role) || form.takesCalls;
    if (!displayName) {
      setFormError("Enter a display name.");
      return;
    }
    if (!username) {
      setFormError("Enter a username.");
      return;
    }
    if (needsProfile && form.line_ids.length === 0) {
      setFormError("Choose at least one line.");
      return;
    }
    const chosen = needsProfile
      ? form.profile === "none"
        ? "new"
        : form.profile
      : "none";
    setBusy("add");
    setTemp(null);
    try {
      const { response, data } = await callPeople("POST", {
        kind: "create",
        username,
        display_name: displayName,
        role,
        takes_calls: needsProfile,
        profile: chosen,
        ...(needsProfile && chosen !== "new" ? { staff_id: chosen } : {}),
        ...(needsProfile ? { line_ids: form.line_ids } : {}),
      });
      if (!response.ok) {
        noteAuthError(response, data);
        setFormError(data.error || "Could not save. Try again.");
        return;
      }
      const created = data.people?.[0];
      applyLists(data);
      setAddOpen(false);
      setForm(EMPTY_FORM);
      if (data.temp_password) {
        setTemp({
          name: created?.display_name || displayName,
          password: data.temp_password,
        });
      }
      setStatus(`Added ${created?.display_name || displayName}. The temporary password is shown once.`);
    } catch {
      setFormError("Could not save. Try again.");
    } finally {
      setBusy("");
    }
  }

  async function resetPerson(person) {
    clearMessages();
    setTemp(null);
    setBusy(`reset:${person.id}`);
    try {
      const { response, data } = await callPeople("POST", {
        kind: "reset",
        person_id: person.id,
      });
      if (!response.ok) {
        noteAuthError(response, data);
        setPageError(data.error || "Could not reset access. Try again.");
        return;
      }
      applyLists(data);
      if (data.temp_password) {
        setTemp({
          name: data.people?.[0]?.display_name || person.display_name,
          password: data.temp_password,
        });
      }
      setStatus(
        `Reset access for ${person.display_name}. Their old sign-in ended. The temporary password is shown once.`,
      );
    } catch {
      setPageError("Could not reset access. Try again.");
    } finally {
      setBusy("");
    }
  }

  async function startRole(person) {
    clearMessages();
    setTemp(null);
    setAddOpen(false);
    setConfirmRemove(null);
    setLineEdit(null);
    setRenameEdit(null);
    const fresh = await loadRoleChoices();
    const nextRoles = Array.isArray(fresh?.roles) && fresh.roles.length > 0 ? fresh.roles : roles;
    const nextLines = Array.isArray(fresh?.lines) ? fresh.lines : lines;
    const nextProfiles = Array.isArray(fresh?.profiles) ? fresh.profiles : profiles;
    const current = profileForStaff(nextProfiles, person.staff_id);
    const takesCalls = Boolean(person.staff_id) || needsStaffFor(nextRoles, person.role);
    setRoleError({ id: "", message: "" });
    setRoleEdit({
      id: person.id,
      role: person.role,
      takesCalls,
      profile: current ? current.id : takesCalls ? "new" : "none",
      line_ids: lineIdsForProfile(current, nextLines),
    });
  }

  function changeRoleField(event, person) {
    const role = event.target.value;
    setRoleEdit((current) => {
      if (!current) return current;
      const requiresStaff = needsStaffFor(roles, role);
      const takesCalls = requiresStaff
        ? true
        : role === person.role
          ? current.takesCalls
          : false;
      const needs = requiresStaff || takesCalls;
      return {
        ...current,
        role,
        takesCalls,
        profile: needs ? (current.profile === "none" ? "new" : current.profile) : "none",
        line_ids: needs ? current.line_ids : [],
      };
    });
  }

  async function saveRole(event, person) {
    event.preventDefault();
    if (!roleEdit) return;
    clearMessages();
    const needsProfile = needsStaffFor(roles, roleEdit.role) || roleEdit.takesCalls;
    if (needsProfile && roleEdit.line_ids.length === 0) {
      setRoleError({ id: person.id, message: "Choose at least one line." });
      return;
    }
    const chosen = needsProfile
      ? roleEdit.profile === "none"
        ? "new"
        : roleEdit.profile
      : "none";
    setBusy(`role:${person.id}`);
    try {
      const { response, data } = await callPeople("POST", {
        kind: "role",
        person_id: person.id,
        role: roleEdit.role,
        takes_calls: needsProfile,
        profile: chosen,
        ...(needsProfile && chosen !== "new" ? { staff_id: chosen } : {}),
        ...(needsProfile ? { line_ids: roleEdit.line_ids } : {}),
      });
      if (!response.ok) {
        noteAuthError(response, data);
        setRoleError({ id: person.id, message: data.error || "Could not save the role. Try again." });
        return;
      }
      applyLists(data);
      setRoleEdit(null);
      const dropped = data.dropped_supervision_ids?.length
        ? " Supervision access ended."
        : "";
      setStatus(`Role saved for ${person.display_name}.${dropped}`);
    } catch {
      setRoleError({ id: person.id, message: "Could not save the role. Try again." });
    } finally {
      setBusy("");
    }
  }

  function startLines(person) {
    clearMessages();
    setTemp(null);
    setAddOpen(false);
    setRoleEdit(null);
    setRenameEdit(null);
    setConfirmRemove(null);
    const current = profileForStaff(profiles, person.staff_id);
    setLineError({ id: "", message: "" });
    setLineEdit({
      id: person.id,
      line_ids: lineIdsForProfile(current, lines),
    });
  }

  async function saveLines(event, person) {
    event.preventDefault();
    if (!lineEdit) return;
    clearMessages();
    if (lineEdit.line_ids.length === 0) {
      setLineError({ id: person.id, message: "Choose at least one line." });
      return;
    }
    setBusy(`lines:${person.id}`);
    try {
      const { response, data } = await callPeople("POST", {
        kind: "lines",
        person_id: person.id,
        line_ids: lineEdit.line_ids,
      });
      if (!response.ok) {
        noteAuthError(response, data);
        setLineError({ id: person.id, message: data.error || "Could not save lines. Try again." });
        return;
      }
      applyLists(data);
      setLineEdit(null);
      setStatus(`Lines saved for ${person.display_name}.`);
    } catch {
      setLineError({ id: person.id, message: "Could not save lines. Try again." });
    } finally {
      setBusy("");
    }
  }

  function startRemove(person) {
    clearMessages();
    setTemp(null);
    setAddOpen(false);
    setRoleEdit(null);
    setLineEdit(null);
    setRenameEdit(null);
    setConfirmRemove(person.id);
  }

  function startRename(person) {
    clearMessages();
    setTemp(null);
    setAddOpen(false);
    setRoleEdit(null);
    setLineEdit(null);
    setConfirmRemove(null);
    setRenameError({ id: "", message: "" });
    setRenameEdit({
      id: person.id,
      display_name: person.display_name || "",
      username: person.username || "",
      version: Number(person.version ?? 0),
    });
  }

  function cancelRename(personId) {
    setRenameEdit(null);
    setRenameError({ id: "", message: "" });
    renameButtonRefs.current.get(personId)?.focus();
  }

  async function saveRename(event, person) {
    event.preventDefault();
    if (!renameEdit) return;
    clearMessages();
    const displayName = renameEdit.display_name.trim();
    const username = renameEdit.username.trim().toLowerCase();
    if (!displayName) {
      setRenameError({ id: person.id, message: "Enter a display name." });
      return;
    }
    if (!username) {
      setRenameError({ id: person.id, message: "Enter a username." });
      return;
    }
    setBusy(`rename:${person.id}`);
    try {
      const { response, data } = await callPeople("POST", {
        kind: "rename",
        person_id: person.id,
        display_name: displayName,
        username,
        person_version: renameEdit.version,
      });
      if (!response.ok) {
        noteAuthError(response, data);
        setRenameError({
          id: person.id,
          message: data.error || "Could not save the name. Try again.",
        });
        return;
      }
      applyLists(data);
      setRenameEdit(null);
      const updated = data.people?.find((row) => row.id === person.id) || data.people?.[0];
      setStatus(`Saved name for ${updated?.display_name || displayName}. Their sign-in stays open.`);
    } catch {
      setRenameError({ id: person.id, message: "Could not save the name. Try again." });
    } finally {
      setBusy("");
    }
  }

  async function removePerson(person) {
    clearMessages();
    setTemp(null);
    setBusy(`remove:${person.id}`);
    try {
      const { response, data } = await callPeople("POST", {
        kind: "remove",
        person_id: person.id,
      });
      if (!response.ok) {
        noteAuthError(response, data);
        if (response.status === 401) {
          setPageError(data.error || "Could not remove. Try again.");
        } else {
          setRemoveError({ id: person.id, message: data.error || "Remove not saved. Try again." });
        }
        return;
      }
      applyLists(data);
      setConfirmRemove(null);
      setStatus(`Removed ${person.display_name}. Their access ended.`);
    } catch {
      setRemoveError({ id: person.id, message: "Remove not saved. Try again." });
    } finally {
      setBusy("");
    }
  }

  async function restorePerson(person) {
    clearMessages();
    setTemp(null);
    setBusy(`restore:${person.id}`);
    try {
      const { response, data } = await callPeople("POST", {
        kind: "restore",
        person_id: person.id,
      });
      if (!response.ok) {
        noteAuthError(response, data);
        setPageError(data.error || "Could not restore access. Try again.");
        return;
      }
      applyLists(data);
      if (data.temp_password) {
        setTemp({
          name: data.people?.[0]?.display_name || person.display_name,
          password: data.temp_password,
        });
      }
      setStatus(`Restored ${person.display_name}. The temporary password is shown once.`);
    } catch {
      setPageError("Could not restore access. Try again.");
    } finally {
      setBusy("");
    }
  }

  async function copyTemp() {
    if (!temp) return;
    try {
      await navigator.clipboard.writeText(temp.password);
      setCopyStatus("Temporary password copied.");
    } catch {
      setCopyStatus("Select the password to copy it manually.");
    }
  }

  const addNeedsProfile = needsStaffFor(roles, form.role) || form.takesCalls;

  return (
    <div className="access-people-stack">
      <section className="section access-people" id="access-people">
        <div className="between section-head">
          <h2>People</h2>
          <button
            ref={addButtonRef}
            type="button"
            onClick={openAdd}
            aria-expanded={addOpen}
            aria-controls="access-add-form"
          >
            Add person
          </button>
        </div>

        {!loading && !loadError && people.length <= 1 ? (
          <p className="access-hint access-people-hint">
            Add your staff here. Each person chooses their own password at first sign in.
          </p>
        ) : null}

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

        {addOpen ? (
          <form
            id="access-add-form"
            className="access-add-form field-rows"
            onSubmit={savePerson}
            aria-label="Add person"
            noValidate
          >
            <label>
              <span>Display name</span>
              <input
                ref={addNameRef}
                name="display_name"
                type="text"
                value={form.display_name}
                onChange={(event) =>
                  setForm({ ...form, display_name: event.target.value })
                }
                autoComplete="off"
                required
              />
            </label>
            <label>
              <span>Username</span>
              <input
                name="username"
                type="text"
                value={form.username}
                onChange={(event) =>
                  setForm({ ...form, username: event.target.value })
                }
                autoComplete="off"
                autoCapitalize="none"
                spellCheck={false}
                required
              />
              <small>Lowercase letters, numbers, dots, dashes, or underscores.</small>
            </label>
            <label>
              <span>Role</span>
              <select
                name="role"
                value={form.role}
                onChange={(event) => {
                  const role = event.target.value;
                  const requiresStaff = needsStaffFor(roles, role);
                  const takesCalls = requiresStaff
                    ? true
                    : role === form.role
                      ? form.takesCalls
                      : false;
                  const needs = requiresStaff || takesCalls;
                  setForm({
                    ...form,
                    role,
                    takesCalls,
                    profile: needs
                      ? form.profile === "none"
                        ? "new"
                        : form.profile
                      : "none",
                    line_ids: needs ? form.line_ids : [],
                  });
                }}
              >
                {roleOptions(roles).map(([value, label]) => (
                  <option key={value} value={value}>
                    {label}
                  </option>
                ))}
              </select>
            </label>
            {showAlsoTakesCalls(roles, form.role) ? (
              <label className="check access-takes-calls">
                <input
                  type="checkbox"
                  checked={form.takesCalls}
                  onChange={(event) => {
                    const checked = event.target.checked;
                    setForm({
                      ...form,
                      takesCalls: checked,
                      profile: checked
                        ? form.profile === "none"
                          ? "new"
                          : form.profile
                        : "none",
                      line_ids: checked ? form.line_ids : [],
                    });
                  }}
                />
                <span>Also takes calls</span>
              </label>
            ) : null}
            {addNeedsProfile ? (
              <>
                <ProfilePicker
                  value={form.profile === "none" ? "new" : form.profile}
                  profiles={profiles}
                  onChange={(event) => {
                    const value = event.target.value;
                    const picked = value === "new" ? null : profileForStaff(profiles, value);
                    setForm({
                      ...form,
                      profile: value,
                      line_ids: picked ? lineIdsForProfile(picked, lines) : [],
                    });
                  }}
                />
                <LineChoices
                  lines={lines}
                  selected={form.line_ids}
                  onToggle={(id) =>
                    setForm({ ...form, line_ids: toggleId(form.line_ids, id) })
                  }
                />
              </>
            ) : null}
            {formError ? (
              <p className="access-error" role="alert">
                {formError}
              </p>
            ) : null}
            <div className="line">
              <button className="primary" type="submit" disabled={busy === "add"}>
                {busy === "add" ? "Saving..." : "Save person"}
              </button>
              <button type="button" onClick={closeAdd} disabled={busy === "add"}>
                Cancel
              </button>
            </div>
          </form>
        ) : null}

        {loading ? (
          <p className="quiet" role="status">
            Loading people...
          </p>
        ) : loadError ? (
          <div className="access-load-error">
            <p className="access-error" role="alert">
              {loadError}
            </p>
            <button type="button" onClick={loadPeople}>
              Try again
            </button>
          </div>
        ) : (
          <div className="access-table-wrap">
            <table className="access-people-table">
              <thead>
                <tr>
                  <th scope="col">Name</th>
                  <th scope="col">Username</th>
                  <th scope="col">Role</th>
                  <th scope="col">Lines</th>
                  <th scope="col">Access</th>
                  <th scope="col">Edit</th>
                </tr>
              </thead>
              <tbody>
                {people.length === 0 ? (
                  <tr>
                    <td colSpan={6} className="quiet">
                      No people yet.
                    </td>
                  </tr>
                ) : null}
                {people.map((person) => {
                  const profile = profileForStaff(profiles, person.staff_id);
                  const lineNames = lineNamesFor(person, profiles, lines);
                  const rowBusy =
                    busy === `reset:${person.id}` ||
                    busy === `role:${person.id}` ||
                    busy === `lines:${person.id}` ||
                    busy === `rename:${person.id}` ||
                    busy === `remove:${person.id}` ||
                    busy === `restore:${person.id}`;
                  const rowOpen =
                    roleEdit?.id === person.id ||
                    lineEdit?.id === person.id ||
                    renameEdit?.id === person.id ||
                    confirmRemove === person.id;
                  const roleNeeds = roleEdit
                    ? needsStaffFor(roles, roleEdit.role) || roleEdit.takesCalls
                    : false;
                  return (
                    <Fragment key={person.id}>
                      <tr data-on={rowOpen ? "" : undefined}>
                        <td data-label="Name">{person.display_name}</td>
                        <td data-label="Username">{person.username}</td>
                        <td data-label="Role">
                          <span>{roleLabel(roles, person.role)}</span>
                        </td>
                        <td data-label="Lines">
                          {person.staff_id ? lineNames || "No lines" : "—"}
                        </td>
                        <td data-label="Access">{accessCell(person)}</td>
                        <td data-label="Edit" className="access-actions">
                          {person.active ? (
                            <div className="access-row-actions">
                              <button
                                type="button"
                                className="text"
                                onClick={() => startRole(person)}
                                disabled={rowBusy || Boolean(busy)}
                                aria-label={`Change role for ${person.display_name}`}
                              >
                                Change role
                              </button>
                              {profile ? (
                                <button
                                  type="button"
                                  className="text"
                                  onClick={() => startLines(person)}
                                  disabled={rowBusy || Boolean(busy)}
                                  aria-label={`Edit lines for ${person.display_name}`}
                                >
                                  Edit lines
                                </button>
                              ) : null}
                              <button
                                ref={(node) => {
                                  if (node) renameButtonRefs.current.set(person.id, node);
                                  else renameButtonRefs.current.delete(person.id);
                                }}
                                type="button"
                                className="text"
                                onClick={() => startRename(person)}
                                disabled={rowBusy || Boolean(busy)}
                                aria-label={`Change name for ${person.display_name}`}
                              >
                                Change name
                              </button>
                              <button
                                type="button"
                                className="text"
                                onClick={() => resetPerson(person)}
                                disabled={rowBusy || Boolean(busy)}
                                aria-label={`Reset password for ${person.display_name}`}
                              >
                                {busy === `reset:${person.id}` ? "Resetting..." : "Reset"}
                              </button>
                              <button
                                ref={(node) => {
                                  if (node) removeButtonRefs.current.set(person.id, node);
                                  else removeButtonRefs.current.delete(person.id);
                                }}
                                type="button"
                                className="text"
                                onClick={() => startRemove(person)}
                                disabled={rowBusy || Boolean(busy)}
                                aria-label={`Remove ${person.display_name}`}
                              >
                                Remove
                              </button>
                            </div>
                          ) : (
                            <div className="access-row-actions">
                              <button
                                type="button"
                                className="text"
                                onClick={() => restorePerson(person)}
                                disabled={rowBusy || Boolean(busy)}
                                aria-label={`Restore ${person.display_name}`}
                              >
                                {busy === `restore:${person.id}` ? "Restoring..." : "Restore"}
                              </button>
                            </div>
                          )}
                        </td>
                      </tr>

                      {roleEdit?.id === person.id ? (
                        <tr data-on>
                          <td colSpan={6}>
                            <form
                              className="field-rows access-inline-form"
                              onSubmit={(event) => saveRole(event, person)}
                              aria-label={`Change role for ${person.display_name}`}
                            >
                              <label>
                                <span>Role for {person.display_name}</span>
                                <select
                                  value={roleEdit.role}
                                  onChange={(event) => changeRoleField(event, person)}
                                >
                                  {roleOptions(roles).map(([value, label]) => (
                                    <option key={value} value={value}>
                                      {label}
                                    </option>
                                  ))}
                                </select>
                              </label>
                              {showAlsoTakesCalls(roles, roleEdit.role) ? (
                                <label className="check access-takes-calls">
                                  <input
                                    type="checkbox"
                                    checked={roleEdit.takesCalls}
                                    onChange={(event) => {
                                      const checked = event.target.checked;
                                      setRoleEdit({
                                        ...roleEdit,
                                        takesCalls: checked,
                                        profile: checked
                                          ? roleEdit.profile === "none"
                                            ? "new"
                                            : roleEdit.profile
                                          : "none",
                                        line_ids: checked ? roleEdit.line_ids : [],
                                      });
                                    }}
                                  />
                                  <span>Also takes calls</span>
                                </label>
                              ) : null}
                              {roleNeeds ? (
                                <>
                                  <ProfilePicker
                                    value={roleEdit.profile === "none" ? "new" : roleEdit.profile}
                                    profiles={profiles}
                                    personId={person.id}
                                    onChange={(event) => {
                                      const value = event.target.value;
                                      const picked =
                                        value === "new" ? null : profileForStaff(profiles, value);
                                      setRoleEdit({
                                        ...roleEdit,
                                        profile: value,
                                        line_ids: picked ? lineIdsForProfile(picked, lines) : [],
                                      });
                                    }}
                                  />
                                  <LineChoices
                                    lines={lines}
                                    selected={roleEdit.line_ids}
                                    onToggle={(id) =>
                                      setRoleEdit({
                                        ...roleEdit,
                                        line_ids: toggleId(roleEdit.line_ids, id),
                                      })
                                    }
                                  />
                                </>
                              ) : null}
                              <span className="line">
                                <button
                                  className="primary"
                                  type="submit"
                                  disabled={busy === `role:${person.id}`}
                                >
                                  {busy === `role:${person.id}` ? "Saving..." : "Save role"}
                                </button>
                                <button
                                  type="button"
                                  onClick={() => setRoleEdit(null)}
                                  disabled={busy === `role:${person.id}`}
                                >
                                  Cancel
                                </button>
                              </span>
                              {roleError.id === person.id ? (
                                <p className="access-error" role="alert">
                                  {roleError.message}
                                </p>
                              ) : null}
                            </form>
                          </td>
                        </tr>
                      ) : null}

                      {renameEdit?.id === person.id ? (
                        <tr data-on>
                          <td colSpan={6}>
                            <form
                              className="field-rows access-inline-form"
                              onSubmit={(event) => saveRename(event, person)}
                              aria-label={`Change name for ${person.display_name}`}
                            >
                              <label>
                                <span>Display name</span>
                                <input
                                  ref={renameNameRef}
                                  name="rename_display_name"
                                  type="text"
                                  value={renameEdit.display_name}
                                  onChange={(event) =>
                                    setRenameEdit({ ...renameEdit, display_name: event.target.value })
                                  }
                                  autoComplete="off"
                                  required
                                />
                              </label>
                              <label>
                                <span>Username</span>
                                <input
                                  name="rename_username"
                                  type="text"
                                  value={renameEdit.username}
                                  onChange={(event) =>
                                    setRenameEdit({ ...renameEdit, username: event.target.value })
                                  }
                                  autoComplete="off"
                                  autoCapitalize="none"
                                  spellCheck={false}
                                  required
                                />
                                <small>Lowercase letters, numbers, dots, dashes, or underscores.</small>
                              </label>
                              <span className="line">
                                <button
                                  className="primary"
                                  type="submit"
                                  disabled={busy === `rename:${person.id}`}
                                >
                                  {busy === `rename:${person.id}` ? "Saving..." : "Save name"}
                                </button>
                                <button
                                  type="button"
                                  onClick={() => cancelRename(person.id)}
                                  disabled={busy === `rename:${person.id}`}
                                >
                                  Cancel
                                </button>
                              </span>
                              {renameError.id === person.id ? (
                                <p className="access-error" role="alert">
                                  {renameError.message}
                                </p>
                              ) : null}
                            </form>
                          </td>
                        </tr>
                      ) : null}

                      {lineEdit?.id === person.id ? (
                        <tr data-on>
                          <td colSpan={6}>
                            <form
                              className="field-rows access-inline-form"
                              onSubmit={(event) => saveLines(event, person)}
                              aria-label={`Edit lines for ${person.display_name}`}
                            >
                              <LineChoices
                                lines={lines}
                                selected={lineEdit.line_ids}
                                onToggle={(id) =>
                                  setLineEdit({
                                    ...lineEdit,
                                    line_ids: toggleId(lineEdit.line_ids, id),
                                  })
                                }
                              />
                              <span className="line">
                                <button
                                  className="primary"
                                  type="submit"
                                  disabled={busy === `lines:${person.id}`}
                                >
                                  {busy === `lines:${person.id}` ? "Saving..." : "Save lines"}
                                </button>
                                <button
                                  type="button"
                                  onClick={() => setLineEdit(null)}
                                  disabled={busy === `lines:${person.id}`}
                                >
                                  Cancel
                                </button>
                              </span>
                              {lineError.id === person.id ? (
                                <p className="access-error" role="alert">
                                  {lineError.message}
                                </p>
                              ) : null}
                            </form>
                          </td>
                        </tr>
                      ) : null}

                      {confirmRemove === person.id ? (
                        <tr data-on>
                          <td colSpan={6}>
                            <div
                              className="access-remove"
                              role="group"
                              aria-label={`Confirm remove ${person.display_name}`}
                            >
                              <div>
                                <strong>Remove {person.display_name}?</strong>
                                <p>
                                  Their screen ends at once. Their staff profile stays
                                  for call history, stops taking calls, and can be
                                  linked again later. If they are on a call when
                                  removed:
                                </p>
                                <ul className="access-outcomes">
                                  <li>
                                    <strong>Inbound call:</strong> the caller hears
                                    hold sound and goes back to the line, keeping
                                    their waiting time. A colleague already on the
                                    call stays.
                                  </li>
                                  <li>
                                    <strong>Callback:</strong> the caller hears hold
                                    sound and goes to that callback&apos;s line near
                                    the front.
                                  </li>
                                  <li>
                                    <strong>Call they dialed:</strong> the person
                                    hears a short message and the call ends.
                                  </li>
                                </ul>
                              </div>
                              <span className="line">
                                <button
                                  type="button"
                                  className="primary"
                                  onClick={() => removePerson(person)}
                                  disabled={busy === `remove:${person.id}`}
                                >
                                  {busy === `remove:${person.id}` ? "Removing..." : "Remove"}
                                </button>
                                <button
                                  type="button"
                                  onClick={() => cancelRemove(person.id)}
                                  disabled={busy === `remove:${person.id}`}
                                >
                                  Cancel
                                </button>
                              </span>
                              {removeError.id === person.id ? (
                                <p className="access-error" role="alert">
                                  {removeError.message}
                                </p>
                              ) : null}
                            </div>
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

      {temp ? (
        <section className="section access-temp" aria-live="polite">
          <div className="between section-head">
            <h2 tabIndex={-1} ref={tempHeadingRef}>
              {temp.name}
            </h2>
          </div>
          <p className="quiet">Temporary password</p>
          <div className="line">
            <strong className="access-temp-password">{temp.password}</strong>
            <button type="button" onClick={copyTemp}>
              Copy
            </button>
          </div>
          <p className="quiet access-hint">
            Shown once. Copy it now and give it to {temp.name}. They choose their
            own password at first sign in.
          </p>
          {copyStatus ? (
            <p className="access-status" role="status">
              {copyStatus}
            </p>
          ) : null}
        </section>
      ) : null}
    </div>
  );
}
