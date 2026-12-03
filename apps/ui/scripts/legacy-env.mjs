// Side-effect import, first in each script: every set H4RN_* variable whose
// REIN_* name is unset is copied to the rein name, with one warning naming it
// (never its value). rein was h4rn up to 1.3 (ADR-066).
for (const [legacy, value] of Object.entries(process.env)) {
  if (!legacy.startsWith("H4RN_") || legacy.length === 5 || value === undefined) continue;
  const name = `REIN_${legacy.slice(5)}`;
  if (process.env[name] !== undefined) continue;
  process.env[name] = value;
  console.warn(`warning: ${legacy} is deprecated; set ${name} instead`);
}
