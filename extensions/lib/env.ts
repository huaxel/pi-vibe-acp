/**
 * Read an environment variable the way the running platform does.
 *
 * `process.env` is a case-insensitive proxy on Windows, but a spread copy of it
 * is an ordinary object, and native Windows shells conventionally spell the
 * variable `Path` rather than `PATH`. Spreading `process.env` into an overlay
 * therefore silently loses `env.PATH` unless the lookup itself is
 * case-insensitive. Platform is a parameter so the Windows rules can be tested
 * anywhere.
 */
export function readEnvVar(
  env: NodeJS.ProcessEnv,
  name: string,
  platform: NodeJS.Platform = process.platform,
): string | undefined {
  if (platform !== "win32") return env[name];
  const wanted = name.toUpperCase();
  // Match spawn: Windows keys are case insensitive, but plain JS objects are
  // not. When both casing variants are present, spawn keeps the first sorted key.
  let first: string | undefined;
  for (const key in env) {
    if (key.toUpperCase() === wanted && (first === undefined || key < first)) first = key;
  }
  return first === undefined ? undefined : env[first];
}
