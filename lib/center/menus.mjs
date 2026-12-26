// Published phone menus in the Center's records:
//   menu:<number>            {number, rev, live: {version, content, by, at} | null, draft: {content, by, at} | null}
//   menuversion:<number>:<n> {version, content, by, at, from}, never changed after it is written
import { agentHasSkill, lineRule } from "../lines.mjs";
import { checkMenu, startingMenu, tidyMenu } from "../menus.mjs";

const MENU_PREFIX = "menu:";
const VERSION_PREFIX = "menuversion:";
const KEEP_VERSIONS = 50;

function withPrefix(records, prefix) {
  return Object.entries(records)
    .filter(([key, value]) => key.startsWith(prefix) && value && typeof value === "object")
    .map(([, value]) => value);
}

export function menuLines(records) {
  const agents = withPrefix(records, "agent:");
  return withPrefix(records, "queue:").map((queue) => ({
    id: queue.id,
    name: queue.name,
    hasStaff: agents.some((agent) => agentHasSkill(agent, queue.skill)),
    afterHoursMessage: queue.after_hours_message || lineRule("afterHoursDefault"),
  }));
}

// The menu the next caller to this number hears. A published menu that no
// longer passes its checks never reaches a caller: they get the starting menu.
export function liveMenuFor(records, number) {
  const route = records[`route:${number}`];
  const live = records[`menu:${number}`]?.live ?? null;
  const problems = live ? checkMenu(live.content, { lines: menuLines(records) }).problems : [];
  if (live && problems.length === 0) {
    return { content: live.content, version: live.version, problems, fallback: false };
  }
  const settings = records.settings ?? {};
  const content = startingMenu({
    route: route?.enabled === false ? null : route,
    queues: withPrefix(records, "queue:"),
    organizationName: settings.organizationName,
    brandGreeting: settings.brandGreeting,
  });
  return { content, version: null, problems, fallback: Boolean(live) };
}

function refusal(code, extra = {}) {
  return {
    changes: {},
    keys: [],
    commands: [],
    result: { ok: false, code, ...extra },
  };
}

function menuRecord(state, number) {
  const record = state[`${MENU_PREFIX}${number}`];
  return record && typeof record === "object" ? record : null;
}

function versionKey(number, version) {
  return `${VERSION_PREFIX}${number}:${version}`;
}

function versionEntries(state, number) {
  const prefix = `${VERSION_PREFIX}${number}:`;
  return Object.entries(state)
    .filter(([key, value]) => key.startsWith(prefix) && value && typeof value === "object")
    .map(([key, value]) => ({ key, value, version: Number(value.version) }))
    .filter((entry) => Number.isInteger(entry.version) && entry.version >= 1);
}

function currentRev(record) {
  if (!record) return 0;
  const rev = Number(record.rev);
  return Number.isFinite(rev) ? rev : 0;
}

function liveVersionOf(record) {
  const version = record?.live?.version;
  if (version === null || version === undefined) return null;
  const parsed = Number(version);
  return Number.isInteger(parsed) && parsed >= 1 ? parsed : null;
}

function isStale(event, record) {
  const raw = event?.rev;
  if (raw === undefined || raw === null || raw === "") return true;
  const rev = Number(raw);
  return !Number.isFinite(rev) || rev !== currentRev(record);
}

function actorFor(state, event) {
  for (const candidate of [event?.actor, event?.by]) {
    if (
      candidate &&
      typeof candidate === "object" &&
      typeof candidate.name === "string" &&
      candidate.name.trim()
    ) {
      return {
        id: candidate.id ?? candidate.personId ?? null,
        name: candidate.name.trim(),
      };
    }
  }
  let sessionId = typeof event?.session_id === "string" ? event.session_id : "";
  if (!sessionId && typeof event?.by?.sessionId === "string") sessionId = event.by.sessionId;
  const session = sessionId ? state[`session:${sessionId}`] : null;
  const person = session ? state[`person:${session.user_id}`] : null;
  if (person) {
    return {
      id: person.id ?? session.user_id ?? null,
      name: String(person.display_name || person.username || "Signed-in viewer"),
    };
  }
  return {
    id: event?.by?.personId ?? event?.actor?.id ?? null,
    name: "Signed-in viewer",
  };
}

function actorName(by) {
  if (!by) return null;
  if (typeof by === "string") return by.trim() || null;
  const name = typeof by.name === "string" ? by.name.trim() : "";
  return name || null;
}

function changedByName(state, number, record) {
  const draftName = actorName(record?.draft?.by);
  if (draftName) return draftName;
  const liveName = actorName(record?.live?.by);
  if (liveName) return liveName;
  const versions = versionEntries(state, number)
    .filter((entry) => actorName(entry.value.by))
    .sort((a, b) => b.version - a.version);
  if (versions.length > 0) return actorName(versions[0].value.by);
  return "Someone";
}

function shapeProblems(error) {
  const message = error?.message || "The menu content is not valid.";
  if (error?.code === "MENU_TOO_MANY_KEYS") {
    return [{ code: "too_many_keys", key: null, message }];
  }
  if (error?.code === "MENU_TOO_BIG") {
    return [{ code: "menu_too_big", key: null, message }];
  }
  return [{ code: "bad_shape", key: null, message }];
}

function tidyOrProblems(content) {
  try {
    return { content: tidyMenu(content), problems: null };
  } catch (error) {
    return { content: null, problems: shapeProblems(error) };
  }
}

function problemsRefusal(problems) {
  return refusal("problems", {
    error: "Fix the problems with this menu first.",
    problems,
  });
}

function beginMenuChange(state, event) {
  const number = String(event?.number ?? "").trim();
  const route = number ? state[`route:${number}`] : null;
  if (!number || !route || typeof route !== "object") {
    return { refusal: refusal("unknown_number", { error: "That phone number is not set up." }) };
  }
  const record = menuRecord(state, number);
  if (isStale(event, record)) {
    return {
      refusal: refusal("stale", {
        error: `${changedByName(state, number, record)} changed this menu. Reload to see it.`,
      }),
    };
  }
  return { number, record, rev: currentRev(record) + 1 };
}

function nextVersionFor(state, number, record) {
  const versions = versionEntries(state, number).map((entry) => entry.version);
  if (!record?.live && !versions.includes(1)) versions.push(1);
  const liveVersion = liveVersionOf(record);
  if (liveVersion !== null) versions.push(liveVersion);
  const highest = versions.length > 0 ? Math.max(...versions) : 0;
  return highest + 1;
}

// Newest 50 versions stay, and version 1 is always kept so the starting menu
// can still be put back.
function prunedVersionChanges(state, number, versions) {
  const sorted = [...new Set(versions)].sort((a, b) => b - a);
  const keep = new Set([1]);
  for (const version of sorted.slice(0, KEEP_VERSIONS)) keep.add(version);
  const changes = {};
  for (const entry of versionEntries(state, number)) {
    if (!keep.has(entry.version)) changes[entry.key] = null;
  }
  return changes;
}

function addPruned(changes, keys, pruned) {
  for (const [key, value] of Object.entries(pruned)) {
    changes[key] = value;
    keys.push(key);
  }
}

export function menuPlans() {
  return {
    "menu.saveDraft": (state, event, now) => {
      const pre = beginMenuChange(state, event);
      if (pre.refusal) return pre.refusal;
      const { number, record, rev } = pre;
      const tidied = tidyOrProblems(event.content);
      if (tidied.problems) return problemsRefusal(tidied.problems);
      const at = new Date(now).toISOString();
      const actor = actorFor(state, event);
      const key = `${MENU_PREFIX}${number}`;
      return {
        changes: {
          [key]: {
            number,
            rev,
            live: record?.live ?? null,
            draft: { content: tidied.content, by: actor, at },
          },
        },
        keys: [key],
        commands: [],
        result: {
          ok: true,
          number,
          rev,
          version: nextVersionFor(state, number, record),
        },
      };
    },
    "menu.discardDraft": (state, event) => {
      const pre = beginMenuChange(state, event);
      if (pre.refusal) return pre.refusal;
      const { number, record, rev } = pre;
      if (!record?.draft) {
        return refusal("no_draft", { error: "There is no saved draft to discard." });
      }
      const key = `${MENU_PREFIX}${number}`;
      const liveVersion = liveVersionOf(record);
      return {
        changes: {
          [key]: {
            number,
            rev,
            live: record.live ?? null,
            draft: null,
          },
        },
        keys: [key],
        commands: [],
        result: {
          ok: true,
          number,
          rev,
          version: liveVersion ?? nextVersionFor(state, number, record),
        },
      };
    },
    "menu.publish": (state, event, now) => {
      const pre = beginMenuChange(state, event);
      if (pre.refusal) return pre.refusal;
      const { number, record, rev } = pre;
      if (!record?.draft || record.draft.content === undefined || record.draft.content === null) {
        return refusal("no_draft", { error: "Save a draft before publishing." });
      }
      const tidied = tidyOrProblems(record.draft.content);
      if (tidied.problems) return problemsRefusal(tidied.problems);
      const content = tidied.content;
      const checked = checkMenu(content, { lines: menuLines(state) });
      if (checked.problems.length > 0) return problemsRefusal(checked.problems);

      const at = new Date(now).toISOString();
      const actor = actorFor(state, event);
      const existing = versionEntries(state, number);
      const versions = existing.map((entry) => entry.version);
      const liveVersion = liveVersionOf(record);
      if (liveVersion !== null && !versions.includes(liveVersion)) versions.push(liveVersion);
      const changes = {};
      const keys = [];
      if (!record?.live && !versions.includes(1)) {
        const starting = liveMenuFor(state, number).content;
        const key = versionKey(number, 1);
        changes[key] = {
          version: 1,
          content: starting,
          by: null,
          at,
          from: null,
        };
        keys.push(key);
        versions.push(1);
      }
      const version = (versions.length > 0 ? Math.max(...versions) : 0) + 1;
      const versionKeyForNew = versionKey(number, version);
      changes[versionKeyForNew] = {
        version,
        content,
        by: actor,
        at,
        from: null,
      };
      keys.push(versionKeyForNew);
      const menuKey = `${MENU_PREFIX}${number}`;
      changes[menuKey] = {
        number,
        rev,
        live: { version, content, by: actor, at },
        draft: null,
      };
      keys.push(menuKey);
      addPruned(changes, keys, prunedVersionChanges(state, number, [...versions, version]));
      return {
        changes,
        keys,
        commands: [],
        result: { ok: true, number, rev, version },
      };
    },
    "menu.putBack": (state, event, now) => {
      const pre = beginMenuChange(state, event);
      if (pre.refusal) return pre.refusal;
      const { number, record, rev } = pre;
      const rawVersion = event?.version;
      const sourceVersion =
        typeof rawVersion === "string" && rawVersion.trim() !== "" ? Number(rawVersion) : rawVersion;
      if (!Number.isInteger(sourceVersion) || sourceVersion < 1) {
        return refusal("unknown_version", { error: "That version is not there." });
      }
      const source = versionEntries(state, number).find(
        (entry) => entry.version === sourceVersion,
      )?.value;
      if (!source) {
        return refusal("unknown_version", { error: "That version is not there." });
      }
      const tidied = tidyOrProblems(source.content);
      if (tidied.problems) return problemsRefusal(tidied.problems);
      let content = tidied.content;
      const exact =
        typeof source.content?.exactWords === "string" ? source.content.exactWords.trim() : "";
      if (exact) content = { ...content, exactWords: exact };
      const checked = checkMenu(content, { lines: menuLines(state) });
      if (checked.problems.length > 0) return problemsRefusal(checked.problems);

      const at = new Date(now).toISOString();
      const actor = actorFor(state, event);
      const existing = versionEntries(state, number);
      const versions = existing.map((entry) => entry.version);
      const liveVersion = liveVersionOf(record);
      if (liveVersion !== null && !versions.includes(liveVersion)) versions.push(liveVersion);
      const version = (versions.length > 0 ? Math.max(...versions) : 0) + 1;
      const key = versionKey(number, version);
      const changes = {
        [key]: { version, content, by: actor, at, from: sourceVersion },
      };
      const keys = [key];
      const menuKey = `${MENU_PREFIX}${number}`;
      changes[menuKey] = {
        number,
        rev,
        live: { version, content, by: actor, at },
        draft: null,
      };
      keys.push(menuKey);
      addPruned(changes, keys, prunedVersionChanges(state, number, [...versions, version]));
      return {
        changes,
        keys,
        commands: [],
        result: { ok: true, number, rev, version, from: sourceVersion },
      };
    },
  };
}

function numberView(records, number, route, lines) {
  const record = menuRecord(records, number);
  const storedLive = record?.live ?? null;
  let live;
  if (storedLive) {
    const problems = checkMenu(storedLive.content, { lines }).problems;
    live = {
      version: Number(storedLive.version),
      content: storedLive.content,
      by: actorName(storedLive.by),
      at: storedLive.at ?? null,
      starting: false,
      problems,
      fallback: problems.length > 0,
    };
  } else {
    live = {
      version: null,
      content: liveMenuFor(records, number).content,
      by: null,
      at: null,
      starting: true,
      problems: [],
      fallback: false,
    };
  }
  const draft = record?.draft
    ? {
        content: record.draft.content,
        by: actorName(record.draft.by),
        at: record.draft.at ?? null,
      }
    : null;
  const versions = versionEntries(records, number)
    .sort((a, b) => b.version - a.version)
    .map(({ value }) => ({
      version: Number(value.version),
      content: value.content,
      by: value.by === null || value.by === undefined ? null : actorName(value.by),
      at: value.at ?? null,
      from: value.from ?? null,
    }));
  return {
    number,
    label: String(route?.label ?? ""),
    rev: currentRev(record),
    live,
    draft,
    versions,
  };
}

export function menusView(records, { canEdit = false } = {}) {
  const lines = menuLines(records);
  const numbers = Object.entries(records)
    .filter(([key, value]) => key.startsWith("route:") && value && typeof value === "object")
    .map(([key, route]) => {
      const number = String(route.phone_number ?? key.slice("route:".length));
      return numberView(records, number, route, lines);
    })
    .sort((a, b) => a.number.localeCompare(b.number));
  return { canEdit: Boolean(canEdit), lines, numbers };
}
