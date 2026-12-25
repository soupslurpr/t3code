import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";

export const TRIAL_SAFE_MODE_ENV = "T3CODE_TRIAL_SAFE_MODE";

export const isTrialSafeModeValue = (value: string | undefined): boolean => {
  const normalized = value?.trim().toLowerCase();
  return normalized === "1" || normalized === "true" || normalized === "yes";
};

export const isTrialSafeMode = Effect.map(HostProcess.Environment, (env) =>
  isTrialSafeModeValue(env[TRIAL_SAFE_MODE_ENV]),
);
