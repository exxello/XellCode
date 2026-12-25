import { useAtomValue } from "@effect/atom-react";
import {
  connectionCatalogDisplayUrl,
  type EnvironmentPresentation,
} from "@t3tools/client-runtime/connection";
import {
  formatHostLoadSummary,
  LOAD_BALANCING_PREFERENCES,
  loadPreferenceForWeight,
} from "@t3tools/client-runtime/load-balancing";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { msg } from "gt-i18n";

import { useMessages } from "../../i18n/messages.ts";
import { preferencesAtom, savePreferences } from "../../state/preferences.ts";
import { serverEnvironment } from "../../state/server.ts";
import { GroupedRow, GroupedSection } from "../../ui/Grouped.tsx";
import { chooseOption } from "../../ui/uikit.ts";
import { ToggleRow } from "./controls.tsx";

function LoadBalancingEnvironmentRow(props: {
  readonly presentation: EnvironmentPresentation;
  readonly enabled: boolean;
  readonly weight: number | undefined;
  readonly onPickWeight: (value: number) => void;
}) {
  const m = useMessages();
  const environmentId = props.presentation.entry.target.environmentId;
  const label = props.presentation.entry.target.label;
  const resourcesResult = useAtomValue(
    serverEnvironment.hostResources({ environmentId, input: {} }),
  );
  const loadSummary =
    resourcesResult._tag === "Success" ? formatHostLoadSummary(resourcesResult.value, m) : null;
  const fallback = connectionCatalogDisplayUrl(props.presentation.entry) ?? "T3 Connect";
  const subtitle = loadSummary ? `${fallback} · ${loadSummary}` : fallback;
  const selected = loadPreferenceForWeight(props.weight);
  const selectedLabel = m(
    LOAD_BALANCING_PREFERENCES.find((option) => option.value === selected)?.label ?? "",
  );

  const pick = () => {
    void chooseOption(
      m(msg`${{ environment: label }} load preference`),
      LOAD_BALANCING_PREFERENCES.map((option) => ({
        title: m(option.label),
        selected: option.value === selected,
      })),
    ).then((index) => {
      const picked = LOAD_BALANCING_PREFERENCES[index];
      if (picked !== undefined) props.onPickWeight(picked.value);
    });
  };

  return (
    <GroupedRow
      title={label}
      subtitle={subtitle}
      detail={selectedLabel}
      disabled={!props.enabled}
      chevron
      onPress={pick}
    />
  );
}

export function LoadBalancingSection(props: {
  readonly presentations: ReadonlyArray<EnvironmentPresentation>;
}) {
  const m = useMessages();
  const preferences = useAtomValue(preferencesAtom);

  if (props.presentations.length < 2) return null;

  const enabled = preferences.loadBalancingEnabled;
  const weights = preferences.loadBalancingWeights;

  const updateWeight = (environmentId: EnvironmentId, value: number) => {
    void savePreferences({
      loadBalancingWeights: {
        ...weights,
        [environmentId]: value,
      },
    });
  };

  return (
    <GroupedSection
      title={m(msg("Load balancing"))}
      footer={m(
        msg(
          "New threads in shared projects start on the machine with the most free CPU, memory, and idle capacity, weighted by each machine's preference.",
        ),
      )}
      separated
    >
      <ToggleRow
        title={m(msg("Automatically balance load"))}
        value={enabled}
        onChange={(loadBalancingEnabled) => {
          void savePreferences({ loadBalancingEnabled });
        }}
      />
      {props.presentations.map((presentation) => (
        <LoadBalancingEnvironmentRow
          key={presentation.entry.target.environmentId}
          presentation={presentation}
          enabled={enabled}
          weight={weights[presentation.entry.target.environmentId]}
          onPickWeight={(value) => updateWeight(presentation.entry.target.environmentId, value)}
        />
      ))}
    </GroupedSection>
  );
}
