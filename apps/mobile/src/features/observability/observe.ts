import { Observe } from "expo-observe";

/** Mobile crash reporting via Expo Observe is permanently disabled in XellCode. */
export const crashReportingAvailable = false;

export async function setCrashReportsEnabled(_enabled: boolean) {
  Observe.configure({ dispatchingEnabled: false });
}

Observe.configure({ dispatchingEnabled: false });
