import { useAtomValue } from "@effect/atom-react";
import { connectionCatalogDisplayUrl } from "@t3tools/client-runtime/connection";
import {
  formatHostLoadSummary,
  LOAD_BALANCING_PREFERENCES,
  loadPreferenceForWeight,
} from "@t3tools/client-runtime/load-balancing";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import { useGT, useMessages } from "gt-react-native";
import { useState } from "react";
import { Pressable, View } from "react-native";

import { SymbolView } from "../../components/ui/AppSymbol";
import { AppText as Text } from "../../components/ui/AppText";
import { ListChoiceRow } from "../../components/ui/ListChoiceRow";
import { environmentCatalog } from "../../connection/catalog";
import { mobilePreferencesAtom, saveMobilePreferences } from "../../state/preferences";
import { serverEnvironment } from "../../state/server";
import { useAtomCommand } from "../../state/use-atom-command";
import { SettingsSection } from "../settings/components/SettingsSection";
import { SettingsSwitchRow } from "../settings/components/SettingsSwitchRow";

function EnvironmentLoadSubtitle({
  environmentId,
  fallback,
}: {
  readonly environmentId: EnvironmentId;
  readonly fallback: string;
}) {
  const m = useMessages();
  const resourcesResult = useAtomValue(
    serverEnvironment.hostResources({ environmentId, input: {} }),
  );
  const loadSummary =
    resourcesResult._tag === "Success" ? formatHostLoadSummary(resourcesResult.value, m) : null;
  return (
    <Text className="text-xs text-foreground-muted" numberOfLines={1}>
      {loadSummary ? `${fallback} · ${loadSummary}` : fallback}
    </Text>
  );
}

export function LoadBalancingSettings() {
  const gt = useGT();
  const m = useMessages();
  const catalog = useAtomValue(environmentCatalog.catalogValueAtom);
  const preferencesResult = useAtomValue(mobilePreferencesAtom);
  const savePreferences = useAtomCommand(saveMobilePreferences);
  const [expanded, setExpanded] = useState<string | null>(null);

  const entries = [...catalog.entries.values()];
  if (entries.length < 2) return null;

  const ready = AsyncResult.isSuccess(preferencesResult);
  const preferences = ready ? preferencesResult.value : {};
  const enabled = preferences.loadBalancingEnabled === true;
  const weights = preferences.loadBalancingWeights ?? {};

  return (
    <View className="mt-5 gap-3">
      <SettingsSection title={gt`Load balancing`}>
        <SettingsSwitchRow
          label={gt`Automatically balance load`}
          value={enabled}
          disabled={!ready}
          onValueChange={(loadBalancingEnabled) => {
            void savePreferences({ loadBalancingEnabled });
          }}
        />
        {entries.map((entry) => {
          const environmentId = entry.target.environmentId;
          const selected = loadPreferenceForWeight(weights[environmentId]);
          const selectedLabel = m(
            LOAD_BALANCING_PREFERENCES.find((option) => option.value === selected)?.label ?? "",
          );
          const displayUrl = connectionCatalogDisplayUrl(entry) ?? "T3 Connect";
          return (
            <View key={environmentId}>
              <Pressable
                accessibilityRole="button"
                accessibilityLabel={gt`${{ environment: entry.target.label }} load preference`}
                accessibilityState={{ expanded: expanded === environmentId, disabled: !enabled }}
                disabled={!ready || !enabled}
                className="flex-row items-center gap-3 p-4"
                onPress={() => setExpanded(expanded === environmentId ? null : environmentId)}
              >
                <View className="min-w-0 flex-1 gap-0.5">
                  <Text className="text-base font-t3-bold text-foreground">
                    {entry.target.label}
                  </Text>
                  <EnvironmentLoadSubtitle environmentId={environmentId} fallback={displayUrl} />
                </View>
                <Text className="text-sm text-foreground-muted">{selectedLabel}</Text>
                <SymbolView
                  name={expanded === environmentId ? "chevron.up" : "chevron.down"}
                  size={12}
                  tintColorClassName="accent-icon-muted"
                />
              </Pressable>
              {expanded === environmentId && enabled
                ? LOAD_BALANCING_PREFERENCES.map((option) => (
                    <ListChoiceRow
                      key={option.value}
                      label={m(option.label)}
                      selected={selected === option.value}
                      disabled={!ready || !enabled}
                      onPress={() => {
                        void savePreferences({
                          loadBalancingWeights: {
                            ...weights,
                            [environmentId]: option.value,
                          },
                        });
                      }}
                    />
                  ))
                : null}
            </View>
          );
        })}
      </SettingsSection>
      <Text className="px-2 text-sm text-foreground-muted">
        {gt`New threads in shared projects start on the machine with the most free CPU, memory, and idle capacity, weighted by each machine's preference.`}
      </Text>
    </View>
  );
}
