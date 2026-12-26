// Must stay first: the render counter and behavior probe wrap the DevTools hook before any React commit.
import "./src/features/development/render-counter-entry";
import "./src/features/development/behavior-probe-entry";
// Crash reporting loads preferences, which can load GT and capture Hermes's Intl constructors.
import "./src/i18n/intl-polyfills";
import "./src/features/files/text-decoder-polyfill";
import "./src/i18n/initializeI18n";
// Pin the splash screen and start storage/connection startup before evaluating App's UI graph.
import { waitForEarlyStartup } from "./src/startup";
import { registerRootComponent } from "expo";
import * as SplashScreen from "expo-splash-screen";
import {
  Component,
  createElement,
  useEffect,
  useState,
  type ComponentType,
  type ReactNode,
} from "react";
import { LogBox, ScrollView, Text, View } from "react-native";

if (process.env.EXPO_PUBLIC_SHOWCASE === "1") {
  LogBox.ignoreAllLogs();
}

let loadedApp: ComponentType | null = null;
let loadAppPromise: Promise<ComponentType> | null = null;

function formatStartupError(error: unknown): string {
  if (error instanceof Error) {
    return error.stack ?? error.message;
  }
  return String(error);
}

function StartupFailureScreen(props: { readonly error: unknown }) {
  useEffect(() => {
    void SplashScreen.hide();
  }, []);

  return createElement(
    View,
    { style: { flex: 1, backgroundColor: "#0a0a0a", padding: 24, paddingTop: 64 } },
    createElement(
      Text,
      { style: { color: "#ffffff", fontSize: 20, fontWeight: "700", marginBottom: 12 } },
      "XellCode failed to start",
    ),
    createElement(
      ScrollView,
      { style: { flex: 1 } },
      createElement(
        Text,
        { selectable: true, style: { color: "#f87171", fontSize: 13, fontFamily: "monospace" } },
        formatStartupError(props.error),
      ),
    ),
  );
}

class StartupErrorBoundary extends Component<
  { readonly children: ReactNode },
  { readonly error: unknown }
> {
  override state: { readonly error: unknown } = { error: null };

  static getDerivedStateFromError(error: unknown) {
    return { error };
  }

  override componentDidCatch(error: unknown) {
    console.error("[startup] Root app render failed", error);
    void SplashScreen.hide();
  }

  override render() {
    if (this.state.error !== null) {
      return createElement(StartupFailureScreen, { error: this.state.error });
    }
    return this.props.children;
  }
}

function loadApp(): ComponentType {
  if (loadedApp !== null) return loadedApp;
  require("react-native-gesture-handler");
  const { featureFlags } = require("react-native-screens") as typeof import("react-native-screens");
  // Enables iOS FormSheet sizing for nested native stacks in non-fitToContents sheets.
  featureFlags.experiment.synchronousScreenUpdatesEnabled = true;
  loadedApp = (require("./src/App") as typeof import("./src/App")).default;
  return loadedApp;
}

function startAppLoad(): Promise<ComponentType> {
  loadAppPromise ??= waitForEarlyStartup().then(loadApp);
  return loadAppPromise;
}

void startAppLoad().catch((error: unknown) => {
  console.error("[startup] Failed to load app", error);
});

function LaunchRoot() {
  const [App, setApp] = useState<ComponentType | null>(() => loadedApp);
  const [startupError, setStartupError] = useState<unknown>(null);
  useEffect(() => {
    if (App !== null || startupError !== null) return;
    let active = true;
    void startAppLoad().then(
      (resolved) => {
        if (active) setApp(() => resolved);
      },
      (error: unknown) => {
        console.error("[startup] Failed to load app", error);
        if (active) setStartupError(error);
      },
    );
    return () => {
      active = false;
    };
  }, [App, startupError]);
  if (startupError !== null) {
    return createElement(StartupFailureScreen, { error: startupError });
  }
  return App === null ? null : createElement(StartupErrorBoundary, null, createElement(App));
}

registerRootComponent(LaunchRoot);
