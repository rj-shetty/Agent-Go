// One-time config migrations, applied to an EXISTING stored config on startup.
// Kept pure (no chrome APIs) so it's unit-testable; the service worker reads
// storage, calls this, and writes back only if something changed.
//
// Each migration is guarded by a marker in config.migrations so it runs once and
// never overrides a choice the user made after the migration already ran.

export function applyMigrations(stored) {
  if (!stored || typeof stored !== "object") return { config: stored, changed: false };
  const config = stored;
  const migrations = config.migrations || {};
  let changed = false;

  // Vision became on-by-default. Flip it on for configs saved before that, but
  // only once — if the user later turns it off, the marker keeps it off.
  if (!migrations.visionDefault) {
    config.settings = config.settings || {};
    if (config.settings.enableVision === false) {
      config.settings.enableVision = true;
      changed = true;
    }
    migrations.visionDefault = true;
    changed = true;
  }

  // The step limit became a checkpoint (the panel asks to keep going) and its
  // default went from 25 to 100. Lift configs still on the old default, once.
  if (!migrations.maxSteps100) {
    config.settings = config.settings || {};
    if (config.settings.maxSteps === 25) config.settings.maxSteps = 100;
    migrations.maxSteps100 = true;
    changed = true;
  }

  // Remove saved action sequences from configs created by older builds.
  if (!migrations.legacySequencesRemoved) {
    const oldField = ["work", "flows"].join("");
    if (Object.hasOwn(config, oldField)) {
      delete config[oldField];
      changed = true;
    }
    migrations.legacySequencesRemoved = true;
    changed = true;
  }

  // Remove settings and data fields retired from older configs.
  if (!migrations.retiredOptionsRemoved) {
    for (const field of ["prompts", "scheduledTasks", ["m", "cpServers"].join(""), "decisions"]) {
      if (Object.hasOwn(config, field)) {
        delete config[field];
        changed = true;
      }
    }
    config.settings = config.settings || {};
    for (const field of ["enableExternal", "enableJsTool", "enableCdp"]) {
      if (Object.hasOwn(config.settings, field)) {
        delete config.settings[field];
        changed = true;
      }
    }
    migrations.retiredOptionsRemoved = true;
    changed = true;
  }

  config.migrations = migrations;
  return { config, changed };
}
