const STORAGE_KEY = "f450.skills.v1";
const MAX_SKILLS = 32;
const SYNTHESIZED_ACTIONS = new Set(["motors", "stabilize", "rotate", "offset"]);

/** Normalize a phrase into a canonical lookup key for learned maneuvers. */
export function normalizeSkillKey(text) {
  return String(text || "")
    .toLowerCase()
    .trim()
    .replace(/[.!?]+$/, "")
    .replace(/^(?:please |can you |could you |would you )+/, "")
    .replace(/^(?:do |perform |execute |try )(?:an? )?/, "")
    .replace(/\s+/g, " ");
}

function isValidStep(step) {
  if (!step || typeof step.action !== "string") return false;
  if (step.action === "motors") {
    return (
      Array.isArray(step.value) &&
      step.value.length === 5 &&
      step.value.every(Number.isFinite) &&
      step.value.slice(0, 4).every((v) => v >= 0 && v <= 100) &&
      step.value[4] > 0 &&
      step.value[4] <= 5
    );
  }
  if (step.action === "rotate" || step.action === "offset") {
    return Array.isArray(step.value) && step.value.length === 3 && step.value.every(Number.isFinite);
  }
  return Number.isFinite(step.value);
}

/** Persistent library of predict()-verified novel maneuvers. */
let pendingUpload = Promise.resolve(true);

export function skillLibrary(storage) {
  let skills = [];
  let persistent = true;

  function load() {
    if (!persistent) return;
    try {
      storage ??= globalThis.localStorage;
      if (!storage) {
        persistent = false;
        return;
      }
      const raw = JSON.parse(storage.getItem(STORAGE_KEY) || "[]");
      if (
        !Array.isArray(raw) ||
        raw.length > MAX_SKILLS ||
        !raw.every(
          (entry) =>
            entry &&
            typeof entry.trigger === "string" &&
            typeof entry.reasoning === "string" &&
            Array.isArray(entry.steps) &&
            entry.steps.length > 0 &&
            entry.steps.length <= 12 &&
            entry.steps.every(isValidStep),
        )
      ) {
        return;
      }
      skills = raw;
    } catch {
      persistent = false;
    }
  }

  function persist(pushRemote = false) {
    if (persistent) {
      try {
        storage.setItem(STORAGE_KEY, JSON.stringify(skills));
      } catch {
        persistent = false;
      }
    }
    if (pushRemote && typeof fetch === "function" && globalThis.location?.origin?.startsWith("http")) {
      const body = JSON.stringify({ skills });
      pendingUpload = pendingUpload.then(() => fetch("/api/skills", {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body, signal: AbortSignal.timeout(12000),
      })).then(response => response.ok).catch(() => false);
    }
  }

  function validEntry(entry) {
    return (
      entry &&
      typeof entry.trigger === "string" &&
      entry.trigger.length > 0 &&
      entry.trigger.length <= 160 &&
      typeof entry.reasoning === "string" &&
      Array.isArray(entry.steps) &&
      entry.steps.length > 0 &&
      entry.steps.length <= 12 &&
      entry.steps.every(isValidStep)
    );
  }

  load();

  return {
    flush: () => pendingUpload,
    async sync() {
      const previous = pendingUpload;
      if (!await previous) return false;
      if (typeof fetch !== "function" || !globalThis.location?.origin?.startsWith("http")) return false;
      try {
        const res = await fetch("/api/skills", { cache: "no-store" });
        if (!res.ok) return false;
        const data = await res.json();
        if (pendingUpload !== previous || !Array.isArray(data?.skills)) return false;
        load();
        let added = 0;
        for (const item of data.skills) {
          if (!validEntry(item) || skills.some((s) => s.trigger === item.trigger)) continue;
          skills.push(item);
          added++;
        }
        if (skills.length > MAX_SKILLS) skills.length = MAX_SKILLS;
        if (added) persist(false);
        return true;
      } catch {
        return false;
      }
    },

    find(text) {
      load();
      const key = normalizeSkillKey(text);
      if (!key) return null;
      return skills.find((s) => s.trigger === key) || null;
    },

    save(text, steps, reasoning) {
      const key = normalizeSkillKey(text);
      if (!key || key.length > 160 || !Array.isArray(steps) || !steps.length) return false;
      if (!steps.some((s) => SYNTHESIZED_ACTIONS.has(s.action)) || !steps.every(isValidStep)) {
        return false;
      }
      load();
      const entry = {
        trigger: key,
        reasoning: String(reasoning || text).slice(0, 240),
        steps: structuredClone(steps),
      };
      const existing = skills.findIndex((s) => s.trigger === key);
      if (existing >= 0) skills.splice(existing, 1);
      skills.unshift(entry);
      if (skills.length > MAX_SKILLS) skills.length = MAX_SKILLS;
      persist(true);
      return true;
    },

    list() {
      load();
      return skills.map(({ trigger, reasoning, steps }) => ({ trigger, reasoning, steps: steps.length }));
    },

    exportJson() {
      load();
      return JSON.stringify(skills, null, 2);
    },

    importJson(raw) {
      const parsed = JSON.parse(raw);
      if (!Array.isArray(parsed) || parsed.length > MAX_SKILLS || !parsed.every(validEntry)) {
        throw Error("Invalid skill library JSON");
      }
      load();
      let imported = 0;
      for (const entry of parsed) {
        const idx = skills.findIndex((s) => s.trigger === entry.trigger);
        if (idx >= 0) skills.splice(idx, 1);
        skills.unshift(structuredClone(entry));
        imported++;
      }
      if (skills.length > MAX_SKILLS) skills.length = MAX_SKILLS;
      persist(true);
      return imported;
    },

    rename(oldTrigger, newTrigger) {
      const oldKey = normalizeSkillKey(oldTrigger);
      const newKey = normalizeSkillKey(newTrigger);
      if (!oldKey || !newKey || newKey.length > 160) return false;
      load();
      const target = skills.find((s) => s.trigger === oldKey);
      if (!target) return false;
      const conflict = skills.findIndex((s) => s.trigger === newKey && s !== target);
      if (conflict >= 0) skills.splice(conflict, 1);
      target.trigger = newKey;
      persist(true);
      return true;
    },

    remove(trigger) {
      const key = normalizeSkillKey(trigger);
      load();
      const idx = skills.findIndex((s) => s.trigger === key);
      if (idx < 0) return false;
      skills.splice(idx, 1);
      persist(true);
      return true;
    },

    clear() {
      skills = [];
      try {
        storage?.removeItem(STORAGE_KEY);
      } catch {
        persistent = false;
        return false;
      }
      persist(true);
      return true;
    },
  };
}
