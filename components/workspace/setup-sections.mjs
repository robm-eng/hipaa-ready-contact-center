// Setup sections: order, labels and who may see each one. The router and the
// Setup screen share this list so an address never opens a hidden section.
import { canUseButton } from "../../lib/access.mjs";

export const SETUP_SECTIONS = Object.freeze([
  { id: "general", label: "General" },
  { id: "people", label: "People" },
  { id: "roles", label: "Roles" },
  { id: "lines", label: "Lines" },
  { id: "phone-menu", label: "Phone menu" },
  { id: "call-recording", label: "Call recording" },
  { id: "activity", label: "Activity log" },
]);

export function setupSectionsFor(
  access,
  { privacy = false, busyLines = true } = {},
) {
  if (privacy) return [];
  const allowed = (button) => !access || canUseButton(access.permissions, button);
  const hasPerson = Boolean(access?.person);
  const canManageSettings = allowed("setupSave");
  const canManageLines = allowed("linesManage") && busyLines;
  const canEditLineStaff =
    hasPerson && allowed("linesManage") && !allowed("peopleManage");
  const sections = [];
  if (canManageSettings) sections.push("general");
  if (hasPerson && allowed("peopleManage")) sections.push("people");
  if (hasPerson && allowed("rolesManage")) sections.push("roles");
  if (canManageLines || canEditLineStaff) sections.push("lines");
  if (access && allowed("menuView")) sections.push("phone-menu");
  if (canManageSettings) sections.push("call-recording");
  if (hasPerson && allowed("auditRead")) sections.push("activity");
  return sections;
}
