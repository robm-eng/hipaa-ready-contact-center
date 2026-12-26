// One switch for how a test reaches the Center: in the site's own process
// ("process") or through the signed remote door ("remote"). Whole-call and
// whole-day tests run both ways under npm test. Set CC_TEST_DOOR=process or
// CC_TEST_DOOR=remote to run just one side while developing.
export const DOOR_MODES = Object.freeze(["process", "remote"]);

export function doorModes(env = process.env) {
  const raw = String(env?.CC_TEST_DOOR ?? "").trim().toLowerCase();
  if (!raw || raw === "both" || raw === "all") return [...DOOR_MODES];
  const wanted = raw.split(/[,\s]+/).filter(Boolean);
  const chosen = DOOR_MODES.filter((mode) => wanted.includes(mode));
  if (chosen.length === 0) {
    throw new Error(
      `CC_TEST_DOOR must be process, remote, or both (got "${env.CC_TEST_DOOR}")`,
    );
  }
  return chosen;
}
